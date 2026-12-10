/**
 * BE-14 admin dashboard, search and notifications: every ticket scenario end to end through the
 * real Express app (requests run under RLS), with numbers checked against hand-built data.
 *
 * Company D has one branch per scenario so each can be asked for exactly with branch_id:
 *   open  - 48 open jobs and the delta vs last week      zero   - previous value 0 (delta_pct null)
 *   series - payments on chosen local days              team   - technician with 24 completed, 1 rework
 *   snap  - repair snapshot 22/31/9/24 + search + notifications
 * Times are built in SQL from public.utc_now() and the Asia/Colombo calendar, like the metrics.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import { addUser, insert, testDatabaseUrl, purgeAudit } from "../rls/fixtures";

const CO = "rlsd_co";
const B = { open: "rlsd_b_open", zero: "rlsd_b_zero", series: "rlsd_b_series", team: "rlsd_b_team", snap: "rlsd_b_snap" } as const;
type BranchKey = keyof typeof B;
const U = {
  owner: "rlsd_u_owner",
  adminSnap: "rlsd_u_admin_snap",
  managerSnap: "rlsd_u_manager_snap",
  deskSnap: "rlsd_u_desk_snap",
  techSnap: "rlsd_u_tech_snap",
  tech1: "rlsd_u_tech1",
  tech2: "rlsd_u_tech2",
  searcher: "rlsd_u_searcher",
};
const ROLE: Record<string, string> = {
  [U.owner]: "ADMIN", [U.adminSnap]: "ADMIN", [U.managerSnap]: "MANAGER", [U.deskSnap]: "FRONT_DESK",
  [U.techSnap]: "TECHNICIAN", [U.tech1]: "TECHNICIAN", [U.tech2]: "TECHNICIAN", [U.searcher]: "FRONT_DESK",
};
const SHOP: Record<string, string> = {
  [U.owner]: B.snap, [U.adminSnap]: B.snap, [U.managerSnap]: B.snap, [U.deskSnap]: B.snap,
  [U.techSnap]: B.snap, [U.tech1]: B.team, [U.tech2]: B.team, [U.searcher]: B.snap,
};
const PHONE = "0771234567";

/** SQL expressions for instants, relative to the DB clock and the Colombo calendar. */
const NOW = "public.utc_now()";
const TODAY = "public.day_start_utc(public.local_day(public.utc_now(), 'Asia/Colombo'), 'Asia/Colombo')";
const MID_TODAY = `(${TODAY} + (${NOW} - ${TODAY}) / 2)`; // between local midnight and now
const localDayAt = (daysBack: number, time: string) =>
  `(public.day_start_utc(public.local_day(public.utc_now(), 'Asia/Colombo') - ${daysBack}, 'Asia/Colombo') + interval '${time}')`;

const db = new Client({ connectionString: testDatabaseUrl() });
let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;
let signAccessToken: typeof import("@/utils/jwt.util").signAccessToken;
let clearDashboardCache: () => void;
let seq = 0;

async function cleanupCompany() {
  await db.query(`DELETE FROM staff_registration_requests WHERE tenant_id = $1`, [CO]);
  await purgeAudit(db, `DELETE FROM admin_audit_logs WHERE company_id = $1`, [CO]);
  await purgeAudit(db, `DELETE FROM auth_audit_logs WHERE tenant_id = $1`, [CO]);
  await db.query(`DELETE FROM "Tenant" WHERE id = $1`, [CO]);
  await db.query(`DELETE FROM daily_branch_metrics WHERE company_id = $1`, [CO]);
}

async function device(branch: string) {
  const id = `rlsd_dev_${++seq}`;
  await insert(db, "Device", { id, tenantId: CO, shopId: branch, customerId: `rlsd_cust_${branch}`, brand: "Acme", model: `M${seq}`, updatedAt: { sql: NOW } });
  return id;
}

