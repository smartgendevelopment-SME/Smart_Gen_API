import type { Prisma, UserRole } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { logger } from "@/config/logger.config";
import { RegistrationError } from "@/utils/registrationErrors";
import { getAdminBranchIds } from "@/services/auth/branches.service";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { sendRegistrationResultEmail } from "@/services/email/email.service";

type Actor = {
  id: string;
  role: string;
  tenantId: string;
  shopId: string | null;
  isSuperAdmin: boolean;
};

/** The caller, re-read from the database (the JWT may be stale). Must be an active, approved user. */
/**
 * Outside a transaction the lookup runs as system (BE-09), so the explicit checks decide 403 vs 404.
 * Inside the approve/reject transaction it runs in the caller's RLS context: they can always read
 * their own row.
 */
async function loadActor(actorId: string, db?: Prisma.TransactionClient): Promise<Actor> {
  const select = { id: true, role: true, tenantId: true, shopId: true, isSuperAdmin: true, status: true, isActive: true } as const;
  const actor = db
    ? await db.user.findUnique({ where: { id: actorId }, select })
    : await runAsSystem(() => prisma.user.findUnique({ where: { id: actorId }, select }));
  if (!actor || !actor.tenantId || actor.status !== "APPROVED" || !actor.isActive) {
    throw new RegistrationError("NOT_BRANCH_ADMIN");
  }
  return { ...actor, tenantId: actor.tenantId };
}

/**
 * Pre-check before the transaction, as system: 404 outside the actor's company, 403 outside their
 * branches. Under RLS another branch's request would be invisible and give 404 instead of 403.
 */
async function precheckRequestForAdmin(actorId: string, requestId: string) {
  const actor = await loadActor(actorId);
  const request = await runAsSystem(() => prisma.staffRegistrationRequest.findUnique({ where: { id: requestId } }));
  if (!request || request.tenantId !== actor.tenantId) throw new RegistrationError("REQUEST_NOT_FOUND");
  const adminOf = await runAsSystem(() => getAdminBranchIds(actor));
  if (adminOf !== "all" && !adminOf.includes(request.shopId)) throw new RegistrationError("NOT_BRANCH_ADMIN");
}

/**
 * Inside the approve/reject transaction (PR #4 review): locks the request row, so two admins (or two
 * clicks) can't both act on it, then re-checks the admin with the same lock held: the actor row is
 * locked FOR SHARE, so a parallel demotion or disable waits for this decision or happens first and
 * is seen here. Runs in the caller's RLS context, so a request they can no longer update is not
 * found. Same answers as the pre-check: 404 outside the company, 403 outside the admin's branches,
 * 409 when the request is no longer pending.
 */
async function lockRequestForAdmin(tx: Prisma.TransactionClient, actorId: string, requestId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorId} FOR SHARE`;
  const actor = await loadActor(actorId, tx);

  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM staff_registration_requests WHERE id = ${requestId} FOR UPDATE`;
  if (locked.length === 0) throw new RegistrationError("REQUEST_NOT_FOUND");
  const request = await tx.staffRegistrationRequest.findUniqueOrThrow({ where: { id: requestId } });
  if (request.tenantId !== actor.tenantId) throw new RegistrationError("REQUEST_NOT_FOUND");

  const adminOf = await getAdminBranchIds(actor, tx);
  if (adminOf !== "all" && !adminOf.includes(request.shopId)) throw new RegistrationError("NOT_BRANCH_ADMIN");
  if (request.status !== "PENDING") throw new RegistrationError("INVALID_STATE");
  return { actor, request };
}

/**
 * The applicant must still be waiting: a user disabled (or otherwise changed) after submitting is
 * not re-enabled by an approval. Conditional update, so it also holds against parallel changes.
 */
async function moveApplicant(
  tx: Prisma.TransactionClient,
  userId: string,
  data: Prisma.UserUpdateManyMutationInput & { shopId?: string },
) {
  const moved = await tx.user.updateMany({ where: { id: userId, status: "PENDING" }, data });
  if (moved.count !== 1) throw new RegistrationError("APPLICANT_NOT_PENDING");
  return tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, fullName: true } });
}

const lower = (v: string) => v.toLowerCase();

// ── List ──────────────────────────────────────────────────────────────────

export async function listRegistrations(
  actorId: string,
  q: { branch_id?: string; status: "pending" | "approved" | "rejected" | "all"; page: number; page_size: number },
) {
  const actor = await loadActor(actorId);
  return runAsSystem(async () => {
    const adminOf = await getAdminBranchIds(actor);

    let shopFilter: Prisma.StaffRegistrationRequestWhereInput["shopId"];
    if (q.branch_id) {
      if (adminOf !== "all" && !adminOf.includes(q.branch_id)) throw new RegistrationError("NOT_BRANCH_ADMIN");
      shopFilter = q.branch_id;
    } else if (adminOf !== "all") {
      if (adminOf.length === 0) throw new RegistrationError("NOT_BRANCH_ADMIN");
      shopFilter = { in: adminOf };
    }

    const where: Prisma.StaffRegistrationRequestWhereInput = {
      tenantId: actor.tenantId,
      ...(shopFilter ? { shopId: shopFilter } : {}),
      ...(q.status !== "all" ? { status: q.status.toUpperCase() as "PENDING" | "APPROVED" | "REJECTED" } : {}),
    };

    const [total, rows] = await Promise.all([
      prisma.staffRegistrationRequest.count({ where }),
      prisma.staffRegistrationRequest.findMany({
        where,
        orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
        skip: (q.page - 1) * q.page_size,
        take: q.page_size,
      }),
    ]);

    const [users, shops] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: rows.map((r) => r.userId) } },
        select: { id: true, fullName: true, email: true, phone: true },
      }),
      prisma.shop.findMany({ where: { id: { in: rows.map((r) => r.shopId) } }, select: { id: true, name: true } }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const shopById = new Map(shops.map((s) => [s.id, s]));

    return {
      items: rows.map((r) => {
        const u = userById.get(r.userId);
        return {
          request_id: r.id,
          user: { id: r.userId, full_name: u?.fullName ?? null, email: u?.email ?? null, phone: u?.phone ?? null },
          branch: shopById.get(r.shopId) ?? { id: r.shopId, name: null },
          role: lower(r.role),
          job_title: r.jobTitle,
          employee_id: r.employeeId,
          approver_id: r.approverId,
          note_to_admin: r.noteToAdmin,
          preferred_language: r.preferredLanguage,
          pos_enabled: r.posEnabled,
          status: lower(r.status),
          submitted_at: r.submittedAt.toISOString(),
          reviewed_at: r.reviewedAt?.toISOString() ?? null,
          reject_reason: r.rejectReason,
        };
      }),
      total,
      page: q.page,
      page_size: q.page_size,
    };
  });
}

