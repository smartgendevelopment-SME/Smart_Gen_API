import { prisma } from "@/db/prisma";

export type BranchSummary = { id: string; name: string };

/**
 * Branches (shops) a user may work in.
 * ADMIN: every active shop in the tenant. Everyone else: their assigned shop, if any.
 */
export async function getUserBranches(user: {
  role: string;
  tenantId: string;
  shopId: string | null;
}): Promise<BranchSummary[]> {
  if (user.role === "ADMIN") {
    return prisma.shop.findMany({
      where: { tenantId: user.tenantId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
  }

  if (!user.shopId) return [];

  const shop = await prisma.shop.findUnique({
    where: { id: user.shopId },
    select: { id: true, name: true },
  });
  return shop ? [shop] : [];
}