/** Inserts a job; time fields are SQL expressions. Returns its id. */
async function job(branch: string, o: { status?: string; created?: string; completed?: string; cancelled?: string; due?: string; tech?: string; ref?: string; deviceId?: string } = {}) {
  const id = `rlsd_job_${++seq}`;
  const row: Record<string, any> = {
    id, tenantId: CO, shopId: branch, customerId: `rlsd_cust_${branch}`, deviceId: o.deviceId ?? (await device(branch)),
    reference: o.ref ?? `D-${seq}`, status: o.status ?? "NOT_STARTED", technicianId: o.tech ?? null,
    createdAt: { sql: o.created ?? NOW }, updatedAt: { sql: NOW },
  };
  if (o.completed) row.completed_at = { sql: o.completed };
  if (o.cancelled) row.cancelled_at = { sql: o.cancelled };
  if (o.due) row.estimatedCompletionDate = { sql: o.due };
  await insert(db, "Repair", row);
  return id;
}

async function payment(branch: string, amount: string, at: string, o: { repairId?: string | null; status?: string } = {}) {
  await insert(db, "Payment", {
    id: `rlsd_pay_${++seq}`, tenantId: CO, shopId: branch, repairId: o.repairId === undefined ? null : o.repairId,
    paymentMethod: "CASH", paymentType: "FULL", amount, status: o.status ?? "COMPLETED", paymentDate: { sql: at }, updatedAt: { sql: NOW },
  });
}

before(async () => {
  await db.connect();
  await cleanupCompany();
  await insert(db, "Tenant", { id: CO, name: "Dash Co", updatedAt: { sql: NOW } });
  for (const [k, id] of Object.entries(B)) {
    await insert(db, "Shop", { id, shopCode: `RLSD-${k.toUpperCase()}`, tenantId: CO, name: `Branch ${k}`, updatedAt: { sql: NOW } });
    await insert(db, "Customer", { id: `rlsd_cust_${id}`, tenantId: CO, shopId: id, name: "Customer", phone: PHONE, updatedAt: { sql: NOW } });
  }
  for (const id of Object.values(U)) {
    await addUser(db, { id, tenant: CO, shop: SHOP[id], role: ROLE[id], superAdmin: id === U.owner });
  }

  const app = (await import("@/app")).default;
  ({ prisma } = await import("@/db/prisma"));
  ({ signAccessToken } = await import("@/utils/jwt.util"));
  ({ clearDashboardCache } = await import("@/services/dashboard/adminDashboard.service"));
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await cleanupCompany();
  await db.end();
});

beforeEach(() => clearDashboardCache?.());

async function call(userId: string, path: string, method = "GET") {
  const token = signAccessToken({ sub: userId, email: `${userId}@rlsd.test`, role: ROLE[userId] as any, tenantId: CO, shopId: SHOP[userId] });
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => null)) as any, text: "" };
}

const kpis = async (branch: BranchKey, user = U.owner) => (await call(user, `/admin/dashboard/summary?branch_id=${B[branch]}`)).body.kpis;
const sql1 = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows[0];

