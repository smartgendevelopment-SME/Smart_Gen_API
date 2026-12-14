# ERD change log

Every schema change to the data model, newest first. Each entry names the ticket, the migration
that applies it and what changed. Migrations are applied by hand with psql (see the migration
folder); databases built with `prisma db push` also need `prisma/sql/extra-constraints.sql`
and `rls/policies.sql`.

---

## 2026-12-18 · BE-06 Company and branch lookup

Migration: `prisma/migrations/20261218120000_company_lookup/migration.sql`. Databases built with
`prisma db push` get the index from `prisma/sql/extra-constraints.sql`.

### New index

| Table | Index | Why |
|---|---|---|
| `Tenant` | `Tenant_name_trgm_idx`: GIN on `name gin_trgm_ops` (extension `pg_trgm`) | `GET /api/v1/companies?q=` matches names with `ILIKE '%q%'`, which a btree index can't serve. |

No new columns. Companies have no status column: the lookup treats a company as active when it has at
least one branch with `isActive` and `acceptsStaffRegistrations` (the same checks as the BE-07
request). A closed branch is `isActive = false`; branches have no `deleted_at`.

---

## 2026-12-17 · BE-11 Email templates and delivery

Migration: `prisma/migrations/20261217120000_email_outbox/migration.sql`. Databases built with
`prisma db push` get the checks from `prisma/sql/extra-constraints.sql`.

### New table

| Table | Columns | Keys and rules |
|---|---|---|
| `email_outbox` | id, to_hash, template, language, payload, status, attempts, next_attempt_at, locked_until, last_error, provider_message_id, user_id, created_at, sent_at, updated_at | status in pending/sending/sent/failed; language in en/si/ta; payload (recipient + template variables) is AES-256-GCM encrypted and must be NULL once sent or failed; to_hash is the HMAC email hash also used by the audit log. Indexes (status, next_attempt_at) and (to_hash, created_at). No foreign keys (user_id is for lookups only). Rows older than 30 days are deleted by the worker. RLS on, service role only (kind `system`). |

`EmailLog` is no longer written; the outbox replaces it for the auth and register emails.

---

## 2026-12-12 · BE-05 Account registration and email verification (merged in BE-12)

Migration: `prisma/migrations/20261212000000_be05_registration_email_verification/migration.sql`
(BE-05 by Yasiru, rewritten to fit the BE-09 to BE-10 chain and safe to run more than once). Its
folder name sorts before BE-09: on a database that is already past BE-10, apply it by hand, then
re-apply `rls/policies.sql`.

### Changed enums and tables

| Object | Change | Notes |
|---|---|---|
| `UserStatus` | + `UNVERIFIED` (before REGISTERED) | Self sign-up that has not entered its email code yet. Cannot sign in (403 EMAIL_NOT_VERIFIED). After the code: REGISTERED. |
| `UserRole` | + `FRONT_DESK` if missing | Already added by BE-07 on most databases. |
| `User` | tenantId now nullable; + email_verified_at, preferred_language (default `en`) | A BE-05 sign-up has no company until its BE-07 request picks one. Sign-in treats an approved account without a company as ACCOUNT_DISABLED. |
| `idempotency_keys` | user_id renamed to scope; unique (scope, endpoint, key) | scope is the user id (BE-07 requests) or `public` (BE-05 sign-up, no user yet). |

### New table

| Table | Columns | Keys and rules |
|---|---|---|
| `email_verifications` | id, user_id → User (cascade), code_hash, expires_at, attempts, max_attempts (5), is_resend, used_at, created_at | Index (user_id, created_at). The 6-digit code is stored as a sha256 hash only; valid 10 minutes. RLS on, service role only (kind `system` in `rls/role_matrix.json`). |

---

## 2026-12-16 · BE-10 Audit log for auth events

Migration: `prisma/migrations/20261216120000_auth_audit_log/migration.sql`. Databases built with
`prisma db push` get the append-only triggers from `rls/policies.sql`.

### Changed enums and tables

