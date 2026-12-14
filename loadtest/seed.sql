-- BE-14 load-test data: 1 company, 5 branches, 10,000 jobs over the last 120 days.
-- Run on a disposable database built like CI (db push + rls/policies.sql + extra-constraints.sql +
-- dashboard.sql):  psql "$LOADTEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f loadtest/seed.sql
-- Needs a superuser (triggers are skipped during the bulk insert; the rollup is rebuilt at the end).
-- Deterministic: setseed() makes every run produce the same data.

\set ON_ERROR_STOP on
BEGIN;
SELECT setseed(0.14);
-- Remove a previous run first: foreign-key cascades are triggers, so this must run before replica mode.
DELETE FROM daily_branch_metrics WHERE company_id = 'lt_co';
DELETE FROM notifications WHERE tenant_id = 'lt_co';
DELETE FROM user_branch_roles WHERE tenant_id = 'lt_co';
DELETE FROM "Tenant" WHERE id = 'lt_co';
DELETE FROM daily_branch_metrics WHERE company_id = 'lt_co';

SET LOCAL session_replication_role = replica; -- skip triggers while bulk loading

INSERT INTO "Tenant" (id, name, "updatedAt") VALUES ('lt_co', 'Load Test Co', public.utc_now());
INSERT INTO business_settings (id, company_id) VALUES ('lt_bs', 'lt_co');
INSERT INTO departments (id, company_id, key, name) VALUES ('lt_dep_repair', 'lt_co', 'repair', 'Repair'), ('lt_dep_inv', 'lt_co', 'inventory', 'Inventory');

INSERT INTO "Shop" (id, "shopCode", "tenantId", name, code, "invoiceCode", "updatedAt")
SELECT 'lt_b' || b, 'LT-' || b, 'lt_co', 'Branch ' || b, 'BR' || b, 'B' || b, public.utc_now() FROM generate_series(1, 5) b;

-- Users: owner; per branch 1 admin, 1 manager, 3 technicians, 2 front desk.
INSERT INTO "User" (id, "tenantId", "shopId", "fullName", email, password, role, "isSuperAdmin", "isActive", status, "isEmailVerified", "updatedAt")
VALUES ('lt_owner', 'lt_co', 'lt_b1', 'Owner', 'owner@lt.test', 'x', 'ADMIN', true, true, 'APPROVED', true, public.utc_now());
INSERT INTO "User" (id, "tenantId", "shopId", "fullName", email, password, role, "isSuperAdmin", "isActive", status, "isEmailVerified", "updatedAt")
SELECT 'lt_u_' || b || '_' || r.key || n, 'lt_co', 'lt_b' || b, initcap(r.key) || ' ' || b || '-' || n, 'lt_' || b || '_' || r.key || n || '@lt.test',
       'x', r.role::"UserRole", false, true, 'APPROVED', true, public.utc_now()
  FROM generate_series(1, 5) b
  CROSS JOIN (VALUES ('admin', 'ADMIN', 1), ('manager', 'MANAGER', 1), ('tech', 'TECHNICIAN', 3), ('desk', 'FRONT_DESK', 2)) r(key, role, cnt)
  CROSS JOIN LATERAL generate_series(1, r.cnt) n;
INSERT INTO user_branch_roles (id, user_id, tenant_id, shop_id, role)
SELECT 'lt_ubr_' || u.id, u.id, 'lt_co', u."shopId", u.role FROM "User" u WHERE u."tenantId" = 'lt_co' AND NOT u."isSuperAdmin";

-- 2,000 customers, 10,000 devices (one per job).
INSERT INTO "Customer" (id, "tenantId", "shopId", name, phone, "updatedAt")
SELECT 'lt_c' || c, 'lt_co', 'lt_b' || (1 + c % 5), 'Customer ' || c, '07' || lpad((c * 7919 % 100000000)::text, 8, '0'), public.utc_now()
  FROM generate_series(1, 2000) c;

CREATE TEMP TABLE lt_jobs ON COMMIT DROP AS
SELECT j,
       'lt_b' || (1 + j % 5) AS branch,
       'lt_c' || (1 + (j * 31) % 2000) AS customer,
       public.utc_now() - (random() * interval '120 days') AS created,
       random() AS r1, random() AS r2, random() AS r3
  FROM generate_series(1, 10000) j;