describe("KPIs", () => {
  before(async () => {
    // 48 open now. A week ago: the 40 old ones, 5 completed 3 days ago and 2 cancelled yesterday were open (47).
    for (let i = 0; i < 40; i++) await job(B.open, { created: `${NOW} - interval '10 days'` });
    for (let i = 0; i < 8; i++) await job(B.open, { status: "IN_PROGRESS", created: `${NOW} - interval '2 days'` });
    for (let i = 0; i < 5; i++) await job(B.open, { status: "DELIVERED", created: `${NOW} - interval '20 days'`, completed: `${NOW} - interval '3 days'` });
    for (let i = 0; i < 2; i++) await job(B.open, { status: "CANCELLED", created: `${NOW} - interval '12 days'`, cancelled: `${NOW} - interval '1 day'` });
  });

  test("Given 48 open jobs in scope, Then kpis.open_jobs.value = 48 with the delta vs last week", async () => {
    const k = await kpis("open");
    assert.deepEqual(k.open_jobs, { value: 48, previous: 47, delta: 1, delta_pct: 2.1, compare: "same_time_last_week" });
  });

  test("Given the previous value is 0, Then delta_pct is null (no divide by zero)", async () => {
    for (let i = 0; i < 3; i++) await job(B.zero, { status: "DELIVERED", created: TODAY, completed: MID_TODAY });
    await payment(B.zero, "0.10", MID_TODAY);
    await payment(B.zero, "0.20", MID_TODAY);
    await payment(B.zero, "100.00", MID_TODAY);
    await payment(B.zero, "999.00", MID_TODAY, { status: "PENDING" }); // not received
    const k = await kpis("zero");
    assert.deepEqual(k.completed_today, { value: 3, previous: 0, delta: 3, delta_pct: null, compare: "same_time_last_week" });
    assert.deepEqual(k.open_jobs, { value: 0, previous: 0, delta: 0, delta_pct: null, compare: "same_time_last_week" });
    // Money: decimal end to end, 0.10 + 0.20 is exactly 0.30, returned as a string.
    assert.deepEqual(k.revenue_today, { value: "100.30", previous: "0.00", delta: "100.30", delta_pct: null, compare: "same_time_last_week" });
  });

  test("'Today' is the Asia/Colombo day: 23:59 yesterday (local) is not today, 00:01 today is", async () => {
    const minutesIntoToday = (await sql1(`SELECT extract(epoch FROM ${NOW} - ${TODAY}) / 60 AS m`)).m;
    if (minutesIntoToday < 2) return; // the test would straddle midnight
    await payment(B.zero, "5.00", `${TODAY} - interval '1 minute'`);
    await payment(B.zero, "7.00", `${TODAY} + interval '1 minute'`);
    assert.equal((await kpis("zero")).revenue_today.value, "107.30");
  });

  test("Overdue = open with a due date in the past; avg turnaround over 30 days", async () => {
    await job(B.zero, { status: "IN_PROGRESS", created: `${NOW} - interval '2 days'`, due: `${NOW} - interval '1 hour'` });
    await job(B.zero, { status: "IN_PROGRESS", created: `${NOW} - interval '2 days'`, due: `${NOW} + interval '1 day'` });
    const k = await kpis("zero");
    assert.equal(k.overdue_jobs.value, 1);
    assert.equal(k.avg_turnaround_hours.compare, "previous_30_days");
    const expected = await sql1(
      `SELECT round((avg(extract(epoch FROM completed_at - "createdAt")) / 3600)::numeric, 1)::float8 AS h FROM "Repair" WHERE "shopId" = $1 AND completed_at IS NOT NULL`,
      [B.zero],
    );
    assert.equal(k.avg_turnaround_hours.value, expected.h);
  });
});

