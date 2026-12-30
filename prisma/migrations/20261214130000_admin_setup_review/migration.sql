-- BE-13 review fixes (PR #8). Safe to run more than once.

-- 1. Invoice numbering lock: set when the first numbered invoice is issued. From then on
--    invoice_numbering, invoice_prefix, next_invoice_no and the branches' invoice codes are fixed.
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "invoicing_started_at" TIMESTAMP(3);

-- 2. Setup steps for companies that existed before BE-13. The status is always derived from the
--    data; this only records when each already-complete step was first seen complete, so the first
--    GET /admin/setup doesn't write a burst of SETUP_STEP_COMPLETED audit rows for old companies.
--    Same rules as services/admin/setup.service.ts. Departments were already seeded per company by
--    20261214120000. business_settings is NOT created here: that step means "the admin saved the
--    settings", so it stays todo until they do (GET returns the defaults meanwhile).
INSERT INTO "company_setup_steps" (id, company_id, step_key, completed_at, updated_at)
SELECT 'css_' || substr(md5(t.id || ':' || s.key), 1, 21), t.id, s.key, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
  FROM "Tenant" t
 CROSS JOIN LATERAL (
   SELECT 'company_profile' AS key
    WHERE coalesce(btrim(t.name), '') <> '' AND coalesce(btrim(t."address"), '') <> ''
      AND (NOT t."vatRegistered" OR coalesce(btrim(t."tin"), '') <> '')
   UNION ALL
   SELECT 'branches' WHERE EXISTS (SELECT 1 FROM "Shop" s WHERE s."tenantId" = t.id AND s."isActive")
   UNION ALL
   SELECT 'departments' WHERE EXISTS (SELECT 1 FROM "departments" d WHERE d.company_id = t.id AND d.status = 'active')
   UNION ALL
   SELECT 'team' WHERE EXISTS (SELECT 1 FROM "invitations" i WHERE i.tenant_id = t.id AND i.revoked_at IS NULL)
                    OR EXISTS (SELECT 1 FROM "User" u WHERE u."tenantId" = t.id AND u.status = 'APPROVED'
                                  AND u."isActive" AND NOT u."isSuperAdmin")
   UNION ALL
   SELECT 'business_settings' WHERE EXISTS (SELECT 1 FROM "business_settings" b WHERE b.company_id = t.id)
 ) s
ON CONFLICT (company_id, step_key) DO NOTHING;
