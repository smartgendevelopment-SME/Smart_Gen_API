import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import type { AdminActor } from "@/services/admin/adminAccess.service";
import { AdminError } from "@/utils/adminErrors";
import { MemoryCache } from "@/utils/memoryCache";

/**
 * BE-14 admin dashboard. Every number comes from the SQL metric functions in
 * prisma/sql/dashboard.sql (documented in docs/DATA_DICTIONARY.md). They are SECURITY INVOKER and
 * run inside the request's RLS context, so the database itself limits them to the caller's branches.
 * Money is numeric in SQL and a 2-decimal string in JSON (never a float).
 */

export type Department = "repair" | "inventory" | "all";
export type DashboardQuery = { branch_id: string; department: Department };

export type DashboardScope = {
  companyId: string;
  /** "all" or the one branch asked for */
  branch: string;
  branchIds: string[];
  department: Department;
};

const Decimal = Prisma.Decimal;
type Dec = Prisma.Decimal;

/** 30 s per user + endpoint + parameters (RLS-dependent results never cross users). 0 disables (load tests). */
const cache = new MemoryCache<unknown>(Number(process.env.DASHBOARD_CACHE_TTL_MS ?? 30_000));
export const clearDashboardCache = () => cache.clear();

function cached<T>(actor: AdminActor, name: string, params: unknown, compute: () => Promise<T>): Promise<T> {
  return cache.getOrSet(`${actor.id}:${name}:${JSON.stringify(params)}`, compute) as Promise<T>;
}

// ── Scope ─────────────────────────────────────────────────────────────────

/**
 * branch_id=all -> every branch the admin may see (owner: the whole company; branch admin: their
 * branches). A single branch must belong to the company (404) and to the admin (403).
 */
export async function resolveScope(actor: AdminActor, q: DashboardQuery): Promise<DashboardScope> {
  // The company's branches come with the actor (loaded in the same query as the admin check).
  const branches = actor.companyBranchIds;
  const mine = branches.filter((id) => actor.adminOf === "all" || actor.adminOf.includes(id));

  if (q.branch_id === "all") return { companyId: actor.tenantId, branch: "all", branchIds: mine, department: q.department };
  if (!branches.includes(q.branch_id)) throw new AdminError("BRANCH_NOT_FOUND");
  if (!mine.includes(q.branch_id)) throw new AdminError("NOT_BRANCH_ADMIN");
  return { companyId: actor.tenantId, branch: q.branch_id, branchIds: [q.branch_id], department: q.department };
}

const jobsApply = (d: Department) => d !== "inventory";
const stockApplies = (d: Department) => d !== "repair";

// ── Helpers ───────────────────────────────────────────────────────────────

const money = (v: Dec | null | undefined) => (v == null ? null : new Decimal(v).toFixed(2));

/** delta_pct: 1 decimal; null when the previous value is 0 (no divide by zero). */
function pct(value: Dec, previous: Dec): number | null {
  if (previous.isZero()) return null;
  return value.minus(previous).div(previous).times(100).toDecimalPlaces(1).toNumber();
}

type Kpi = { value: number | string | null; previous: number | string | null; delta: number | string | null; delta_pct: number | null; compare: string };

function countKpi(value: number, previous: number, compare = "same_time_last_week"): Kpi {
  return { value, previous, delta: value - previous, delta_pct: pct(new Decimal(value), new Decimal(previous)), compare };
}

function moneyKpi(value: Dec, previous: Dec, compare = "same_time_last_week"): Kpi {
  return { value: money(value), previous: money(previous), delta: money(new Decimal(value).minus(previous)), delta_pct: pct(new Decimal(value), new Decimal(previous)), compare };
}

