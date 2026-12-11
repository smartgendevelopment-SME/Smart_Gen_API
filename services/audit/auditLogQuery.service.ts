import type { AuthAuditEvent, Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import type { AdminActor } from "@/services/admin/adminAccess.service";
import { AdminError } from "@/utils/adminErrors";
import { isDateOnly, type AuditLogsQuery } from "@/validators/admin/auditLog.validator";

/**
 * BE-10: GET /admin/audit-logs. Read-only, admins only, by branch:
 *  - the company owner sees every event of the company (branch_id=all also includes events with
 *    no branch, e.g. a company created before its first branch);
 *  - a branch admin sees the events of the branches they administer.
 * The query runs under RLS (rls_auth_audit_logs_select enforces the same rule in Postgres).
 */

/** UTC start of a company-local calendar day (business_settings.timezone, default Asia/Colombo). */
async function dayStartUtc(companyId: string, day: string, plusDays = 0): Promise<Date> {
  const rows = await prisma.$queryRaw<Array<{ at: Date }>>`
    SELECT public.day_start_utc(${day}::date + ${plusDays}::int, public.company_tz(${companyId})) AS at`;
  return rows[0].at;
}

/** from/to are inclusive: a day means the whole local day, a timestamp that exact instant. */
async function bounds(companyId: string, q: AuditLogsQuery): Promise<{ gte?: Date; lt?: Date }> {
  const gte = q.from ? (isDateOnly(q.from) ? await dayStartUtc(companyId, q.from) : new Date(q.from)) : undefined;
  const lt = q.to ? (isDateOnly(q.to) ? await dayStartUtc(companyId, q.to, 1) : new Date(new Date(q.to).getTime() + 1)) : undefined;
  if (gte && lt && gte >= lt) throw new AdminError("VALIDATION_ERROR", { errors: { to: "Must not be before from" } });
  return { gte, lt };
}

export async function listAuditLogs(actor: AdminActor, q: AuditLogsQuery) {
  const mine = actor.companyBranchIds.filter((id) => actor.adminOf === "all" || actor.adminOf.includes(id));

  let branchFilter: Prisma.AuthAuditLogWhereInput = {};
  if (q.branch_id !== "all") {
    if (!actor.companyBranchIds.includes(q.branch_id)) throw new AdminError("BRANCH_NOT_FOUND");
    if (!mine.includes(q.branch_id)) throw new AdminError("NOT_BRANCH_ADMIN");
    branchFilter = { branchId: q.branch_id };
  } else if (actor.adminOf !== "all") {
    branchFilter = { branchId: { in: mine } };
  }

  const createdAt = await bounds(actor.tenantId, q);
  const where: Prisma.AuthAuditLogWhereInput = {
    tenantId: actor.tenantId,
    ...branchFilter,
    ...(q.action.length ? { event: { in: q.action as AuthAuditEvent[] } } : {}),
    ...(createdAt.gte || createdAt.lt ? { createdAt } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.authAuditLog.count({ where }),
    prisma.authAuditLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (q.page - 1) * q.page_size,
      take: q.page_size,
      select: {
        id: true,
        event: true,
        actorId: true,
        targetType: true,
        targetId: true,
        userId: true,
        branchId: true,
        ip: true,
        userAgent: true,
        reason: true,
        metadata: true,
        createdAt: true,
      },
    }),
  ]);

  // Display names, limited to this company. As system: an admin may see an event about a user
  // whose row RLS would hide (e.g. someone who moved to another branch since).
  const userIds = [...new Set(rows.flatMap((r) => [r.actorId, r.userId]).filter((v): v is string => !!v))];
  const branchIds = [...new Set(rows.map((r) => r.branchId).filter((v): v is string => !!v))];
  const [users, branches] = await runAsSystem(() =>
    Promise.all([
      userIds.length ? prisma.user.findMany({ where: { id: { in: userIds }, tenantId: actor.tenantId }, select: { id: true, fullName: true } }) : [],
      branchIds.length ? prisma.shop.findMany({ where: { id: { in: branchIds }, tenantId: actor.tenantId }, select: { id: true, name: true } }) : [],
    ]),
  );
  const userName = new Map(users.map((u) => [u.id, u.fullName]));
  const branchName = new Map(branches.map((b) => [b.id, b.name]));

  return {
    items: rows.map((r) => ({
      id: r.id,
      action: r.event,
      created_at: r.createdAt.toISOString(),
      actor: r.actorId ? { id: r.actorId, full_name: userName.get(r.actorId) ?? null } : null,
      target: r.targetType ? { type: r.targetType, id: r.targetId } : null,
      user: r.userId ? { id: r.userId, full_name: userName.get(r.userId) ?? null } : null,
      branch: r.branchId ? { id: r.branchId, name: branchName.get(r.branchId) ?? null } : null,
      ip: r.ip,
      user_agent: r.userAgent,
      reason: r.reason,
      metadata: r.metadata,
    })),
    page: q.page,
    page_size: q.page_size,
    total,
    total_pages: Math.ceil(total / q.page_size),
  };
}