-- Customers belong to a branch: keep the job in the customer's branch.
UPDATE lt_jobs SET branch = 'lt_b' || (1 + ((j * 31) % 2000 + 1) % 5);

INSERT INTO "Device" (id, "tenantId", "shopId", "customerId", brand, model, imei, "updatedAt")
SELECT 'lt_d' || j, 'lt_co', branch, customer, (ARRAY['Samsung', 'Apple', 'Xiaomi', 'Huawei', 'Oppo'])[1 + j % 5], 'Model ' || (j % 97), 'IMEI' || lpad(j::text, 12, '0'), public.utc_now()
  FROM lt_jobs;

-- Status: older jobs are mostly finished; recent ones are spread over the open stages.
INSERT INTO "Repair" (id, "tenantId", "shopId", "customerId", "deviceId", reference, status, issue, "technicianId", "estimatedCompletionDate",
                      "createdAt", "updatedAt", completed_at, cancelled_at)
SELECT 'lt_j' || j, 'lt_co', branch, customer, 'lt_d' || j, 'SG-' || lpad(j::text, 5, '0'), s.status::"RepairStatus", 'Screen / battery',
       'lt_u_' || substring(branch FROM 5) || '_tech' || (1 + j % 3),
       created + interval '3 days', created, public.utc_now(),
       CASE WHEN s.status IN ('DELIVERED', 'PAID') THEN least(created + (interval '2 hours' + r2 * interval '94 hours'), public.utc_now()) END,
       CASE WHEN s.status = 'CANCELLED' THEN least(created + interval '1 day', public.utc_now()) END
  FROM lt_jobs
  CROSS JOIN LATERAL (SELECT CASE
           WHEN created < public.utc_now() - interval '14 days' THEN
             CASE WHEN r1 < 0.55 THEN 'PAID' WHEN r1 < 0.88 THEN 'DELIVERED' WHEN r1 < 0.93 THEN 'CANCELLED'
                  WHEN r1 < 0.96 THEN 'READY_TO_TAKE' ELSE 'IN_PROGRESS' END
           ELSE
             CASE WHEN r1 < 0.20 THEN 'NOT_STARTED' WHEN r1 < 0.45 THEN 'IN_PROGRESS' WHEN r1 < 0.55 THEN 'AWAITING_PARTS'
                  WHEN r1 < 0.70 THEN 'READY_TO_TAKE' WHEN r1 < 0.95 THEN 'DELIVERED' ELSE 'CANCELLED' END
         END AS status) s;

-- ~3% of finished jobs come back: the next job in the branch within 30 days becomes a rework
-- (same device, linked to the earlier job), as the rework trigger would do.
UPDATE "Repair" w SET "deviceId" = x.device, rework_of_job_id = x.original
  FROM (SELECT DISTINCT ON (n.id) n.id AS next_id, o.id AS original, o."deviceId" AS device
          FROM (SELECT id, "shopId", "deviceId", completed_at, row_number() OVER (ORDER BY id) AS rn
                  FROM "Repair" WHERE "tenantId" = 'lt_co' AND completed_at IS NOT NULL) o
          CROSS JOIN LATERAL (SELECT n.id FROM "Repair" n
                               WHERE n."tenantId" = 'lt_co' AND n."shopId" = o."shopId" AND n.id <> o.id
                                 AND n."createdAt" > o.completed_at AND n."createdAt" < o.completed_at + interval '30 days'
                               ORDER BY n."createdAt" LIMIT 1) n
         WHERE o.rn % 25 = 0
         ORDER BY n.id, o.completed_at DESC) x
 WHERE w.id = x.next_id;

-- Payments: full payment at completion, advances on 20% of jobs, 1,000 counter sales (no job).
INSERT INTO "Payment" (id, "tenantId", "shopId", "repairId", "customerId", "paymentMethod", "paymentType", amount, status, "paymentDate", "updatedAt")
SELECT 'lt_p' || r.id, 'lt_co', r."shopId", r.id, r."customerId", (ARRAY['CASH', 'CARD', 'BANK_TRANSFER'])[1 + abs(hashtext(r.id)) % 3]::"PaymentMethod",
       'FULL', round((1000 + random() * 24000)::numeric, 2), 'COMPLETED', r.completed_at, public.utc_now()
  FROM "Repair" r WHERE r."tenantId" = 'lt_co' AND r.completed_at IS NOT NULL;