function hoursKpi(value: Dec | null, previous: Dec | null): Kpi {
  const v = value == null ? null : new Decimal(value).toNumber();
  const p = previous == null ? null : new Decimal(previous).toNumber();
  return {
    value: v,
    previous: p,
    delta: v == null || p == null ? null : new Decimal(v).minus(p).toDecimalPlaces(1).toNumber(),
    delta_pct: v == null || p == null ? null : pct(new Decimal(v), new Decimal(p)),
    compare: "previous_30_days",
  };
}

async function currencyOf(companyId: string): Promise<string> {
  const s = await prisma.businessSettings.findUnique({ where: { companyId }, select: { currency: true } });
  return s?.currency?.trim() || "LKR";
}

/** "Now", the start of today and the company's local date, all computed in SQL (company time zone). */
const CLOCK = (companyId: string) => Prisma.sql`
  SELECT public.utc_now() AS now_utc,
         public.company_tz(${companyId}) AS tz,
         public.local_day(public.utc_now(), public.company_tz(${companyId})) AS today`;

// ── GET /admin/dashboard/summary ──────────────────────────────────────────

export async function getSummary(actor: AdminActor, scope: DashboardScope) {
  return cached(actor, "summary", scope, async () => {
    const b = scope.branchIds;
    const d = scope.department;
    const [row] = await prisma.$queryRaw<any[]>`
      WITH c AS (${CLOCK(scope.companyId)}),
           t AS (SELECT now_utc, tz, today,
                        public.day_start_utc(today, tz) AS today_start,
                        public.day_start_utc(today - 7, tz) AS lw_start,
                        now_utc - interval '7 days' AS lw_now
                   FROM c)
      SELECT t.today::text AS today, t.tz,
             public.metric_open_jobs(${b}::text[], now_utc) AS open_now,
             public.metric_open_jobs(${b}::text[], lw_now) AS open_prev,
             public.metric_completed_jobs(${b}::text[], today_start, now_utc) AS done_now,
             public.metric_completed_jobs(${b}::text[], lw_start, lw_now) AS done_prev,
             public.metric_revenue(${b}::text[], today_start, now_utc, ${d}) AS rev_now,
             public.metric_revenue(${b}::text[], lw_start, lw_now, ${d}) AS rev_prev,
             public.metric_overdue_jobs(${b}::text[], now_utc) AS overdue_now,
             public.metric_overdue_jobs(${b}::text[], lw_now) AS overdue_prev,
             public.metric_avg_turnaround_hours(${b}::text[], now_utc - interval '30 days', now_utc) AS tat_now,
             public.metric_avg_turnaround_hours(${b}::text[], now_utc - interval '60 days', now_utc - interval '30 days') AS tat_prev,
             (SELECT count(*)::int FROM staff_registration_requests r
               WHERE r.shop_id = ANY (${b}::text[]) AND r.status::text = 'PENDING') AS pending_registrations
        FROM t`;

    const [snapshot, inventory, overdueItems, currency] = await Promise.all([
      jobsApply(d) ? prisma.$queryRaw<Array<{ segment: string; jobs: number }>>`SELECT * FROM public.metric_repair_snapshot(${b}::text[])` : null,
      stockApplies(d) ? prisma.$queryRaw<any[]>`SELECT * FROM public.metric_inventory_snapshot(${b}::text[])` : null,
      jobsApply(d)
        ? prisma.$queryRaw<any[]>`
            SELECT r.id, r.reference AS code, r."shopId" AS branch_id, r.status::text AS status,
                   r."estimatedCompletionDate" AS due_at
              FROM "Repair" r
             WHERE r."shopId" = ANY (${b}::text[]) AND r."estimatedCompletionDate" < public.utc_now()
               AND r.completed_at IS NULL AND r.cancelled_at IS NULL
             ORDER BY r."estimatedCompletionDate" ASC
             LIMIT 5`
        : [],
      currencyOf(scope.companyId),
    ]);

    const segments = (snapshot ?? []).map((s) => ({ key: s.segment, count: s.jobs }));
    const total = segments.reduce((n, s) => n + s.count, 0);
    const inv = inventory?.[0];

    return {
      scope: { branch_id: scope.branch, department: scope.department, today: row.today, timezone: row.tz, currency },
      kpis: {
        open_jobs: jobsApply(d) ? countKpi(row.open_now, row.open_prev) : null,
        completed_today: jobsApply(d) ? countKpi(row.done_now, row.done_prev) : null,
        revenue_today: moneyKpi(row.rev_now, row.rev_prev),
        overdue_jobs: jobsApply(d) ? countKpi(row.overdue_now, row.overdue_prev) : null,
        avg_turnaround_hours: jobsApply(d) ? hoursKpi(row.tat_now, row.tat_prev) : null,
      },
      attention: [
        { key: "registration_requests", count: row.pending_registrations, available: true },
        { key: "credit_note_approvals", count: 0, available: false },
        { key: "stock_adjustments", count: 0, available: false },
        {
          key: "overdue_jobs",
          count: jobsApply(d) ? row.overdue_now : 0,
          available: jobsApply(d),
          items: overdueItems.map((j) => ({ id: j.id, code: j.code, branch_id: j.branch_id, status: j.status.toLowerCase(), due_at: j.due_at.toISOString() })),
        },
      ],
      repair_snapshot: snapshot
        ? { total, segments: segments.map((s) => ({ ...s, pct: total ? new Decimal(s.count).times(100).div(total).toDecimalPlaces(1).toNumber() : 0 })) }
        : null,
      inventory_snapshot: inv
        ? {
            total_items: inv.total_items,
            segments: [
              { key: "in_stock", count: inv.in_stock },
              { key: "low_stock", count: inv.low_stock },
              { key: "out_of_stock", count: inv.out_of_stock },
            ],
            stock_value: money(inv.stock_value),
          }
        : null,
    };
  });
}

