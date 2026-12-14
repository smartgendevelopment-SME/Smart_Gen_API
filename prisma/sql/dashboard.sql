-- ============================================================================
-- BE-14 Admin dashboard: metric definitions, daily rollup, notifications, search indexes.
-- Idempotent (CREATE OR REPLACE / IF NOT EXISTS). Part of migration
-- 20261215120000_admin_dashboard; for databases built with `prisma db push` (CI, tests) apply it
-- after rls/policies.sql and prisma/sql/extra-constraints.sql.
--
-- Time: every timestamp column holds UTC in a `timestamp without time zone`. Never compare them
-- with now() directly (that converts with the session time zone): use public.utc_now(). Calendar
-- days are the company's time zone (business_settings.timezone, default Asia/Colombo).
-- Money: numeric end to end, never float.
-- Every metric is defined once here and documented in docs/DATA_DICTIONARY.md.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Time helpers ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.utc_now() RETURNS timestamp
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'UTC') $$;

/** The company's time zone for calendar days. */
CREATE OR REPLACE FUNCTION public.company_tz(p_company text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT timezone FROM business_settings WHERE company_id = p_company), 'Asia/Colombo')
$$;

/** Local calendar day of a stored UTC timestamp. */
CREATE OR REPLACE FUNCTION public.local_day(p_ts timestamp, p_tz text) RETURNS date
LANGUAGE sql STABLE AS $$ SELECT ((p_ts AT TIME ZONE 'UTC') AT TIME ZONE p_tz)::date $$;

/** The UTC instant at which a local calendar day starts. */
CREATE OR REPLACE FUNCTION public.day_start_utc(p_day date, p_tz text) RETURNS timestamp
LANGUAGE sql STABLE AS $$ SELECT ((p_day::timestamp AT TIME ZONE p_tz) AT TIME ZONE 'UTC') $$;

-- 2. Metric definitions -------------------------------------------------------
-- SECURITY INVOKER: they run with the caller's rights, so RLS limits them to the caller's branches
-- on top of the explicit branch list. Statuses are compared as text so the enum values added by
-- the BE-14 migration can be referenced in the same transaction.

/** Open job at instant p_at: created, and not yet completed (DELIVERED/PAID) or cancelled. */
CREATE OR REPLACE FUNCTION public.metric_open_jobs(p_branches text[], p_at timestamp) RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM "Repair" r
   WHERE r."shopId" = ANY (p_branches) AND r."createdAt" <= p_at
     AND (r.completed_at IS NULL OR r.completed_at > p_at)
     AND (r.cancelled_at IS NULL OR r.cancelled_at > p_at)
$$;

/** Overdue at p_at: open at p_at and the due date (estimatedCompletionDate) before p_at. */
CREATE OR REPLACE FUNCTION public.metric_overdue_jobs(p_branches text[], p_at timestamp) RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM "Repair" r
   WHERE r."shopId" = ANY (p_branches) AND r."createdAt" <= p_at
     AND r."estimatedCompletionDate" < p_at
     AND (r.completed_at IS NULL OR r.completed_at > p_at)
     AND (r.cancelled_at IS NULL OR r.cancelled_at > p_at)
$$;

/** Jobs completed (became DELIVERED/PAID) in [p_from, p_to). */
CREATE OR REPLACE FUNCTION public.metric_completed_jobs(p_branches text[], p_from timestamp, p_to timestamp) RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM "Repair" r
   WHERE r."shopId" = ANY (p_branches) AND r.completed_at >= p_from AND r.completed_at < p_to
$$;

/**
 * Revenue = sum of COMPLETED payments received in [p_from, p_to), by payment date.
 * Department: repair = payments for a job, inventory = payments without a job, all = both.
 * Shared with the Reports module (GET /reports/revenue).
 */
