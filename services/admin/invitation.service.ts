/**
 * BE-13 team invitations. Reuses the BE-07 invitations table: only a SHA-256 hash of the token is
 * stored, the token itself only travels in the email. An accepted invitation creates an account
 * that is already approved, with the invited role, branch and department.
 */
import crypto from "crypto";
import bcrypt from "bcrypt";
import { Prisma, type UserRole } from "@prisma/client";
import { auditLog } from "@/services/audit/auditLog.service";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { logger } from "@/config/logger.config";
import { AdminError } from "@/utils/adminErrors";
import { checkPasswordPolicy } from "@/utils/passwordPolicy";
import { hashInviteToken } from "@/services/registration/staffRegistration.service";
import { sendInvitationEmail } from "@/services/email/email.service";
import { writeAdminAudit } from "@/services/admin/adminAudit.service";
import { syncSetupSteps } from "@/services/admin/setup.service";
import { assertBranchAdmin, type AdminActor } from "@/services/admin/adminAccess.service";
import type { AcceptInvitationInput, CreateInvitationInput } from "@/validators/admin/setup.validator";

export const INVITE_TTL_DAYS = 7;
export const INVITES_PER_DAY_PER_COMPANY = 50;
const BCRYPT_ROUNDS = 12;

type InviteStatus = "pending" | "accepted" | "revoked" | "expired";

const INVITE_INCLUDE = { department: { select: { id: true, name: true } } } as const;
type InviteRow = Prisma.InvitationGetPayload<{ include: typeof INVITE_INCLUDE }>;

export function inviteStatus(i: { acceptedAt: Date | null; usedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now = new Date()): InviteStatus {
  if (i.revokedAt) return "revoked";
  if (i.acceptedAt || i.usedAt) return "accepted";
  if (i.expiresAt <= now) return "expired";
  return "pending";
}

/** Not accepted, used or revoked. Expired invitations are still "open" (they can be resent). */
const OPEN = { acceptedAt: null, usedAt: null, revokedAt: null } as const;

async function inviteJson(rows: InviteRow[]) {
  const ids = (key: "shopId" | "createdById") => [...new Set(rows.map((r) => r[key]).filter(Boolean) as string[])];
  // Names only, for rows the caller was already allowed to read: the inviter (often the owner) may
  // not share a branch with a branch admin, so RLS would hide their name.
  const [shops, inviters] = await runAsSystem(() =>
    Promise.all([
      prisma.shop.findMany({ where: { id: { in: ids("shopId") } }, select: { id: true, name: true } }),
      prisma.user.findMany({ where: { id: { in: ids("createdById") } }, select: { id: true, fullName: true } }),
    ]),
  );
  const shopName = new Map(shops.map((s) => [s.id, s.name]));
  const inviterName = new Map(inviters.map((u) => [u.id, u.fullName]));
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    role: r.role.toLowerCase(),
    branch: { id: r.shopId, name: shopName.get(r.shopId) ?? null },
    department: r.department ? { id: r.department.id, name: r.department.name } : null,
    status: inviteStatus(r),
    invited_by: r.createdById ? { id: r.createdById, full_name: inviterName.get(r.createdById) ?? null } : null,
    created_at: r.createdAt.toISOString(),
    expires_at: r.expiresAt.toISOString(),
    last_sent_at: r.lastSentAt?.toISOString() ?? null,
    accepted_at: (r.acceptedAt ?? r.usedAt)?.toISOString() ?? null,
    revoked_at: r.revokedAt?.toISOString() ?? null,
  }));
}

const newToken = () => crypto.randomBytes(32).toString("base64url");
const expiry = () => new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
const acceptUrl = (token: string) =>
  `${(process.env.FRONTEND_URL ?? process.env.APP_URL ?? "").replace(/\/+$/, "")}/auth/accept-invite?token=${encodeURIComponent(token)}`;