// ── GET /admin/dashboard/revenue-jobs ─────────────────────────────────────

const RANGE_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
export type SeriesRange = keyof typeof RANGE_DAYS;

/** One point per local day (oldest first), days with no activity included as zeros. Read from the daily rollup. */
export async function getRevenueJobs(actor: AdminActor, scope: DashboardScope, range: SeriesRange) {
  return cached(actor, "revenue-jobs", { scope, range }, async () => {
    const days = RANGE_DAYS[range];
    const b = scope.branchIds;
    const deps = scope.department === "all" ? ["repair", "inventory"] : [scope.department];
    const rows = await prisma.$queryRaw<any[]>`
      WITH c AS (${CLOCK(scope.companyId)})
      SELECT g.day::date::text AS date,
             coalesce(sum(m.revenue), 0)::numeric(14, 2) AS revenue,
             coalesce(sum(m.jobs_created), 0)::int AS jobs_created,
             coalesce(sum(m.jobs_completed), 0)::int AS jobs_completed
        FROM c
        CROSS JOIN LATERAL generate_series((c.today - ${days - 1}::int)::timestamp, c.today::timestamp, interval '1 day') AS g(day)
        LEFT JOIN daily_branch_metrics m
               ON m.day = g.day::date AND m.branch_id = ANY (${b}::text[]) AND m.department = ANY (${deps}::text[])
       GROUP BY g.day
       ORDER BY g.day`;

    const points = rows.map((r) => ({ date: r.date, revenue: money(r.revenue), jobs_created: r.jobs_created, jobs_completed: r.jobs_completed }));
    const totalRevenue = rows.reduce((sum: Dec, r) => sum.plus(r.revenue), new Decimal(0));
    return {
      scope: { branch_id: scope.branch, department: scope.department, currency: await currencyOf(scope.companyId) },
      range,
      points,
      totals: {
        revenue: money(totalRevenue),
        jobs_created: points.reduce((n, p) => n + p.jobs_created, 0),
        jobs_completed: points.reduce((n, p) => n + p.jobs_completed, 0),
      },
    };
  });
}

