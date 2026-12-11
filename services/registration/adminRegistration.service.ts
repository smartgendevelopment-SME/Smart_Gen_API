import type { Prisma, UserRole } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { auditLog } from "@/services/audit/auditLog.service";
import { runAsSystem } from "@/db/rlsContext";
import { logger } from "@/config/logger.config";
import { RegistrationError } from "@/utils/registrationErrors";
import { getAdminBranchIds } from "@/services/auth/branches.service";
import { sendRegistrationResultEmail } from "@/services/email/email.service";

type Actor = {
  id: string;
  role: string;
  tenantId: string;
  shopId: string | null;
  isSuperAdmin: boolean;
};

/** The caller, re-read from the database (the JWT may be stale). Must be an active, approved user. */
async function loadActor(actorId: string): Promise<Actor> {
  // BE-09: authorization lookups run as system, so the explicit checks below decide 403 vs 404.
  const actor = await runAsSystem(() =>
    prisma.user.findUnique({
      where: { id: actorId },
      select: { id: true, role: true, tenantId: true, shopId: true, isSuperAdmin: true, status: true, isActive: true },
    }),
  );
  if (!actor || actor.status !== "APPROVED" || !actor.isActive || !actor.tenantId) throw new RegistrationError("NOT_BRANCH_ADMIN");
  return { ...actor, tenantId: actor.tenantId };
}

/** Loads a request the actor may act on: 404 outside their company, 403 outside their branches. */
async function loadRequestForAdmin(actor: Actor, requestId: string) {
  // System read so another branch's request gives 403 NOT_BRANCH_ADMIN (RLS would hide it as 404).
  const request = await runAsSystem(() => prisma.staffRegistrationRequest.findUnique({ where: { id: requestId } }));
  if (!request || request.tenantId !== actor.tenantId) throw new RegistrationError("REQUEST_NOT_FOUND");

  const adminOf = await runAsSystem(() => getAdminBranchIds(actor));
  if (adminOf !== "all" && !adminOf.includes(request.shopId)) throw new RegistrationError("NOT_BRANCH_ADMIN");
  return request;
}

/** Row lock so two admins (or two clicks) can't both act on the same request. */
async function lockPendingRequest(tx: Prisma.TransactionClient, requestId: string) {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT status::text AS status FROM staff_registration_requests WHERE id = ${requestId} FOR UPDATE`;
  if (rows[0]?.status !== "PENDING") throw new RegistrationError("INVALID_STATE");
}

const lower = (v: string) => v.toLowerCase();

// ── List ──────────────────────────────────────────────────────────────────

export async function listRegistrations(
  actorId: string,
  q: { branch_id?: string; status: "pending" | "approved" | "rejected" | "all"; page: number; page_size: number },
) {
  const actor = await loadActor(actorId);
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
}

// ── Approve ───────────────────────────────────────────────────────────────

export async function approveRegistration(actorId: string, requestId: string, roleKey?: UserRole) {
  const actor = await loadActor(actorId);
  const request = await loadRequestForAdmin(actor, requestId);
  const role: UserRole = roleKey ?? request.role;
  const now = new Date();

  const applicant = await prisma.$transaction(async (tx) => {
    await lockPendingRequest(tx, request.id);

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

    const user = await tx.user.update({
      where: { id: request.userId },
      data: { status: "APPROVED", isActive: true, role, shopId: request.shopId },
      select: { id: true, email: true, fullName: true },
    });

    // Audit is part of the transaction: no approval without an audit entry. The role it grants
    // is recorded here (not as a separate ROLE_CHANGED), so the event is logged exactly once.
    await auditLog(
      {
        action: "REQUEST_APPROVED",
        actorId: actor.id,
        targetType: "registration_request",
        targetId: request.id,
        userId: user.id,
        tenantId: request.tenantId,
        branchId: request.shopId,
        email: user.email,
        metadata: { role, requested_role: request.role },
      },
      tx,
    );
    return user;
  });

  notifyApplicant(applicant, { approved: true, role, shopId: request.shopId });
  return { user_id: applicant.id, role: lower(role), branch_id: request.shopId };
}

// ── Reject ────────────────────────────────────────────────────────────────

export async function rejectRegistration(actorId: string, requestId: string, reason: string) {
  const actor = await loadActor(actorId);
  const request = await loadRequestForAdmin(actor, requestId);
  const now = new Date();

  const applicant = await prisma.$transaction(async (tx) => {
    await lockPendingRequest(tx, request.id);

    await tx.staffRegistrationRequest.update({
      where: { id: request.id },
      data: { status: "REJECTED", reviewedAt: now, reviewedById: actor.id, rejectReason: reason },
    });

    const user = await tx.user.update({
      where: { id: request.userId },
      data: { status: "REJECTED", isActive: false },
      select: { id: true, email: true, fullName: true },
    });

    // The free-text rejection reason stays on the request; the audit row only records the decision.
    await auditLog(
      {
        action: "REQUEST_REJECTED",
        actorId: actor.id,
        targetType: "registration_request",
        targetId: request.id,
        userId: user.id,
        tenantId: request.tenantId,
        branchId: request.shopId,
        email: user.email,
        metadata: { requested_role: request.role },
      },
      tx,
    );
    return user;
  });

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