/** 50 invitation emails (new + resent) per company per rolling 24 h. Call inside the transaction, after the lock. */
async function assertDailyLimit(tx: Prisma.TransactionClient, companyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"invites:" + companyId}))`;
  const [{ n }] = await tx.$queryRaw<Array<{ n: number }>>`SELECT public.company_invites_sent_last_24h(${companyId}) AS n`;
  if (n >= INVITES_PER_DAY_PER_COMPANY) throw new AdminError("INVITE_LIMIT_REACHED", { limit: INVITES_PER_DAY_PER_COMPANY });
}

function sendInBackground(actor: AdminActor, invite: { email: string; shopId: string; role: string; expiresAt: Date }, token: string) {
  setImmediate(() => {
    runAsSystem(async () => {
      const [company, branch] = await Promise.all([
        prisma.tenant.findUnique({ where: { id: actor.tenantId }, select: { name: true } }),
        prisma.shop.findUnique({ where: { id: invite.shopId }, select: { name: true } }),
      ]);
      await sendInvitationEmail({
        inviterId: actor.id,
        inviterName: actor.fullName,
        to: invite.email,
        companyName: company?.name ?? "",
        branchName: branch?.name ?? "",
        role: invite.role.replace("_", " ").toLowerCase(),
        acceptUrl: acceptUrl(token),
        expiresAt: invite.expiresAt,
      });
    }).catch((e) => logger.warn({ err: e?.message }, "[Invitation] email failed"));
  });
}

// ── Admin side ────────────────────────────────────────────────────────────

export async function createInvitation(actor: AdminActor, input: CreateInvitationInput) {
  assertBranchAdmin(actor, input.branch_id);

  // System reads: an existing account anywhere must be reported, whatever the caller may see.
  const [branch, existingUser, department] = await runAsSystem(() =>
    Promise.all([
      prisma.shop.findFirst({ where: { id: input.branch_id, tenantId: actor.tenantId }, select: { id: true, isActive: true } }),
      prisma.user.findFirst({ where: { email: { equals: input.email, mode: "insensitive" } }, select: { id: true } }),
      input.department_id
        ? prisma.department.findFirst({ where: { id: input.department_id, companyId: actor.tenantId }, select: { id: true, status: true } })
        : Promise.resolve(null),
    ]),
  );
  if (!branch || !branch.isActive) throw new AdminError("BRANCH_NOT_FOUND");
  if (existingUser) throw new AdminError("USER_EXISTS");
  if (input.department_id && (!department || department.status !== "active")) {
    throw new AdminError("VALIDATION_ERROR", { errors: [{ field: "department_id", message: "Unknown or inactive department" }] });
  }

  const token = newToken();
  let created: InviteRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      await assertDailyLimit(tx, actor.tenantId);

      const open = await tx.invitation.findFirst({
        where: { tenantId: actor.tenantId, shopId: input.branch_id, email: { equals: input.email, mode: "insensitive" }, ...OPEN },
      });
      if (open && open.expiresAt > new Date()) throw new AdminError("INVITE_EXISTS", { invitation_id: open.id });
      if (open) {
        // An expired invitation for the same email + branch is replaced by the new one.
        await tx.invitation.update({ where: { id: open.id }, data: { revokedAt: new Date() } });
        await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "INVITE_REVOKED", entityType: "invitation", entityId: open.id, branchId: open.shopId, changes: { reason: "replaced_expired" } });
      }

      const now = new Date();
      const invite = await tx.invitation.create({
        data: {
          tokenHash: hashInviteToken(token),
          tenantId: actor.tenantId,
          shopId: input.branch_id,
          role: input.role as UserRole,
          email: input.email,
          departmentId: input.department_id,
          expiresAt: expiry(),
          createdById: actor.id,
          lastSentAt: now,
        },
        include: INVITE_INCLUDE,
      });
      await writeAdminAudit(tx, {
        companyId: actor.tenantId,
        actorId: actor.id,
        action: "INVITE_CREATED",
        entityType: "invitation",
        entityId: invite.id,
        branchId: invite.shopId,
        changes: { email: input.email, role: input.role, branch_id: input.branch_id, department_id: input.department_id },
      });
      return invite;
    });
  } catch (e) {
    // The partial unique index: a parallel request created the same open invitation first.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AdminError("INVITE_EXISTS");
    throw e;
  }

  sendInBackground(actor, { email: input.email, shopId: created.shopId, role: created.role, expiresAt: created.expiresAt }, token);
  await syncSetupSteps(actor.tenantId, actor.id);
  return (await inviteJson([created]))[0];
}

export async function listInvitations(actor: AdminActor, q: { status: InviteStatus | "all"; branch_id?: string }) {
  if (q.branch_id) assertBranchAdmin(actor, q.branch_id);
  const now = new Date();
  const statusWhere: Prisma.InvitationWhereInput =
    q.status === "all"
      ? {}
      : q.status === "revoked"
        ? { revokedAt: { not: null } }
        : q.status === "accepted"
          ? { revokedAt: null, OR: [{ acceptedAt: { not: null } }, { usedAt: { not: null } }] }
          : q.status === "expired"
            ? { ...OPEN, expiresAt: { lte: now } }
            : { ...OPEN, expiresAt: { gt: now } };

  const rows = await prisma.invitation.findMany({
    where: {
      tenantId: actor.tenantId,
      ...(q.branch_id ? { shopId: q.branch_id } : actor.adminOf === "all" ? {} : { shopId: { in: actor.adminOf } }),
      ...statusWhere,
    },
    include: INVITE_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  return { items: await inviteJson(rows) };
}

/** Loads an invitation the actor may manage: 404 outside their company, 403 outside their branches. */
async function loadForAdmin(actor: AdminActor, id: string) {
  const invite = await runAsSystem(() => prisma.invitation.findUnique({ where: { id }, select: { id: true, tenantId: true, shopId: true } }));
  if (!invite || invite.tenantId !== actor.tenantId) throw new AdminError("INVITE_NOT_FOUND");
  assertBranchAdmin(actor, invite.shopId);
  return invite;
}

export async function revokeInvitation(actor: AdminActor, id: string) {
  await loadForAdmin(actor, id);
  const revoked = await prisma.$transaction(async (tx) => {
    const changed = await tx.invitation.updateMany({ where: { id, ...OPEN }, data: { revokedAt: new Date() } });
    if (changed.count !== 1) throw new AdminError("INVITE_NOT_OPEN");
    const invite = await tx.invitation.findUniqueOrThrow({ where: { id }, include: INVITE_INCLUDE });
    await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "INVITE_REVOKED", entityType: "invitation", entityId: id, branchId: invite.shopId, changes: { email: invite.email } });
    return invite;
  });
  await syncSetupSteps(actor.tenantId, actor.id);
  return (await inviteJson([revoked]))[0];
}

/** New token (the old link stops working) and a fresh 7-day expiry. Counts toward the daily limit. */
export async function resendInvitation(actor: AdminActor, id: string) {
  await loadForAdmin(actor, id);
  const token = newToken();
  const updated = await prisma.$transaction(async (tx) => {
    await assertDailyLimit(tx, actor.tenantId);
    const now = new Date();
    const changed = await tx.invitation.updateMany({
      where: { id, ...OPEN },
      data: { tokenHash: hashInviteToken(token), expiresAt: expiry(), lastSentAt: now },
    });
    if (changed.count !== 1) throw new AdminError("INVITE_NOT_OPEN");
    const invite = await tx.invitation.findUniqueOrThrow({ where: { id }, include: INVITE_INCLUDE });
    await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "INVITE_RESENT", entityType: "invitation", entityId: id, branchId: invite.shopId, changes: { email: invite.email } });
    return invite;
  });
  sendInBackground(actor, { email: updated.email!, shopId: updated.shopId, role: updated.role, expiresAt: updated.expiresAt }, token);
  return (await inviteJson([updated]))[0];
}

// ── Invitee side (public, token-based, runs as system) ───────────────────

async function findUsableInvite(token: string) {
  const invite = await prisma.invitation.findUnique({ where: { tokenHash: hashInviteToken(token) }, include: INVITE_INCLUDE });
  if (!invite || !invite.email || inviteStatus(invite) !== "pending") throw new AdminError("INVITE_INVALID");
  const branch = await prisma.shop.findFirst({
    where: { id: invite.shopId, tenantId: invite.tenantId, isActive: true },
    select: { id: true, name: true, tenant: { select: { id: true, name: true } } },
  });
  if (!branch) throw new AdminError("INVITE_INVALID");
  return { invite, branch };
}

/** GET /invitations/:token -> what the invitee is joining (for the sign-up screen). */
export async function previewInvitation(token: string) {
  return runAsSystem(async () => {
    const { invite, branch } = await findUsableInvite(token);
    return {
      email: invite.email,
      company: { id: branch.tenant.id, name: branch.tenant.name },
      branch: { id: branch.id, name: branch.name },
      role: invite.role.toLowerCase(),
      department: invite.department ? { id: invite.department.id, name: invite.department.name } : null,
      expires_at: invite.expiresAt.toISOString(),
    };
  });
}

/** POST /invitations/accept -> an approved, active account with the invited role, branch and department. */
export async function acceptInvitation(input: AcceptInvitationInput) {
  return runAsSystem(async () => {
    const { invite, branch } = await findUsableInvite(input.token);

    const failed = checkPasswordPolicy(input.password);
    if (failed.length) throw new AdminError("PASSWORD_POLICY", { failed_rules: failed });

    const email = invite.email!.toLowerCase();
    const existing = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
    if (existing) throw new AdminError("USER_EXISTS");

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const now = new Date();
    let user: { id: string; role: UserRole; shopId: string | null };
    try {
      user = await prisma.$transaction(async (tx) => {
        const fresh = await tx.user.create({
          data: {
            tenantId: invite.tenantId,
            shopId: invite.shopId,
            fullName: input.full_name,
            name: input.full_name,
            email,
            phone: input.phone,
            password: passwordHash,
            role: invite.role,
            status: "APPROVED",
            isActive: true,
            // The link was delivered to this address, which proves it.
            isEmailVerified: true,
          },
          select: { id: true, role: true, shopId: true },
        });
        // Single use: only one request can move the invitation out of the open state.
        const claimed = await tx.invitation.updateMany({
          where: { id: invite.id, ...OPEN, expiresAt: { gt: now } },
          data: { acceptedAt: now, usedAt: now, usedByUserId: fresh.id },
        });
        if (claimed.count !== 1) throw new AdminError("INVITE_INVALID");

        await tx.userBranchRole.create({
          data: { userId: fresh.id, tenantId: invite.tenantId, shopId: invite.shopId, role: invite.role, grantedById: invite.createdById, grantedAt: now },
        });
        if (invite.departmentId) {
          await tx.userDepartment.create({ data: { userId: fresh.id, departmentId: invite.departmentId, branchId: invite.shopId } });
        }
        await auditLog(
          {
            action: "ACCOUNT_CREATED",
            actorId: fresh.id,
            targetType: "user",
            targetId: fresh.id,
            tenantId: invite.tenantId,
            branchId: invite.shopId,
            email,
            metadata: { source: "invitation", role: invite.role, invitation_id: invite.id },
          },
          tx,
        );
        await writeAdminAudit(tx, {
          companyId: invite.tenantId,
          actorId: null,
          action: "INVITE_ACCEPTED",
          entityType: "invitation",
          entityId: invite.id,
          branchId: invite.shopId,
          changes: { user_id: fresh.id, role: invite.role, department_id: invite.departmentId },
        });
        return fresh;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AdminError("USER_EXISTS");
      throw e;
    }

    await syncSetupSteps(invite.tenantId, null);
    return {
      user_id: user.id,
      status: "approved",
      role: user.role.toLowerCase(),
      company_id: invite.tenantId,
      branch_id: branch.id,
      department_id: invite.departmentId,
    };
  });
}