// ── GET /admin/dashboard/branches ─────────────────────────────────────────

export async function getBranchComparison(actor: AdminActor, scope: DashboardScope) {
  return cached(actor, "branches", scope, async () => {
    const d = scope.department;
    const rows = await prisma.$queryRaw<any[]>`
      WITH c AS (${CLOCK(scope.companyId)}),
           t AS (SELECT now_utc, public.day_start_utc(today, tz) AS today_start, public.day_start_utc(today - 29, tz) AS month_start FROM c)
      SELECT s.id, s.name, s.code, s."isActive" AS active,
             public.metric_open_jobs(ARRAY[s.id], t.now_utc) AS open_jobs,
             public.metric_overdue_jobs(ARRAY[s.id], t.now_utc) AS overdue_jobs,
             public.metric_completed_jobs(ARRAY[s.id], t.today_start, t.now_utc) AS completed_today,
             public.metric_revenue(ARRAY[s.id], t.today_start, t.now_utc, ${d}) AS revenue_today,
             public.metric_revenue(ARRAY[s.id], t.month_start, t.now_utc, ${d}) AS revenue_30d,
             inv.low_stock, inv.out_of_stock
        FROM "Shop" s
        CROSS JOIN t
        CROSS JOIN LATERAL public.metric_inventory_snapshot(ARRAY[s.id]) inv
       WHERE s.id = ANY (${scope.branchIds}::text[])
       ORDER BY s."createdAt"`;
    return {
      scope: { branch_id: scope.branch, department: d, currency: await currencyOf(scope.companyId) },
      items: rows.map((r) => ({
        branch: { id: r.id, name: r.name, code: r.code, status: r.active ? "active" : "inactive" },
        open_jobs: jobsApply(d) ? r.open_jobs : null,
        overdue_jobs: jobsApply(d) ? r.overdue_jobs : null,
        completed_today: jobsApply(d) ? r.completed_today : null,
        revenue_today: money(r.revenue_today),
        revenue_30d: money(r.revenue_30d),
        low_stock: stockApplies(d) ? r.low_stock : null,
        out_of_stock: stockApplies(d) ? r.out_of_stock : null,
      })),
    };
  });
}

// ── GET /admin/dashboard/team-performance ─────────────────────────────────

export type TeamRange = "week" | "month";

/** Technicians ranked by jobs completed in the last 7 (week) or 30 (month) local days, today included. */
export async function getTeamPerformance(actor: AdminActor, scope: DashboardScope, range: TeamRange, limit: number) {
  return cached(actor, "team", { scope, range, limit }, async () => {
    if (!jobsApply(scope.department)) return { scope: { branch_id: scope.branch, department: scope.department }, range, items: [] };
    const back = range === "week" ? 6 : 29;
    const rows = await prisma.$queryRaw<any[]>`
      WITH c AS (${CLOCK(scope.companyId)})
      SELECT p.*, u."fullName" AS full_name
        FROM c
        CROSS JOIN LATERAL public.metric_team_performance(${scope.branchIds}::text[], public.day_start_utc(c.today - ${back}::int, c.tz), c.now_utc) p
        LEFT JOIN "User" u ON u.id = p.technician_id
       ORDER BY p.completed DESC, p.rework_rate_pct ASC, u."fullName" ASC
       LIMIT ${limit}`;
    return {
      scope: { branch_id: scope.branch, department: scope.department },
      range,
      items: rows.map((r) => ({
        technician: { id: r.technician_id, full_name: r.full_name },
        completed: r.completed,
        reworked: r.reworked,
        rework_rate_pct: new Decimal(r.rework_rate_pct).toNumber(),
        avg_turnaround_hours: r.avg_turnaround_hours == null ? null : new Decimal(r.avg_turnaround_hours).toNumber(),
      })),
    };
  });
}

// ── GET /admin/dashboard/activity ─────────────────────────────────────────