describe("Revenue and jobs series", () => {
  before(async () => {
    await payment(B.series, "50.00", MID_TODAY, { repairId: await job(B.series) });
    await payment(B.series, "25.50", localDayAt(3, "12 hours"));
    await payment(B.series, "10.00", localDayAt(6, "0 hours 30 minutes")); // 00:30 local = 19:00 UTC the day before
    await payment(B.series, "99.00", localDayAt(7, "12 hours")); // just outside 7d
  });

  test("Given range = 7d, Then exactly 7 points in date order, including days with 0", async () => {
    const r = await call(U.owner, `/admin/dashboard/revenue-jobs?range=7d&branch_id=${B.series}`);
    assert.equal(r.status, 200);
    const today = (await sql1(`SELECT public.local_day(${NOW}, 'Asia/Colombo')::text AS d`)).d;
    const dates = r.body.points.map((p: any) => p.date);
    assert.equal(dates.length, 7);
    assert.equal(dates[6], today);
    for (let i = 1; i < 7; i++) assert.equal(Date.parse(dates[i]) - Date.parse(dates[i - 1]), 86_400_000, "consecutive days");
    assert.deepEqual(r.body.points.map((p: any) => p.revenue), ["10.00", "0.00", "0.00", "25.50", "0.00", "0.00", "50.00"]);
    assert.equal(r.body.totals.revenue, "85.50");
    assert.equal(r.body.points[6].jobs_created, 1);
  });

  test("30d and 90d return 30 and 90 points; department=inventory counts only payments without a job", async () => {
    assert.equal((await call(U.owner, `/admin/dashboard/revenue-jobs?range=30d&branch_id=${B.series}`)).body.points.length, 30);
    assert.equal((await call(U.owner, `/admin/dashboard/revenue-jobs?range=90d&branch_id=${B.series}`)).body.points.length, 90);
    const inv = await call(U.owner, `/admin/dashboard/revenue-jobs?range=7d&branch_id=${B.series}&department=inventory`);
    assert.equal(inv.body.totals.revenue, "35.50");
    assert.equal(inv.body.totals.jobs_created, 0);
  });

  test("The rollup equals the live metric for every day (numbers match manual SQL)", async () => {
    const { rows } = await db.query(
      `SELECT m.day, m.department, m.revenue::text AS rollup,
              public.metric_revenue(ARRAY[m.branch_id], public.day_start_utc(m.day, 'Asia/Colombo'), public.day_start_utc(m.day + 1, 'Asia/Colombo'), m.department)::text AS live,
              m.jobs_completed, public.metric_completed_jobs(ARRAY[m.branch_id], public.day_start_utc(m.day, 'Asia/Colombo'), public.day_start_utc(m.day + 1, 'Asia/Colombo')) AS live_completed
         FROM daily_branch_metrics m WHERE m.company_id = $1`,
      [CO],
    );
    assert.ok(rows.length > 0);
    for (const r of rows) {
      assert.equal(r.rollup, r.live, `${r.day} ${r.department}`);
      if (r.department === "repair") assert.equal(r.jobs_completed, r.live_completed);
    }
    // Manual SQL for one day: the sum of the raw payments.
    const manual = await sql1(`SELECT sum(amount)::text AS s FROM "Payment" WHERE "shopId" = $1 AND status = 'COMPLETED' AND "paymentDate" >= ${TODAY}`, [B.series]);
    const today = (await call(U.owner, `/admin/dashboard/revenue-jobs?range=7d&branch_id=${B.series}`)).body.points[6].revenue;
    assert.equal(today, manual.s);
  });

  test("Reports use the same revenue definition (payments received, not only delivered jobs)", async () => {
    const { runAsUser } = await import("@/db/rlsContext");
    const { getRevenueReport } = await import("@/services/reports/revenueReport.service");
    const iso = (x: string) => `to_char(${x}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const day = await sql1(`SELECT ${iso(TODAY)} AS s, ${iso(NOW)} AS e`);
    const report = await runAsUser(U.owner, () =>
      getRevenueReport({ tenantId: CO, shopId: B.zero } as any, { start: new Date(day.s), end: new Date(day.e), periodLabel: "today" }),
    );
    const live = (await (await call(U.owner, `/admin/dashboard/summary?branch_id=${B.zero}`)).body).kpis.revenue_today.value;
    assert.equal(report.totalRevenue, Number(live)); // includes payments on jobs that are not delivered
    assert.ok(report.totalRevenue >= 100.3);
  });
});

describe("Team performance", () => {
  before(async () => {
    const done: string[] = [];
    for (let i = 0; i < 24; i++) {
      done.push(await job(B.team, { status: "DELIVERED", tech: U.tech1, created: `${NOW} - interval '3 days'`, completed: `${NOW} - interval '2 days'` }));
    }
    const reworkedDevice = (await sql1(`SELECT "deviceId" AS d FROM "Repair" WHERE id = $1`, [done[0]])).d;
    await job(B.team, { deviceId: reworkedDevice, created: `${NOW} - interval '1 day'` }); // same device back: rework
    for (let i = 0; i < 2; i++) await job(B.team, { status: "PAID", tech: U.tech2, created: `${NOW} - interval '2 days'`, completed: `${NOW} - interval '1 day'` });
  });

  test("Given a technician with 24 completed jobs and 1 rework, Then rework_rate_pct = 4.2", async () => {
    const r = await call(U.owner, `/admin/dashboard/team-performance?range=week&limit=3&branch_id=${B.team}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items[0], {
      technician: { id: U.tech1, full_name: U.tech1 }, completed: 24, reworked: 1, rework_rate_pct: 4.2, avg_turnaround_hours: 24,
    });
    assert.equal(r.body.items[1].technician.id, U.tech2);
    assert.equal(r.body.items[1].rework_rate_pct, 0);
  });

  test("The rework link is made by the database: same device within the 30-day window", async () => {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM "Repair" WHERE "shopId" = $1 AND rework_of_job_id IS NOT NULL`, [B.team]);
    assert.equal(rows[0].n, 1);
  });
});

describe("Repair and inventory snapshots", () => {
  before(async () => {
    const counts: Array<[string, number]> = [["NOT_STARTED", 22], ["IN_PROGRESS", 31], ["AWAITING_PARTS", 9], ["READY_TO_TAKE", 24], ["DELIVERED", 5], ["CANCELLED", 2]];
    for (const [status, n] of counts) for (let i = 0; i < n; i++) await job(B.snap, { status, ref: status === "NOT_STARTED" && i < 8 ? `SG-10${i}` : undefined });
    const items: Array<[number, number, number]> = [[10, 2, 1.1], [2, 5, 2.2], [0, 5, 3.3], [5, 5, 0.1]]; // in / low / out / low (qty = level)
    for (const [i, [qty, min, cost]] of items.entries()) {
      await insert(db, "PartsInventory", { id: `rlsd_part_${i}`, tenantId: CO, shopId: B.snap, partName: `Part ${i}`, partNumber: `SKU-${i}`, quantityInStock: qty, minimumStockLevel: min, unitCost: cost, sellingPrice: 9, updatedAt: { sql: NOW } });
    }
  });

  test("Given 22 received, 31 in repair, 9 awaiting parts, 24 completed (ready), Then total = 86 and segments match", async () => {
    const s = (await call(U.owner, `/admin/dashboard/summary?branch_id=${B.snap}`)).body.repair_snapshot;
    assert.equal(s.total, 86);
    assert.deepEqual(s.segments.map((x: any) => [x.key, x.count]), [["received", 22], ["in_repair", 31], ["awaiting_parts", 9], ["ready_for_pickup", 24]]);
    assert.equal(s.segments.reduce((n: number, x: any) => n + x.count, 0), s.total);
  });

  test("Inventory: low stock = 0 < qty <= reorder level, out of stock = 0 (exclusive); value is exact", async () => {
    const inv = (await call(U.owner, `/admin/dashboard/summary?branch_id=${B.snap}`)).body.inventory_snapshot;
    assert.deepEqual(inv.segments, [{ key: "in_stock", count: 1 }, { key: "low_stock", count: 2 }, { key: "out_of_stock", count: 1 }]);
    assert.equal(inv.total_items, 4);
    assert.equal(inv.stock_value, "15.90"); // 10*1.1 + 2*2.2 + 5*0.1
  });

  test("department filters the widgets: inventory has no job numbers, repair no stock", async () => {
    const inv = (await call(U.owner, `/admin/dashboard/summary?branch_id=${B.snap}&department=inventory`)).body;
    assert.equal(inv.kpis.open_jobs, null);
    assert.equal(inv.repair_snapshot, null);
    assert.ok(inv.inventory_snapshot);
    const rep = (await call(U.owner, `/admin/dashboard/summary?branch_id=${B.snap}&department=repair`)).body;
    assert.equal(rep.inventory_snapshot, null);
    assert.equal(rep.kpis.open_jobs.value, 86);
  });
});

describe("Scope: branch and role", () => {
  test("Given a Front Desk user of a branch searches 'SG-10', Then only that branch's jobs return", async () => {
    await job(B.open, { ref: "SG-1099" });
    const r = await call(U.deskSnap, "/search?q=SG-10&types=jobs&limit=20");
    assert.equal(r.status, 200);
    assert.equal(r.body.jobs.length, 8);
    assert.ok(r.body.jobs.every((j: any) => j.branch_id === B.snap));
    const owner = await call(U.owner, "/search?q=SG-10&types=jobs&limit=20");
    assert.ok(owner.body.jobs.some((j: any) => j.code === "SG-1099"));
  });

  test("Search covers stock and users without contact details; wildcards are literal", async () => {
    const r = await call(U.deskSnap, "/search?q=part");
    assert.equal(r.body.stock.length, 4);
    assert.deepEqual(Object.keys(r.body.stock[0]).sort(), ["branch_id", "id", "level", "name", "quantity", "sku"]);
    const users = await call(U.deskSnap, "/search?q=rlsd_u_tech&types=users");
    assert.ok(users.body.users.every((u: any) => !("email" in u) && !("phone" in u)));
    assert.equal((await call(U.deskSnap, "/search?q=%25%25&types=jobs")).body.jobs.length, 0);
    assert.equal((await call(U.deskSnap, "/search?q=a")).status, 422);
  });

  test("Search is limited to 60 requests per minute per user", async () => {
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await call(U.searcher, "/search?q=zz&types=jobs")).status;
    assert.equal(last, 429);
    assert.equal((await call(U.deskSnap, "/search?q=zz&types=jobs")).status, 200, "other users are not affected");
  });

  test("Given a Front Desk user calls any /admin/dashboard endpoint, Then 403", async () => {
    for (const user of [U.deskSnap, U.managerSnap, U.techSnap]) {
      for (const p of ["summary", "revenue-jobs", "branches", "team-performance", "activity"]) {
        const r = await call(user, `/admin/dashboard/${p}`);
        assert.equal(r.status, 403, `${user} ${p}`);
      }
    }
  });

  test("A branch admin sees only their branches; another branch is 403, an unknown one 404", async () => {
    const all = await call(U.adminSnap, "/admin/dashboard/branches");
    assert.deepEqual(all.body.items.map((i: any) => i.branch.id), [B.snap]);
    assert.equal((await call(U.adminSnap, `/admin/dashboard/summary?branch_id=${B.open}`)).status, 403);
    assert.equal((await call(U.adminSnap, "/admin/dashboard/summary?branch_id=nope")).status, 404);
    const owner = await call(U.owner, "/admin/dashboard/branches");
    assert.equal(owner.body.items.length, 5);
    assert.equal((await call(U.adminSnap, "/admin/dashboard/summary")).body.kpis.open_jobs.value, 86); // branch_id=all = their one branch
  });

  test("Activity is scoped to the caller's branches and never contains customer phone numbers", async () => {
    const snapJob = await job(B.snap, { status: "IN_PROGRESS", ref: "ACT-1" });
    const openJob = await job(B.open, { ref: "ACT-2" });
    const event = (id: string, repairId: string, type: string, description: string) =>
      insert(db, "RepairTimelineEvent", { id, repairId, type, description, userId: U.adminSnap, createdAt: { sql: NOW } });
    await event("rlsd_ev_1", snapJob, "STATUS_CHANGE", "Status changed from NOT_STARTED to IN_PROGRESS");
    await event("rlsd_ev_2", snapJob, "NOTE_ADDED", `Customer said call ${PHONE}`);
    await event("rlsd_ev_3", openJob, "CREATED", "Repair created");
    await payment(B.snap, "12.00", NOW, { repairId: snapJob });
    const r = await call(U.adminSnap, "/admin/dashboard/activity?limit=50");
    const status = r.body.items.find((i: any) => i.id === "job:rlsd_ev_1");
    assert.deepEqual(status.params, { job_code: "ACT-1", job_id: snapJob, from: "not_started", to: "in_progress" });
    assert.equal(status.actor.id, U.adminSnap);
    assert.ok(r.body.items.some((i: any) => i.title_key === "activity.payment.received" && i.params.amount === "12.00"));
    assert.ok(!r.body.items.some((i: any) => i.id === "job:rlsd_ev_3"), "another branch's event");
    assert.equal(r.status, 200);
    assert.ok(r.body.items.length > 0);
    assert.ok(r.body.items.every((i: any) => i.branch_id === B.snap || i.branch_id === null));
    assert.ok(!JSON.stringify(r.body).includes(PHONE));
    assert.ok(r.body.items.every((i: any) => typeof i.title_key === "string" && i.title_key.startsWith("activity.")));
  });

  test("Bad parameters are 422", async () => {
    assert.equal((await call(U.owner, "/admin/dashboard/revenue-jobs?range=1y")).status, 422);
    assert.equal((await call(U.owner, "/admin/dashboard/summary?department=sales")).status, 422);
    assert.equal((await call(U.owner, "/admin/dashboard/team-performance?limit=0")).status, 422);
  });
});

describe("Notifications", () => {
  const list = async (user: string, q = "") => (await call(user, `/notifications${q}`)).body;

  test("Low stock and out of stock notify the branch admins and managers once", async () => {
    await insert(db, "PartsInventory", { id: "rlsd_part_watch", tenantId: CO, shopId: B.snap, partName: "Screen", quantityInStock: 10, minimumStockLevel: 5, unitCost: 1, sellingPrice: 2, updatedAt: { sql: NOW } });
    await db.query(`UPDATE "PartsInventory" SET "quantityInStock" = 3 WHERE id = 'rlsd_part_watch'`);
    await db.query(`UPDATE "PartsInventory" SET "quantityInStock" = 2 WHERE id = 'rlsd_part_watch'`); // still low: nothing new
    await db.query(`UPDATE "PartsInventory" SET "quantityInStock" = 0 WHERE id = 'rlsd_part_watch'`);
    const types = (await list(U.adminSnap)).items.filter((n: any) => n.entity?.id === "rlsd_part_watch").map((n: any) => n.type).sort();
    assert.deepEqual(types, ["LOW_STOCK", "OUT_OF_STOCK"]);
    assert.ok((await list(U.managerSnap)).items.some((n: any) => n.type === "LOW_STOCK"));
    assert.ok((await list(U.owner)).items.some((n: any) => n.type === "LOW_STOCK"));
    assert.ok(!(await list(U.deskSnap)).items.some((n: any) => n.type === "LOW_STOCK"));
  });

  test("A new registration request notifies the branch admins", async () => {
    await insert(db, "staff_registration_requests", { id: "rlsd_req", user_id: U.searcher, tenant_id: CO, shop_id: B.snap, role: "TECHNICIAN", job_title: "Tech", updated_at: { sql: NOW } });
    assert.ok((await list(U.adminSnap)).items.some((n: any) => n.type === "REGISTRATION_REQUEST" && n.entity.id === "rlsd_req"));
    assert.ok(!(await list(U.managerSnap)).items.some((n: any) => n.type === "REGISTRATION_REQUEST"));
  });

  test("Overdue jobs notify admins, managers and the technician once (de-duplicated)", async () => {
    await job(B.snap, { status: "IN_PROGRESS", tech: U.techSnap, due: `${NOW} - interval '20 minutes'` });
    const first = (await sql1(`SELECT public.notify_overdue_jobs() AS n`)).n;
    assert.ok(first >= 3);
    assert.equal((await sql1(`SELECT public.notify_overdue_jobs() AS n`)).n, 0);
    assert.ok((await list(U.techSnap)).items.some((n: any) => n.type === "OVERDUE_JOB"));
  });

  test("List unread, mark one read, mark all read; another user's notification is not found", async () => {
    const before = await list(U.adminSnap, "?unread=true");
    assert.ok(before.unread_count >= 3);
    const id = before.items[0].id;
    assert.equal((await call(U.managerSnap, `/notifications/${id}/read`, "POST")).status, 404);
    const read = await call(U.adminSnap, `/notifications/${id}/read`, "POST");
    assert.equal(read.status, 200);
    assert.equal(read.body.read, true);
    assert.equal((await list(U.adminSnap)).unread_count, before.unread_count - 1);
    const all = await call(U.adminSnap, "/notifications/read-all", "POST");
    assert.equal(all.body.unread_count, 0);
    assert.equal((await list(U.adminSnap, "?unread=true")).items.length, 0);
  });
});

describe("Job lifecycle in the database", () => {
  test("completed_at is set on DELIVERED, kept on PAID, cleared when reopened; the rollup follows", async () => {
    const id = await job(B.series, { status: "IN_PROGRESS" });
    const completedToday = async () =>
      (await call(U.owner, `/admin/dashboard/revenue-jobs?range=7d&branch_id=${B.series}`)).body.points[6].jobs_completed;
    const before = await completedToday();
    await db.query(`UPDATE "Repair" SET status = 'DELIVERED' WHERE id = $1`, [id]);
    const c1 = (await sql1(`SELECT completed_at FROM "Repair" WHERE id = $1`, [id])).completed_at;
    assert.ok(c1);
    clearDashboardCache();
    assert.equal(await completedToday(), before + 1);
    await db.query(`UPDATE "Repair" SET status = 'PAID' WHERE id = $1`, [id]);
    assert.equal((await sql1(`SELECT completed_at FROM "Repair" WHERE id = $1`, [id])).completed_at.getTime(), c1.getTime());
    await db.query(`UPDATE "Repair" SET status = 'IN_PROGRESS' WHERE id = $1`, [id]);
    assert.equal((await sql1(`SELECT completed_at FROM "Repair" WHERE id = $1`, [id])).completed_at, null);
    clearDashboardCache();
    assert.equal(await completedToday(), before);
  });
});