| Object | Change | Notes |
|---|---|---|
| `AuthAuditEvent` | + `ACCOUNT_CREATED`, `EMAIL_VERIFIED`, `ROLE_CHANGED` | Full list: LOGIN_SUCCESS, LOGIN_FAILED, LOGIN_LOCKED, PASSWORD_RESET_REQUESTED, PASSWORD_RESET_COMPLETED, ACCOUNT_CREATED, EMAIL_VERIFIED, REGISTRATION_SUBMITTED, REQUEST_APPROVED, REQUEST_REJECTED, ROLE_CHANGED. |
| `auth_audit_logs` (the ticket's audit_logs) | + target_type, target_id, branch_id, metadata jsonb (default `{}`); email_hash now nullable | target_type: user, registration_request or onboarding_request. metadata holds whitelisted keys only. Existing rows backfilled: target = user_id; branch = the registration request's branch, else the user's primary branch. |

### Indexes

auth_audit_logs (tenant_id, created_at), (branch_id, created_at), (tenant_id, event, created_at).

### Security

- Append-only: UPDATE, DELETE and TRUNCATE revoked from PUBLIC and app_user on `auth_audit_logs` and
  `admin_audit_logs`, and triggers (`audit_append_only()`) refuse them for every role, the table owner
  included. Only a superuser session with `session_replication_role = replica` can bypass them.
- RLS read rule changed from "users of my branches" to the row's branch: the company owner reads the
  whole company, a branch ADMIN the rows of their branches. Insert rule unchanged (only as yourself).

---

## 2026-12-15 · BE-14 Admin dashboard data API

Migration: `prisma/migrations/20261215120000_admin_dashboard/migration.sql`. Databases built with
`prisma db push` also need `prisma/sql/dashboard.sql` (after `rls/policies.sql` and
`prisma/sql/extra-constraints.sql`). Metric definitions: `docs/DATA_DICTIONARY.md`.

### Changed enums and tables

| Object | Change | Notes |
|---|---|---|
| `RepairStatus` | + `AWAITING_PARTS`, `CANCELLED` | Open = NOT_STARTED, IN_PROGRESS, AWAITING_PARTS, READY_TO_TAKE. Completed (handed over) = DELIVERED, PAID. |
| `Repair` (job) | + completed_at, cancelled_at, rework_of_job_id → Repair (SET NULL) | Set by trigger `trg_repair_lifecycle`, never by the API. Existing DELIVERED/PAID jobs are backfilled with completed_at = updatedAt. |
| `Repair` (existing columns) | none | The ticket's names map to existing columns: due_at = `estimatedCompletionDate`, assigned_technician_id = `technicianId`, quoted_price / actual_price = `estimatedCost` / `finalCost` (not used by any metric; revenue comes from payments). |
| `business_settings` | + rework_window_days int default 30 | N in the rework rule; changeable per company without a deploy. |

### New tables

| Table | Columns | Keys and rules |
|---|---|---|
| `notifications` | id, user_id → User (cascade), tenant_id, branch_id, type, title, body, entity_type, entity_id, dedupe_key, read_at, created_at | unique (user_id, dedupe_key); indexes (user_id, read_at), (user_id, created_at). RLS: a user reads and marks only their own rows; rows are inserted only by SECURITY DEFINER functions. |
| `daily_branch_metrics` | id, company_id, branch_id, department (text: repair / inventory), day date, jobs_created, jobs_completed, revenue numeric(14,2), rework_count, overdue, refreshed_at | unique (branch_id, department, day); index (company_id, day). No foreign keys (rollup). The ticket's department_id is the department key, since departments are per company. RLS: branch kind, read by admins only, written only by the rollup functions. |

### Indexes

Repair (shopId, status), (completed_at), (technicianId, completed_at), (estimatedCompletionDate),
(rework_of_job_id), (deviceId, completed_at), (shopId, createdAt); Payment (shopId, paymentDate);
RepairTimelineEvent (createdAt); pg_trgm GIN on Repair.reference, PartsInventory.partName,
PartsInventory.partNumber and User.fullName.

### Functions and triggers

- Time: `utc_now()`, `company_tz(company)`, `local_day(ts, tz)`, `day_start_utc(day, tz)`.
- Metrics (SECURITY INVOKER, so RLS applies): `metric_open_jobs`, `metric_overdue_jobs`,
  `metric_completed_jobs`, `metric_revenue`, `metric_avg_turnaround_hours`,
  `metric_repair_snapshot`, `metric_inventory_snapshot`, `metric_team_performance`. The Reports
  revenue endpoint uses `metric_revenue` too.
- Lifecycle: `trg_repair_lifecycle` sets completed_at / cancelled_at and links reworks.
- Rollup: `refresh_daily_branch_metrics(branch, day)`, `refresh_daily_branch_metrics_all(days)`,
  `rebuild_daily_branch_metrics()`; triggers on Repair and Payment refresh the affected day.
- Notifications: `notify_branch`, `branch_recipients`, `notify_overdue_jobs()`, triggers
  `trg_stock_notify` (PartsInventory) and `trg_registration_notify` (staff_registration_requests).
- RLS: 115 policies in total; no table without RLS.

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