/**
 * Latest events in scope, mapped to i18n title keys. Only codes, names, roles, statuses and
 * amounts: never customer phone numbers, emails, note text or anything secret.
 */
export async function getActivity(actor: AdminActor, scope: DashboardScope, limit: number) {
  return cached(actor, "activity", { scope, limit }, async () => {
    const b = scope.branchIds;
    const jobs = jobsApply(scope.department);
    const pay = scope.department === "all" ? null : scope.department === "repair";
    const rows = await prisma.$queryRaw<any[]>`
      (SELECT 'job:' || e.id AS id, e."createdAt" AS at, r."shopId" AS branch_id, e."userId" AS actor_id,
              CASE e.type WHEN 'CREATED' THEN 'activity.job.created'
                          WHEN 'STATUS_CHANGE' THEN 'activity.job.status_changed'
                          WHEN 'NOTE_ADDED' THEN 'activity.job.note_added'
                          ELSE 'activity.job.updated' END AS title_key,
              jsonb_build_object('job_code', r.reference, 'job_id', r.id,
                                 'from', lower(substring(e.description FROM 'from ([A-Z_]+) to')),
                                 'to', lower(substring(e.description FROM 'to ([A-Z_]+)$'))) AS params
         FROM "RepairTimelineEvent" e JOIN "Repair" r ON r.id = e."repairId"
        WHERE ${jobs}::boolean AND r."shopId" = ANY (${b}::text[])
        ORDER BY e."createdAt" DESC LIMIT ${limit})
      UNION ALL
      (SELECT 'payment:' || p.id, p."paymentDate", p."shopId", p."userId", 'activity.payment.received',
              jsonb_build_object('amount', to_char(p.amount, 'FM999999999990.00'), 'method', lower(p."paymentMethod"::text),
                                 'job_code', r.reference, 'job_id', r.id)
         FROM "Payment" p LEFT JOIN "Repair" r ON r.id = p."repairId"
        WHERE p."shopId" = ANY (${b}::text[]) AND p.status::text = 'COMPLETED'
          AND (${pay}::boolean IS NULL OR ${pay}::boolean = (p."repairId" IS NOT NULL))
        ORDER BY p."paymentDate" DESC LIMIT ${limit})
      UNION ALL
      (SELECT 'registration:' || q.id, q.created_at, q.shop_id, q.user_id, 'activity.registration.requested',
              jsonb_build_object('role', lower(q.role::text), 'status', lower(q.status::text))
         FROM staff_registration_requests q
        WHERE q.shop_id = ANY (${b}::text[])
        ORDER BY q.created_at DESC LIMIT ${limit})
      UNION ALL
      (SELECT 'admin:' || a.id, a.created_at, a.branch_id, a.actor_id, 'activity.admin.' || lower(a.action),
              jsonb_build_object('entity_type', a.entity_type, 'entity_id', a.entity_id)
         FROM admin_audit_logs a
        WHERE a.company_id = ${scope.companyId}
          AND (a.branch_id = ANY (${b}::text[]) OR (a.branch_id IS NULL AND ${scope.branch === "all"}::boolean))
        ORDER BY a.created_at DESC LIMIT ${limit})
      ORDER BY at DESC
      LIMIT ${limit}`;

    const actorIds = [...new Set(rows.map((r) => r.actor_id).filter(Boolean))] as string[];
    const names = new Map(
      (await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, fullName: true } })).map((u) => [u.id, u.fullName]),
    );
    return {
      scope: { branch_id: scope.branch, department: scope.department },
      items: rows.map((r) => ({
        id: r.id,
        title_key: r.title_key,
        params: Object.fromEntries(Object.entries(r.params ?? {}).filter(([, v]) => v != null)),
        branch_id: r.branch_id,
        actor: r.actor_id ? { id: r.actor_id, full_name: names.get(r.actor_id) ?? null } : null,
        at: (r.at as Date).toISOString(),
      })),
    };
  });
}