// ── Approve ───────────────────────────────────────────────────────────────

export async function approveRegistration(actorId: string, requestId: string, roleKey?: UserRole) {
  await precheckRequestForAdmin(actorId, requestId);
  const now = new Date();

  const { applicant, request, role } = await runAsSystem(() => prisma.$transaction(async (tx) => {
    const { actor, request } = await lockRequestForAdmin(tx, actorId, requestId);
    const role: UserRole = roleKey ?? request.role;

    // PR #4 review: ADMIN is never granted by a branch admin on their own say-so. Allowed only for
    // the company owner, or when the applicant asked for ADMIN with a valid invitation (BE-07).
    if (role === "ADMIN" && !actor.isSuperAdmin && !(request.role === "ADMIN" && request.invitationId)) {
      throw new RegistrationError("ADMIN_ROLE_NOT_ALLOWED");
    }

    const user = await moveApplicant(tx, request.userId, { status: "APPROVED", isActive: true, role, shopId: request.shopId });

    await tx.staffRegistrationRequest.update({
      where: { id: request.id },
      data: {
        status: "APPROVED",
        role,
        posEnabled: role === "FRONT_DESK" ? request.posEnabled : false,
        reviewedAt: now,
        reviewedById: actor.id,
        rejectReason: null,
      },
    });

    await tx.userBranchRole.upsert({
      where: { userId_shopId: { userId: request.userId, shopId: request.shopId } },
      create: { userId: request.userId, tenantId: request.tenantId, shopId: request.shopId, role, grantedById: actor.id, grantedAt: now },
      update: { role, grantedById: actor.id, grantedAt: now },
    });

    // Audit is part of the transaction: no approval without an audit entry.
    await tx.authAuditLog.create({
      data: {
        event: "REQUEST_APPROVED",
        userId: user.id,
        tenantId: request.tenantId,
        actorId: actor.id,
        emailHash: hashEmail((user.email ?? "").toLowerCase()),
        reason: `request=${request.id};branch=${request.shopId};role=${role};requested_role=${request.role}`,
      },
    });
    return { applicant: user, request, role };
  }));

  notifyApplicant(applicant, { approved: true, role, shopId: request.shopId });
  return { user_id: applicant.id, role: lower(role), branch_id: request.shopId };
}

// ── Reject ────────────────────────────────────────────────────────────────

export async function rejectRegistration(actorId: string, requestId: string, reason: string) {
  await precheckRequestForAdmin(actorId, requestId);
  const now = new Date();

  const { applicant, request } = await runAsSystem(() => prisma.$transaction(async (tx) => {
    const { actor, request } = await lockRequestForAdmin(tx, actorId, requestId);

    const user = await moveApplicant(tx, request.userId, { status: "REJECTED", isActive: false });

    await tx.staffRegistrationRequest.update({
      where: { id: request.id },
      data: { status: "REJECTED", reviewedAt: now, reviewedById: actor.id, rejectReason: reason },
    });

    await tx.authAuditLog.create({
      data: {
        event: "REQUEST_REJECTED",
        userId: user.id,
        tenantId: request.tenantId,
        actorId: actor.id,
        emailHash: hashEmail((user.email ?? "").toLowerCase()),
        reason: `request=${request.id};branch=${request.shopId};requested_role=${request.role}`,
      },
    });
    return { applicant: user, request };
  }));

  notifyApplicant(applicant, { approved: false, reason, shopId: request.shopId });
  return {
    request_id: request.id,
    user_id: applicant.id,
    status: "rejected",
    reject_reason: reason,
    reviewed_at: now.toISOString(),
  };
}

/** Sends the result email in the background; failures are logged, never returned. */
function notifyApplicant(
  user: { id: string; email: string | null; fullName: string },
  result: { approved: true; role: UserRole; shopId: string } | { approved: false; reason: string; shopId: string },
) {
  if (!user.email) return;
  setImmediate(async () => {
    try {
      const shop = await prisma.shop.findUnique({ where: { id: result.shopId }, select: { name: true } });
      const branchName = shop?.name ?? "your branch";
      await sendRegistrationResultEmail(
        { id: user.id, email: user.email!, name: user.fullName },
        result.approved
          ? { approved: true, role: result.role.replace("_", " ").toLowerCase(), branchName }
          : { approved: false, reason: result.reason, branchName },
      );
    } catch (e: any) {
      logger.warn({ err: e?.message, userId: user.id }, "[AdminRegistration] result email failed");
    }
  });
}
