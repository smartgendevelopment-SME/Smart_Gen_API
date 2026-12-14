-- BE-06 Company and branch lookup (public, rate limited).
-- GET /api/v1/companies?q= searches company names with ILIKE '%q%'; a trigram GIN index serves that
-- pattern (a btree index can't). Branch listing uses the existing "Shop"("tenantId") index.
-- Idempotent: safe to apply more than once.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "Tenant_name_trgm_idx" ON "Tenant" USING gin (name gin_trgm_ops);
