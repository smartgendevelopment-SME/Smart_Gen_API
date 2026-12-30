# ERD change log

Every schema change to the data model, newest first. Each entry names the ticket, the migration
that applies it and what changed. Migrations are applied by hand with psql, in name order (see the
migration folder). CI builds its database with `prisma migrate deploy` and checks it against
`schema.prisma` and `rls/policies.sql`.

---

## 2026-12-30 · Index catch-up for main's schema changes (PRs #19-#21)

Migration: `prisma/migrations/20261214140000_main_schema_index_catchup/migration.sql`

| Table | Change | Rules |
|---|---|---|
| Appointment, AuditLog, Customer, CustomerNote, Device, EmailVerificationToken, Notification, PartsInventory, PasswordResetToken, Payment, PurchaseOrder, RefreshToken, RegistrationRequest, Repair, RepairNote, RepairPartsUsed, RepairTimelineEvent, Task, auth_audit_logs, idempotency_keys | single-column indexes replaced by composite ones (e.g. Repair (shopId, status), (shopId, createdAt)); duplicate indexes on unique columns dropped | Indexes only, no data change. These were added to schema.prisma on main without a migration, so `prisma migrate deploy` databases didn't have them. Uses IF EXISTS / IF NOT EXISTS, so it is safe on databases that already got them through db push. |

---

## 2026-12-14 · BE-13 review fixes (PR #8)

Migration: `prisma/migrations/20261214130000_admin_setup_review/migration.sql`

| Table | Change | Rules |
|---|---|---|
| `business_settings` | added invoicing_started_at (nullable) | Set by the invoicing module when the first numbered invoice is issued. From then on invoice_numbering, invoice_prefix, next_invoice_no and every branch's invoice_code are read-only (409 INVOICE_SETTINGS_LOCKED). |
| `company_setup_steps` | backfill for companies that existed before BE-13 | completed_at recorded for steps their data already completes, so the first GET /admin/setup doesn't audit them all at once. No business_settings row is created: that step waits for the admin to save. |

---

## 2026-12-14 · BE-13 Admin setup and company configuration

Migration: `prisma/migrations/20261214120000_admin_setup_company_config/migration.sql`

### New tables

| Table | Columns | Keys and rules |
|---|---|---|
| `company_setup_steps` | id, company_id → Tenant, step_key, skipped_at, completed_at, updated_at | unique (company_id, step_key); step_key in company_profile, branches, departments, team, business_settings. A record of completions and skips; the live status is always derived from the data. |
| `departments` | id, company_id → Tenant, key, name, status, created_at, updated_at | unique (company_id, key); status in active/inactive; key `^[a-z0-9][a-z0-9_]{0,39}$`. Repair and Inventory are seeded for every company. |
| `user_departments` | id, user_id → User, department_id → departments, branch_id → Shop, created_at | unique (user_id, department_id, branch_id) |
| `business_settings` | id, company_id → Tenant (unique), vat_rate numeric(5,2), invoice_numbering, invoice_prefix, next_invoice_no bigint, currency char(3) default 'LKR', default_language default 'en', timezone default 'Asia/Colombo', created_at, updated_at | invoice_numbering in per_branch/company; vat_rate 0-100; currency `^[A-Z]{3}$`; next_invoice_no ≥ 1 |
| `admin_audit_logs` | id, company_id, branch_id, actor_id, action, entity_type, entity_id, changes jsonb, created_at | Append-only. No foreign keys, so the trail survives deleted rows. Indexed by (company_id, created_at) and (company_id, action, created_at). |

### Changed tables

| Table | Added columns | Rules |
|---|---|---|
| `Tenant` (company) | address, phone, tin, vat_registered (default false), logo_path, setup_dismissed_at | TIN required when vat_registered (API rule, 422 TIN_REQUIRED) |
| `Shop` (branch) | code, address, phone, invoice_code | unique (tenantId, code) and (tenantId, invoice_code); code `^[A-Z0-9]{2,10}$`, invoice_code `^[A-Z0-9]{1,6}$` |
| `invitations` | department_id → departments (SET NULL), accepted_at, revoked_at, last_sent_at | Partial unique index `invitations_one_open_per_email_branch` on (tenant_id, shop_id, lower(email)) while open. invited_by is the existing created_by_id. |

### Functions and security

- `public.company_invites_sent_last_24h(company)`, SECURITY DEFINER: invitation emails in the last
  24 h, for the 50 per day per company limit.
- RLS enabled on every new table (generated from `rls/role_matrix.json`, new kind `company`):
  departments and business_settings are readable by company staff and written by the owner only;
  company_setup_steps is owner only; user_departments is read by branch staff and written by
  branch admins; admin_audit_logs is read by the owner (or branch admins for their branches) and
  insert-only.
- 112 policies in total; no table without RLS.