CREATE OR REPLACE FUNCTION public.metric_revenue(p_branches text[], p_from timestamp, p_to timestamp, p_department text DEFAULT 'all')
RETURNS numeric
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT coalesce(sum(p.amount), 0)::numeric(14, 2) FROM "Payment" p
   WHERE p."shopId" = ANY (p_branches) AND p.status::text = 'COMPLETED'
     AND p."paymentDate" >= p_from AND p."paymentDate" < p_to
     AND (p_department = 'all' OR (p_department = 'repair') = (p."repairId" IS NOT NULL))
$$;

/** Average hours from creation to completion, for jobs completed in [p_from, p_to). NULL when none. */
CREATE OR REPLACE FUNCTION public.metric_avg_turnaround_hours(p_branches text[], p_from timestamp, p_to timestamp) RETURNS numeric
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT round((avg(extract(epoch FROM r.completed_at - r."createdAt")) / 3600)::numeric, 1) FROM "Repair" r
   WHERE r."shopId" = ANY (p_branches) AND r.completed_at >= p_from AND r.completed_at < p_to
$$;

/** Jobs currently in the shop, by stage. The four segments always add up to the total. */
CREATE OR REPLACE FUNCTION public.metric_repair_snapshot(p_branches text[])
RETURNS TABLE (segment text, jobs integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT s.segment, coalesce(c.n, 0)::int
    FROM (VALUES (1, 'received', 'NOT_STARTED'), (2, 'in_repair', 'IN_PROGRESS'),
                 (3, 'awaiting_parts', 'AWAITING_PARTS'), (4, 'ready_for_pickup', 'READY_TO_TAKE')) AS s(ord, segment, status)
    LEFT JOIN (SELECT r.status::text AS status, count(*) AS n FROM "Repair" r
                WHERE r."shopId" = ANY (p_branches) GROUP BY 1) c ON c.status = s.status
   ORDER BY s.ord
$$;

/**
 * Active stock items by level (exclusive): out = qty <= 0; low = 0 < qty <= reorder level
 * (minimumStockLevel); in stock = qty > reorder level. Value = qty x unit cost, as numeric.
 */
CREATE OR REPLACE FUNCTION public.metric_inventory_snapshot(p_branches text[])
RETURNS TABLE (total_items integer, in_stock integer, low_stock integer, out_of_stock integer, stock_value numeric)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int,
         count(*) FILTER (WHERE i."quantityInStock" > i."minimumStockLevel" AND i."quantityInStock" > 0)::int,
         count(*) FILTER (WHERE i."quantityInStock" > 0 AND i."quantityInStock" <= i."minimumStockLevel")::int,
         count(*) FILTER (WHERE i."quantityInStock" <= 0)::int,
         coalesce(round(sum(greatest(i."quantityInStock", 0) * i."unitCost"::numeric), 2), 0)::numeric(14, 2)
    FROM "PartsInventory" i
   WHERE i."shopId" = ANY (p_branches) AND i."isActive"
$$;

/**
 * Per technician, jobs completed in [p_from, p_to): completed, reworked (a later job was linked to
 * it as rework), rework rate % (1 decimal), average turnaround hours.
 */
CREATE OR REPLACE FUNCTION public.metric_team_performance(p_branches text[], p_from timestamp, p_to timestamp)
RETURNS TABLE (technician_id text, completed integer, reworked integer, rework_rate_pct numeric, avg_turnaround_hours numeric)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT r."technicianId",
         count(*)::int,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "Repair" w WHERE w.rework_of_job_id = r.id))::int,
         round(100.0 * count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "Repair" w WHERE w.rework_of_job_id = r.id)) / count(*), 1),
         round((avg(extract(epoch FROM r.completed_at - r."createdAt")) / 3600)::numeric, 1)
    FROM "Repair" r
   WHERE r."shopId" = ANY (p_branches) AND r."technicianId" IS NOT NULL
     AND r.completed_at >= p_from AND r.completed_at < p_to
   GROUP BY r."technicianId"
$$;

-- 3. Job lifecycle: completed_at, cancelled_at, rework link -------------------

