-- Constraints and indexes that schema.prisma cannot express.
-- They are part of the migrations too; this file is for databases built with `prisma db push` (CI, tests).
-- Apply AFTER rls/policies.sql: company_invites_sent_last_24h calls the RLS helper functions.

ALTER TABLE "business_settings"
  ADD CONSTRAINT "business_settings_invoice_numbering_check" CHECK (invoice_numbering IN ('per_branch', 'company')),
  ADD CONSTRAINT "business_settings_vat_rate_check" CHECK (vat_rate >= 0 AND vat_rate <= 100),
  ADD CONSTRAINT "business_settings_currency_check" CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "business_settings_next_invoice_no_check" CHECK (next_invoice_no >= 1);

ALTER TABLE "departments"
  ADD CONSTRAINT "departments_status_check" CHECK (status IN ('active', 'inactive')),
  ADD CONSTRAINT "departments_key_check" CHECK (key ~ '^[a-z0-9][a-z0-9_]{0,39}$');

ALTER TABLE "company_setup_steps"
  ADD CONSTRAINT "company_setup_steps_step_key_check"
  CHECK (step_key IN ('company_profile', 'branches', 'departments', 'team', 'business_settings'));

-- Branch codes are part of invoice numbers: upper-case letters/digits only, unique per company (index above).
ALTER TABLE "Shop"
  ADD CONSTRAINT "Shop_code_check" CHECK (code IS NULL OR code ~ '^[A-Z0-9]{2,10}$'),
  ADD CONSTRAINT "Shop_invoiceCode_check" CHECK ("invoiceCode" IS NULL OR "invoiceCode" ~ '^[A-Z0-9]{1,6}$');

-- One open invitation per email + branch (open = not accepted, not used, not revoked).
CREATE UNIQUE INDEX "invitations_one_open_per_email_branch"
  ON "invitations" (tenant_id, shop_id, lower(email))
  WHERE accepted_at IS NULL AND used_at IS NULL AND revoked_at IS NULL AND email IS NOT NULL;


-- Invitations sent (created or resent) by a company in the last 24 hours, for the 50/day limit.
-- SECURITY DEFINER so a branch admin counts the whole company, not only the rows RLS shows them;
-- an app user can only ask about their own company.
CREATE OR REPLACE FUNCTION public.company_invites_sent_last_24h(p_company text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM admin_audit_logs
   WHERE company_id = p_company
     AND (public.auth_user_id() IS NULL OR p_company = public.auth_tenant_id())
     AND action IN ('INVITE_CREATED', 'INVITE_RESENT')
     AND created_at > (now() AT TIME ZONE 'UTC') - interval '24 hours'
$$;
REVOKE ALL ON FUNCTION public.company_invites_sent_last_24h(text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION public.company_invites_sent_last_24h(text) TO app_user;
  END IF;
END $$;

-- BE-11 email outbox: known statuses and languages; a sent or failed email keeps no recipient or link.
ALTER TABLE "email_outbox"
  ADD CONSTRAINT "email_outbox_status_check" CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  ADD CONSTRAINT "email_outbox_language_check" CHECK (language IN ('en', 'si', 'ta')),
  ADD CONSTRAINT "email_outbox_attempts_check" CHECK (attempts >= 0),
  ADD CONSTRAINT "email_outbox_payload_cleared_check" CHECK (status IN ('pending', 'sending') OR payload IS NULL);

-- BE-06 company search: trigram index for ILIKE '%q%' on company names.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "Tenant_name_trgm_idx" ON "Tenant" USING gin (name gin_trgm_ops);
