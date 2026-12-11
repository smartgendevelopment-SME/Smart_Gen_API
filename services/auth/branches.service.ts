import type { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";

export type BranchSummary = { id: string; name: string };

type BranchUser = {
  id: string;
  role: string;
  tenantId: string | null;
  shopId: string | null;
  isSuperAdmin: boolean;
};

/**
 * Branches (shops) a user may work in.
 * Super admin (company owner): every active shop in the tenant.
 * Everyone else: shops from user_branch_roles plus their primary shop.
 */
export async function getUserBranches(user: BranchUser): Promise<BranchSummary[]> {
  if (!user.tenantId) return []; // BE-05 sign-up that has not joined a company yet
  if (user.isSuperAdmin) {
    return prisma.shop.findMany({
      where: { tenantId: user.tenantId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
  }

  const roles = await prisma.userBranchRole.findMany({ where: { userId: user.id }, select: { shopId: true } });
  const ids = new Set(roles.map((r) => r.shopId));
  if (user.shopId) ids.add(user.shopId);
  if (ids.size === 0) return [];

  return prisma.shop.findMany({
    where: { id: { in: [...ids] }, tenantId: user.tenantId },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

/**
 * Shops where the user is an admin: all tenant shops for a super admin, otherwise
 * ADMIN rows in user_branch_roles plus the primary shop when their role is ADMIN.
 * Returns "all" for a super admin.
 */
export async function getAdminBranchIds(
  user: BranchUser,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<"all" | string[]> {
  if (user.isSuperAdmin) return "all";
  if (!user.tenantId) return [];

  const rows = await db.userBranchRole.findMany({
    where: { userId: user.id, tenantId: user.tenantId, role: "ADMIN" },
    select: { shopId: true },
  });
  const ids = new Set(rows.map((r) => r.shopId));
  if (user.role === "ADMIN" && user.shopId) ids.add(user.shopId);
  return [...ids];
}

export async function isBranchAdmin(user: BranchUser, shopId: string): Promise<boolean> {
  const ids = await getAdminBranchIds(user);
  return ids === "all" || ids.includes(shopId);
}