INSERT INTO "Payment" (id, "tenantId", "shopId", "repairId", "customerId", "paymentMethod", "paymentType", amount, status, "paymentDate", "updatedAt")
SELECT 'lt_pa' || r.id, 'lt_co', r."shopId", r.id, r."customerId", 'CASH', 'ADVANCE', round((500 + random() * 2000)::numeric, 2), 'COMPLETED', r."createdAt", public.utc_now()
  FROM "Repair" r WHERE r."tenantId" = 'lt_co' AND abs(hashtext(r.id)) % 5 = 0;
INSERT INTO "Payment" (id, "tenantId", "shopId", "paymentMethod", "paymentType", amount, status, "paymentDate", "updatedAt")
SELECT 'lt_ps' || n, 'lt_co', 'lt_b' || (1 + n % 5), 'CASH', 'FULL', round((200 + random() * 5000)::numeric, 2), 'COMPLETED',
       public.utc_now() - random() * interval '120 days', public.utc_now()
  FROM generate_series(1, 1000) n;

-- Stock: 300 items per branch.
INSERT INTO "PartsInventory" (id, "tenantId", "shopId", "partName", "partNumber", "quantityInStock", "minimumStockLevel", "unitCost", "sellingPrice", "updatedAt")
SELECT 'lt_i' || b || '_' || n, 'lt_co', 'lt_b' || b,
       (ARRAY['Screen', 'Battery', 'Charging port', 'Camera', 'Speaker', 'Back glass'])[1 + n % 6] || ' ' || (ARRAY['Samsung', 'Apple', 'Xiaomi', 'Huawei', 'Oppo'])[1 + n % 5] || ' ' || n,
       'SKU-' || b || '-' || lpad(n::text, 4, '0'), floor(random() * 40)::int, 5, round((100 + random() * 9000)::numeric, 2)::float8, 12000, public.utc_now()
  FROM generate_series(1, 5) b CROSS JOIN generate_series(1, 300) n;

-- Job events: created + status change for finished jobs.
INSERT INTO "RepairTimelineEvent" (id, "repairId", type, description, "userId", "createdAt")
SELECT 'lt_e1' || r.id, r.id, 'CREATED', 'Repair created with status NOT_STARTED', 'lt_u_' || substring(r."shopId" FROM 5) || '_desk1', r."createdAt"
  FROM "Repair" r WHERE r."tenantId" = 'lt_co';
INSERT INTO "RepairTimelineEvent" (id, "repairId", type, description, "userId", "createdAt")
SELECT 'lt_e2' || r.id, r.id, 'STATUS_CHANGE', 'Status changed from IN_PROGRESS to ' || r.status::text, r."technicianId", coalesce(r.completed_at, r.cancelled_at)
  FROM "Repair" r WHERE r."tenantId" = 'lt_co' AND (r.completed_at IS NOT NULL OR r.cancelled_at IS NOT NULL);

SET LOCAL session_replication_role = origin;
SELECT public.rebuild_daily_branch_metrics() AS rollup_rows;
COMMIT;

ANALYZE;
SELECT (SELECT count(*) FROM "Repair" WHERE "tenantId" = 'lt_co') AS jobs,
       (SELECT count(*) FROM "Payment" WHERE "tenantId" = 'lt_co') AS payments,
       (SELECT count(*) FROM "PartsInventory" WHERE "tenantId" = 'lt_co') AS stock_items,
       (SELECT count(*) FROM "RepairTimelineEvent" e JOIN "Repair" r ON r.id = e."repairId" WHERE r."tenantId" = 'lt_co') AS events,
       (SELECT count(*) FROM "Repair" WHERE "tenantId" = 'lt_co' AND rework_of_job_id IS NOT NULL) AS reworks,
       (SELECT count(*) FROM daily_branch_metrics WHERE company_id = 'lt_co') AS rollup_rows;
