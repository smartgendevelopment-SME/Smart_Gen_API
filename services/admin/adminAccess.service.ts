import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { AdminError } from "@/utils/adminErrors";

export type AdminActor = {
  id: string;
  fullName: string;
  email: string | null;
  role: string;
  tenantId: string;
  shopId: string | null;
  isSuperAdmin: boolean;
  /** "all" for the company owner, else the branches where the user is ADMIN. */
  adminOf: "all" | string[];
  /** Every branch of the company, oldest first (BE-14 dashboard scope). */
  companyBranchIds: string[];
};

/**
 * Re-reads the caller from the database (the token may be stale) as system, so the explicit
 * checks decide between 403 and 404. Must be an active, approved user who is an admin somewhere.
 */
export async function loadAdmin(userId: string): Promise<AdminActor> {
  // One round trip (BE-14 load test: these lookups ran on every dashboard request and queued for
  // connections). Same rule as getAdminBranchIds: ADMIN rows in user_branch_roles of the user's own
  // company, plus the primary branch when User.role is ADMIN; the owner administers everything.
  const [row] = await runAsSystem(() =>
    prisma.$queryRaw<
      Array<{
        id: string; fullName: string; email: string | null; role: string; tenantId: string; shopId: string | null;
        isSuperAdmin: boolean; status: string; isActive: boolean; adminRoles: string[]; companyBranchIds: string[];
      }>
    >`
      SELECT u.id, u."fullName", u.email, u.role::text AS role, u."tenantId", u."shopId", u."isSuperAdmin",
             u.status::text AS status, u."isActive",
             ARRAY(SELECT b.shop_id FROM user_branch_roles b
                    WHERE b.user_id = u.id AND b.tenant_id = u."tenantId" AND b.role::text = 'ADMIN') AS "adminRoles",
             ARRAY(SELECT s.id FROM "Shop" s WHERE s."tenantId" = u."tenantId" ORDER BY s."createdAt", s.id) AS "companyBranchIds"
        FROM "User" u
       WHERE u.id = ${userId}`,
  );
  if (!row || row.status !== "APPROVED" || !row.isActive) throw new AdminError("NOT_BRANCH_ADMIN");
  const { adminRoles, companyBranchIds, ...user } = row;
  let adminOf: "all" | string[];
  if (user.isSuperAdmin) adminOf = "all";
  else {
    const ids = new Set(adminRoles);
    if (user.role === "ADMIN" && user.shopId) ids.add(user.shopId);
    adminOf = [...ids];
  }
  if (adminOf !== "all" && adminOf.length === 0) throw new AdminError("NOT_BRANCH_ADMIN");
  return { ...user, adminOf, companyBranchIds };
}

/** Company-level configuration (setup, company profile, settings, departments, new branches): owner only. */
export async function loadCompanyAdmin(userId: string): Promise<AdminActor> {
  let actor: AdminActor;
  try {
    actor = await loadAdmin(userId);
  } catch {
    throw new AdminError("NOT_COMPANY_ADMIN");
  }
  if (!actor.isSuperAdmin) throw new AdminError("NOT_COMPANY_ADMIN");
  return actor;
}

export function assertBranchAdmin(actor: AdminActor, branchId: string): void {
  if (actor.adminOf !== "all" && !actor.adminOf.includes(branchId)) throw new AdminError("NOT_BRANCH_ADMIN");
}