CREATE OR REPLACE FUNCTION public.trg_repair_lifecycle() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_window integer;
BEGIN
  IF NEW.status::text IN ('DELIVERED', 'PAID') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.completed_at := coalesce(NEW.completed_at, public.utc_now());
    ELSIF OLD.status::text NOT IN ('DELIVERED', 'PAID') THEN
      NEW.completed_at := public.utc_now();
    ELSE
      NEW.completed_at := coalesce(NEW.completed_at, OLD.completed_at, public.utc_now()); -- DELIVERED -> PAID keeps the date
    END IF;
  ELSE
    NEW.completed_at := NULL; -- reopened
  END IF;

  IF NEW.status::text = 'CANCELLED' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.cancelled_at := coalesce(NEW.cancelled_at, public.utc_now());
    ELSIF OLD.status::text <> 'CANCELLED' THEN
      NEW.cancelled_at := public.utc_now();
    END IF;
  ELSE
    NEW.cancelled_at := NULL;
  END IF;

  -- Rework: a new job for the same device within the company's rework window of its last completion.
  IF TG_OP = 'INSERT' AND NEW.rework_of_job_id IS NULL THEN
    v_window := coalesce((SELECT rework_window_days FROM business_settings WHERE company_id = NEW."tenantId"), 30);
    SELECT r.id INTO NEW.rework_of_job_id
      FROM "Repair" r
     WHERE r."deviceId" = NEW."deviceId" AND r.id <> NEW.id AND r.completed_at IS NOT NULL
       AND r.completed_at <= coalesce(NEW."createdAt", public.utc_now())
       AND r.completed_at >= coalesce(NEW."createdAt", public.utc_now()) - make_interval(days => v_window)
     ORDER BY r.completed_at DESC
     LIMIT 1;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS repair_lifecycle ON "Repair";
CREATE TRIGGER repair_lifecycle BEFORE INSERT OR UPDATE OF status ON "Repair"
  FOR EACH ROW EXECUTE FUNCTION public.trg_repair_lifecycle();

-- 4. Daily rollup -------------------------------------------------------------
-- daily_branch_metrics: one row per branch x department (repair | inventory) x local day.
-- Kept current by triggers on Repair and Payment, refreshed nightly (00:30 company time) for the
-- previous days. SECURITY DEFINER: it aggregates the whole branch whoever caused the change; the
-- metric functions it calls are the same ones the dashboard uses.

CREATE OR REPLACE FUNCTION public.refresh_daily_branch_metrics(p_branch text, p_day date) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_company text;
  v_tz text;
  v_from timestamp;
  v_to timestamp;
  v_end timestamp;
  v_b text[] := ARRAY[p_branch];
BEGIN
  SELECT "tenantId" INTO v_company FROM "Shop" WHERE id = p_branch;
  IF v_company IS NULL OR p_day IS NULL THEN
    RETURN;
  END IF;
  v_tz := public.company_tz(v_company);
  v_from := public.day_start_utc(p_day, v_tz);
  v_to := public.day_start_utc(p_day + 1, v_tz);
  v_end := least(v_to, public.utc_now());

  INSERT INTO daily_branch_metrics AS m
    (id, company_id, branch_id, department, day, jobs_created, jobs_completed, revenue, rework_count, overdue, refreshed_at)
  SELECT 'dbm_' || md5(p_branch || ':' || d.dept || ':' || p_day::text), v_company, p_branch, d.dept, p_day,
         CASE WHEN d.dept = 'repair' THEN
           (SELECT count(*)::int FROM "Repair" r WHERE r."shopId" = p_branch AND r."createdAt" >= v_from AND r."createdAt" < v_to)
         ELSE 0 END,
         CASE WHEN d.dept = 'repair' THEN public.metric_completed_jobs(v_b, v_from, v_to) ELSE 0 END,
         public.metric_revenue(v_b, v_from, v_to, d.dept),
         CASE WHEN d.dept = 'repair' THEN
           (SELECT count(*)::int FROM "Repair" r WHERE r."shopId" = p_branch AND r."createdAt" >= v_from AND r."createdAt" < v_to
               AND r.rework_of_job_id IS NOT NULL)
         ELSE 0 END,
         CASE WHEN d.dept = 'repair' THEN public.metric_overdue_jobs(v_b, v_end) ELSE 0 END,
         public.utc_now()
    FROM (VALUES ('repair'), ('inventory')) AS d(dept)
  ON CONFLICT (branch_id, department, day) DO UPDATE
     SET jobs_created = EXCLUDED.jobs_created, jobs_completed = EXCLUDED.jobs_completed, revenue = EXCLUDED.revenue,
         rework_count = EXCLUDED.rework_count, overdue = EXCLUDED.overdue, refreshed_at = EXCLUDED.refreshed_at;
