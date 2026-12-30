import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { getAdminBranchIds } from "@/services/auth/branches.service";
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
};

/**
 * Re-reads the caller from the database (the token may be stale) as system, so the explicit
 * checks decide between 403 and 404. Must be an active, approved user who is an admin somewhere.
 */
export async function loadAdmin(userId: string): Promise<AdminActor> {
  const user = await runAsSystem(() =>
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, fullName: true, email: true, role: true, tenantId: true, shopId: true, isSuperAdmin: true, status: true, isActive: true },
    }),
  );
  if (!user || user.status !== "APPROVED" || !user.isActive) throw new AdminError("NOT_BRANCH_ADMIN");
  const adminOf = await runAsSystem(() => getAdminBranchIds(user));
  if (adminOf !== "all" && adminOf.length === 0) throw new AdminError("NOT_BRANCH_ADMIN");
  return { ...user, adminOf };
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
