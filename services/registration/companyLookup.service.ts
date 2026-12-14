import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { RegistrationError } from "@/utils/registrationErrors";

/**
 * BE-06: public company and branch lookup for the registration screens.
 *
 * A company is listed only when it has at least one branch the user can register into: active
 * (`isActive`) and accepting registrations (`acceptsStaffRegistrations`). These are the same checks
 * the BE-07 request makes, so every company and branch shown here can be picked on the next screen.
 * Companies have no status column, so a company with no such branch counts as inactive.
 *
 * Only the listed fields leave this file: no counts, addresses, phones, emails or codes.
 */
export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 100;
export const SEARCH_LIMIT = 10;

export type CompanyResult = { id: string; name: string };
export type BranchResult = { id: string; name: string; city: string | null };

/** Escapes LIKE wildcards, so "%" or "_" match themselves and can't list every company. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Companies whose name contains `q` (case-insensitive), at most 10. Names starting with `q` come
 * first, then the closest matches (pg_trgm similarity), then by name.
 *
 * The name match runs first (MATERIALIZED), so it uses the trigram index on "Tenant"(name) for 3+
 * characters; without that the planner walked every company in id order (184 ms instead of 21 ms at
 * 220,000 companies). Two characters have no trigram and scan the table (about 60 ms at that size).
 */
export async function searchCompanies(q: string): Promise<CompanyResult[]> {
  const term = q.trim();
  const pattern = escapeLike(term);
  return runAsSystem(() =>
    prisma.$queryRaw<CompanyResult[]>`
      WITH matches AS MATERIALIZED (
        SELECT t.id, t.name
          FROM "Tenant" t
         WHERE t.name ILIKE '%' || ${pattern} || '%' ESCAPE '\\'
      )
      SELECT m.id, m.name
        FROM matches m
       WHERE EXISTS (
               SELECT 1 FROM "Shop" s
                WHERE s."tenantId" = m.id AND s."isActive" AND s."acceptsStaffRegistrations")
       ORDER BY (m.name ILIKE ${pattern} || '%' ESCAPE '\\') DESC,
                similarity(m.name, ${term}) DESC,
                m.name, m.id
       LIMIT ${SEARCH_LIMIT}`,
  );
}

/**
 * Active branches of a company that accept registrations, by name. A company that does not exist,
 * or has no such branch, is COMPANY_NOT_FOUND: the same answer either way, so ids can't be probed.
 */
export async function listCompanyBranches(companyId: string): Promise<BranchResult[]> {
  if (!companyId || companyId.length > 64) throw new RegistrationError("COMPANY_NOT_FOUND");
  const branches = await runAsSystem(() =>
    prisma.shop.findMany({
      where: { tenantId: companyId, isActive: true, acceptsStaffRegistrations: true },
      select: { id: true, name: true, city: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
  );
  if (branches.length === 0) throw new RegistrationError("COMPANY_NOT_FOUND");
  return branches.map((b) => ({ id: b.id, name: b.name, city: b.city?.trim() || null }));
}