END $$;

/** Refreshes every branch for one local day (company time zone); returns the number of branches. */
CREATE OR REPLACE FUNCTION public.refresh_daily_branch_metrics_all(p_days_back integer DEFAULT 1) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s record;
  n integer := 0;
  d integer;
BEGIN
  FOR s IN SELECT id, "tenantId" FROM "Shop" LOOP
    FOR d IN 0..p_days_back LOOP
      PERFORM public.refresh_daily_branch_metrics(s.id, public.local_day(public.utc_now(), public.company_tz(s."tenantId")) - d);
    END LOOP;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

/** Rebuilds every branch-day that has any job or payment activity; returns rows refreshed. */
CREATE OR REPLACE FUNCTION public.rebuild_daily_branch_metrics() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  x record;
  n integer := 0;
BEGIN
  FOR x IN
    SELECT DISTINCT a.branch, public.local_day(a.ts, public.company_tz(s."tenantId")) AS day
      FROM (SELECT "shopId" AS branch, "createdAt" AS ts FROM "Repair"
            UNION ALL SELECT "shopId", completed_at FROM "Repair" WHERE completed_at IS NOT NULL
            UNION ALL SELECT "shopId", "paymentDate" FROM "Payment") a
      JOIN "Shop" s ON s.id = a.branch
  LOOP
    PERFORM public.refresh_daily_branch_metrics(x.branch, x.day);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

/** Refreshes the rollup row of the day that contains p_ts (no-op for NULL). */
CREATE OR REPLACE FUNCTION public.rollup_touch(p_branch text, p_ts timestamp) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_company text;
BEGIN
  IF p_branch IS NULL OR p_ts IS NULL THEN
    RETURN;
  END IF;
  SELECT "tenantId" INTO v_company FROM "Shop" WHERE id = p_branch;
  IF v_company IS NOT NULL THEN
    PERFORM public.refresh_daily_branch_metrics(p_branch, public.local_day(p_ts, public.company_tz(v_company)));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.trg_repair_rollup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM public.rollup_touch(OLD."shopId", OLD."createdAt");
    PERFORM public.rollup_touch(OLD."shopId", OLD.completed_at);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF TG_OP = 'INSERT' OR NEW."shopId" IS DISTINCT FROM OLD."shopId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      PERFORM public.rollup_touch(NEW."shopId", NEW."createdAt");
    END IF;
    IF TG_OP = 'INSERT' OR NEW.completed_at IS DISTINCT FROM OLD.completed_at OR NEW."shopId" IS DISTINCT FROM OLD."shopId" THEN
      PERFORM public.rollup_touch(NEW."shopId", NEW.completed_at);
    END IF;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS repair_rollup ON "Repair";
CREATE TRIGGER repair_rollup AFTER INSERT OR DELETE OR UPDATE OF status, "shopId", "createdAt", completed_at, rework_of_job_id ON "Repair"
  FOR EACH ROW EXECUTE FUNCTION public.trg_repair_rollup();

