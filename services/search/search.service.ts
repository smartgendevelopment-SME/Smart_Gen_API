import { prisma } from "@/db/prisma";

/**
 * BE-14 global search across jobs, stock and users. Runs under the caller's RLS context, so a
 * Front Desk user of Branch A only ever gets Branch A jobs and stock, and only colleagues they share
 * a branch with. Matching is case-insensitive substring (ILIKE, trigram GIN indexes), ranked by
 * trigram similarity. Returns codes, names and statuses only: no customer contact details.
 */

export const SEARCH_TYPES = ["jobs", "stock", "users"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

/** Escapes LIKE wildcards so the query is matched literally. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function search(q: string, types: SearchType[], limit: number) {
  const pattern = likePattern(q);
  const want = new Set(types);

  const [jobs, stock, users] = await Promise.all([
    want.has("jobs")
      ? prisma.$queryRaw<any[]>`
          SELECT r.id, r.reference AS code, r.status::text AS status, r."shopId" AS branch_id,
                 nullif(trim(coalesce(d.brand, '') || ' ' || coalesce(d.model, '')), '') AS device
            FROM "Repair" r LEFT JOIN "Device" d ON d.id = r."deviceId"
           WHERE r.reference ILIKE ${pattern}
           ORDER BY similarity(r.reference, ${q}) DESC, r."createdAt" DESC
           LIMIT ${limit}`
      : null,
    want.has("stock")
      ? prisma.$queryRaw<any[]>`
          SELECT i.id, i."partName" AS name, i."partNumber" AS sku, i."quantityInStock" AS quantity,
                 i."minimumStockLevel" AS reorder_level, i."shopId" AS branch_id
            FROM "PartsInventory" i
           WHERE i."isActive" AND (i."partName" ILIKE ${pattern} OR i."partNumber" ILIKE ${pattern})
           ORDER BY greatest(similarity(i."partName", ${q}), similarity(coalesce(i."partNumber", ''), ${q})) DESC, i."partName"
           LIMIT ${limit}`
      : null,
    want.has("users")
      ? prisma.$queryRaw<any[]>`
          SELECT u.id, u."fullName" AS full_name, u.role::text AS role, u."shopId" AS branch_id
            FROM "User" u
           WHERE u."fullName" ILIKE ${pattern} AND u.status::text = 'APPROVED' AND u."isActive"
           ORDER BY similarity(u."fullName", ${q}) DESC, u."fullName"
           LIMIT ${limit}`
      : null,
  ]);

  return {
    q,
    jobs: jobs?.map((j) => ({ id: j.id, code: j.code, status: j.status.toLowerCase(), branch_id: j.branch_id, device: j.device })) ?? undefined,
    stock:
      stock?.map((s) => ({
        id: s.id,
        name: s.name,
        sku: s.sku,
        quantity: s.quantity,
        level: s.quantity <= 0 ? "out_of_stock" : s.quantity <= s.reorder_level ? "low_stock" : "in_stock",
        branch_id: s.branch_id,
      })) ?? undefined,
    users: users?.map((u) => ({ id: u.id, full_name: u.full_name, role: u.role.toLowerCase(), branch_id: u.branch_id })) ?? undefined,
  };
}