CREATE OR REPLACE FUNCTION public.trg_payment_rollup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM public.rollup_touch(OLD."shopId", OLD."paymentDate");
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (NEW."shopId", NEW."paymentDate") IS DISTINCT FROM (OLD."shopId", OLD."paymentDate")) THEN
    PERFORM public.rollup_touch(NEW."shopId", NEW."paymentDate");
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS payment_rollup ON "Payment";
CREATE TRIGGER payment_rollup AFTER INSERT OR DELETE OR UPDATE OF amount, status, "shopId", "paymentDate", "repairId" ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION public.trg_payment_rollup();

-- 5. Notifications --------------------------------------------------------------
-- Rows are written only by these SECURITY DEFINER functions (app_user has no INSERT policy).
-- dedupe_key + unique (user_id, dedupe_key) makes every event notify a user at most once.

/** Active, approved users of the branch's company who hold one of p_roles in that branch, plus the owners. */
CREATE OR REPLACE FUNCTION public.branch_recipients(p_branch text, p_roles text[]) RETURNS TABLE (user_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id FROM "User" u JOIN "Shop" s ON s.id = p_branch AND u."tenantId" = s."tenantId"
   WHERE u."isActive" AND u.status::text = 'APPROVED'
     AND (u."isSuperAdmin"
          OR (u."shopId" = p_branch AND u.role::text = ANY (p_roles))
          OR EXISTS (SELECT 1 FROM user_branch_roles b
                      WHERE b.user_id = u.id AND b.shop_id = p_branch AND b.role::text = ANY (p_roles)))
$$;

CREATE OR REPLACE FUNCTION public.notify_branch(
  p_branch text, p_roles text[], p_also_user text, p_type text, p_title text, p_body text,
  p_entity_type text, p_entity_id text, p_dedupe_key text
) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  INSERT INTO notifications (id, user_id, tenant_id, branch_id, type, title, body, entity_type, entity_id, dedupe_key, created_at)
  SELECT gen_random_uuid()::text, x.user_id, s."tenantId", p_branch, p_type, p_title, p_body, p_entity_type, p_entity_id,
         p_dedupe_key, public.utc_now()
    FROM "Shop" s
    CROSS JOIN (
      SELECT r.user_id FROM public.branch_recipients(p_branch, p_roles) r
      UNION
      SELECT u.id FROM "User" u JOIN "Shop" s2 ON s2.id = p_branch
       WHERE u.id = p_also_user AND u."tenantId" = s2."tenantId" AND u."isActive" AND u.status::text = 'APPROVED'
    ) x
   WHERE s.id = p_branch
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

/** Low / out of stock: when an active item moves into a worse level. Once per item, level and local day. */
CREATE OR REPLACE FUNCTION public.trg_stock_notify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_new text;
  v_old text;
  v_day date;
BEGIN
  IF NOT NEW."isActive" THEN
    RETURN NULL;
  END IF;
  v_new := CASE WHEN NEW."quantityInStock" <= 0 THEN 'out'
                WHEN NEW."quantityInStock" <= NEW."minimumStockLevel" THEN 'low' ELSE 'ok' END;
  v_old := CASE WHEN TG_OP = 'INSERT' THEN 'ok'
                WHEN OLD."quantityInStock" <= 0 THEN 'out'
                WHEN OLD."quantityInStock" <= OLD."minimumStockLevel" THEN 'low' ELSE 'ok' END;
  IF v_new = 'ok' OR v_new = v_old OR (v_old = 'out' AND v_new = 'low') THEN
    RETURN NULL;
  END IF;
  v_day := public.local_day(public.utc_now(), public.company_tz(NEW."tenantId"));
  PERFORM public.notify_branch(
    NEW."shopId", ARRAY['ADMIN', 'MANAGER'], NULL,
    CASE v_new WHEN 'out' THEN 'OUT_OF_STOCK' ELSE 'LOW_STOCK' END,
    CASE v_new WHEN 'out' THEN 'Out of stock: ' ELSE 'Low stock: ' END || NEW."partName",
    NEW."quantityInStock" || ' left (reorder level ' || NEW."minimumStockLevel" || ')',
    'stock_item', NEW.id, 'stock:' || NEW.id || ':' || v_new || ':' || v_day);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS stock_notify ON "PartsInventory";
CREATE TRIGGER stock_notify AFTER INSERT OR UPDATE OF "quantityInStock", "minimumStockLevel", "isActive" ON "PartsInventory"
  FOR EACH ROW EXECUTE FUNCTION public.trg_stock_notify();

/** New registration request: the admins of the requested branch (and the owners). */
CREATE OR REPLACE FUNCTION public.trg_registration_notify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status::text = 'PENDING' THEN
    PERFORM public.notify_branch(
      NEW.shop_id, ARRAY['ADMIN'], NULL, 'REGISTRATION_REQUEST', 'New registration request',
      coalesce((SELECT "fullName" FROM "User" WHERE id = NEW.user_id), 'Someone') || ' asked to join as '
        || lower(replace(NEW.role::text, '_', ' ')),
      'registration_request', NEW.id, 'registration:' || NEW.id);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS registration_notify ON staff_registration_requests;
CREATE TRIGGER registration_notify AFTER INSERT ON staff_registration_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_registration_notify();

/**
 * Overdue jobs: run every 15 minutes (jobs/dashboard.job.ts). Notifies the branch admins and
 * managers and the assigned technician once per job and due date. Returns notifications created.
 */
CREATE OR REPLACE FUNCTION public.notify_overdue_jobs() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  j record;
  n integer := 0;
BEGIN
  FOR j IN
    SELECT r.id, r."shopId", r."technicianId", r.reference, r."estimatedCompletionDate" AS due
      FROM "Repair" r
     WHERE r."estimatedCompletionDate" < public.utc_now()
       AND r.completed_at IS NULL AND r.cancelled_at IS NULL
       AND r.status::text NOT IN ('DELIVERED', 'PAID', 'CANCELLED')
  LOOP
    n := n + public.notify_branch(
      j."shopId", ARRAY['ADMIN', 'MANAGER'], j."technicianId", 'OVERDUE_JOB', 'Overdue job ' || j.reference,
      'Was due ' || to_char(j.due, 'YYYY-MM-DD HH24:MI') || ' UTC',
      'job', j.id, 'overdue:' || j.id || ':' || extract(epoch FROM j.due)::bigint);
  END LOOP;
  RETURN n;
END $$;

-- 6. Search indexes (trigram, for ILIKE '%q%') -------------------------------------

CREATE INDEX IF NOT EXISTS "Repair_reference_trgm_idx" ON "Repair" USING gin (reference gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "PartsInventory_partName_trgm_idx" ON "PartsInventory" USING gin ("partName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "PartsInventory_partNumber_trgm_idx" ON "PartsInventory" USING gin ("partNumber" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "User_fullName_trgm_idx" ON "User" USING gin ("fullName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Repair_shopId_createdAt_idx" ON "Repair" ("shopId", "createdAt");

-- 7. Grants ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION
      public.utc_now(), public.company_tz(text), public.local_day(timestamp, text), public.day_start_utc(date, text),
      public.metric_open_jobs(text[], timestamp), public.metric_overdue_jobs(text[], timestamp),
      public.metric_completed_jobs(text[], timestamp, timestamp), public.metric_revenue(text[], timestamp, timestamp, text),
      public.metric_avg_turnaround_hours(text[], timestamp, timestamp), public.metric_repair_snapshot(text[]),
      public.metric_inventory_snapshot(text[]), public.metric_team_performance(text[], timestamp, timestamp)
    TO app_user;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.refresh_daily_branch_metrics(text, date), public.refresh_daily_branch_metrics_all(integer),
  public.rebuild_daily_branch_metrics(),
  public.rollup_touch(text, timestamp), public.notify_branch(text, text[], text, text, text, text, text, text, text),
  public.notify_overdue_jobs(), public.branch_recipients(text, text[]) FROM PUBLIC;
