/**
 * BE-09 end-to-end: the real Express app and Prisma client, with access tokens for each role.
 * Proves that API requests actually run under RLS (db/rlsPool.ts), including through
 * endpoints that only filter by company (appointments) and through interactive transactions.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import { APPLICANT_ID, REQUEST_ID, branchActor, cleanup, OWNER_T1, OWNER_T2, rowId, seed, shopId, T1, testDatabaseUrl, type Actor } from "./fixtures";

const db = new Client({ connectionString: testDatabaseUrl() });
let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;
let ctx: typeof import("@/db/rlsContext");
let signAccessToken: typeof import("@/utils/jwt.util").signAccessToken;

before(async () => {
  await db.connect();
  await seed(db);
  const app = (await import("@/app")).default;
  ({ prisma } = await import("@/db/prisma"));
  ctx = await import("@/db/rlsContext");
  ({ signAccessToken } = await import("@/utils/jwt.util"));
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await cleanup(db);
  await db.end();
});

const ROLE_OF: Record<string, string> = { [OWNER_T1.id]: "ADMIN", [OWNER_T2.id]: "ADMIN" };

function token(actor: Actor) {
  const [branch, role] = Object.entries(actor.branchRoles)[0];
  return signAccessToken({
    sub: actor.id,
    email: `${actor.id}@rls.test`,
    role: (ROLE_OF[actor.id] ?? role) as any,
    tenantId: actor.tenant,
    shopId: shopId(branch as any),
  });
}

async function call(actor: Actor, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token(actor)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const fixtureIds = (items: Array<{ id: string }>) => items.map((i) => i.id).filter((id) => id.startsWith("rlst_")).sort();
const appt = (b: "a" | "b" | "c" | "x") => rowId("Appointment", b);
const exists = async (table: string, id: string) => (await db.query(`SELECT 1 FROM "${table}" WHERE id = $1`, [id])).rowCount === 1;

describe("Given a Front Desk user of Branch A", () => {
  const fd = branchActor("a", "FRONT_DESK");

  test("When they list appointments (a company-wide query in the code), Then only Branch A rows come back", async () => {
    const r = await call(fd, "GET", "/appointments");
    assert.equal(r.status, 200);
    assert.deepEqual(fixtureIds(r.body.data), [appt("a")]);
  });

  test("When they update a Branch B appointment by id, Then it is not found and unchanged", async () => {
    const r = await call(fd, "PATCH", `/appointments/${appt("b")}`, { notes: "hacked" });
    assert.equal(r.status, 404);
    const { rows } = await db.query(`SELECT notes FROM "Appointment" WHERE id = $1`, [appt("b")]);
    assert.notEqual(rows[0].notes, "hacked");
  });

  test("When they delete a Branch B appointment, Then it is refused and still exists", async () => {
    const r = await call(fd, "DELETE", `/appointments/${appt("b")}`);
    assert.equal(r.status, 404);
    assert.ok(await exists("Appointment", appt("b")));
  });

  test("When they create an appointment in Branch B, Then it is refused and nothing is written", async () => {
    const r = await call(fd, "POST", "/appointments", { shopId: shopId("b"), scheduledAt: new Date().toISOString(), notes: "rlst-cross" });
    assert.notEqual(r.status, 201);
    const { rowCount } = await db.query(`SELECT 1 FROM "Appointment" WHERE notes = 'rlst-cross'`);
    assert.equal(rowCount, 0);
  });

  test("When they create an appointment in their own branch, Then it works", async () => {
    const r = await call(fd, "POST", "/appointments", { shopId: shopId("a"), scheduledAt: new Date().toISOString(), notes: "rlst-own" });
    assert.equal(r.status, 201);
    await db.query(`DELETE FROM "Appointment" WHERE notes = 'rlst-own'`);
  });
});

describe("Given a Technician of Branch A", () => {
  const tech = branchActor("a", "TECHNICIAN");

  test("When they delete an appointment of their own branch (not allowed for technicians), Then it still exists", async () => {
    const r = await call(tech, "DELETE", `/appointments/${appt("a")}`);
    assert.notEqual(r.status, 200);
    assert.ok(await exists("Appointment", appt("a")));
  });

  test("When they open a Branch B customer by id, Then it is not found", async () => {
    const r = await call(tech, "GET", `/customers/${rowId("Customer", "b")}`);
    assert.notEqual(r.status, 200);
  });
});

describe("Given an Admin (company owner)", () => {
  test("When they query appointments, Then every branch of their company is visible, and no other company", async () => {
    const r = await call(OWNER_T1, "GET", "/appointments");
    assert.equal(r.status, 200);
    assert.deepEqual(fixtureIds(r.body.data), [appt("a"), appt("b"), appt("c")]);
  });

  test("When the other company's owner queries, Then they see only their own branch", async () => {
    const r = await call(OWNER_T2, "GET", "/appointments");
    assert.deepEqual(fixtureIds(r.body.data), [appt("x")]);
  });
});

describe("BE-08 approval through the API, under RLS", () => {
  test("the admin of another branch gets 403 NOT_BRANCH_ADMIN (not a hidden 404); the branch admin approves", async () => {
    const wrong = await call(branchActor("a", "ADMIN"), "POST", `/admin/registrations/${REQUEST_ID}/approve`, {});
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, "NOT_BRANCH_ADMIN");

    const list = await call(branchActor("b", "ADMIN"), "GET", "/admin/registrations");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map((i: any) => i.request_id), [REQUEST_ID]);

    const ok = await call(branchActor("b", "ADMIN"), "POST", `/admin/registrations/${REQUEST_ID}/approve`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body, { user_id: APPLICANT_ID, role: "technician", branch_id: shopId("b") });
    const audit = await db.query(`SELECT actor_id FROM auth_audit_logs WHERE user_id = $1 AND event = 'REQUEST_APPROVED'`, [APPLICANT_ID]);
    assert.equal(audit.rows[0]?.actor_id, branchActor("b", "ADMIN").id);
  });
});

describe("Prisma under RLS (db/rlsPool.ts)", () => {
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
  const where = { id: { startsWith: "rlst_Customer_" } };

  test("single queries, interactive and batch transactions are all limited to the user's branches", async () => {
    const techA = branchActor("a", "TECHNICIAN").id;
    await ctx.runAsUser(techA, async () => {
      assert.deepEqual(ids(await prisma.customer.findMany({ where })), [rowId("Customer", "a")]);
      const inTx = await prisma.$transaction(async (tx) => tx.customer.findMany({ where }));
      assert.deepEqual(ids(inTx), [rowId("Customer", "a")]);
      const serializable = await prisma.$transaction(async (tx) => tx.customer.findMany({ where }), { isolationLevel: "Serializable" });
      assert.deepEqual(ids(serializable), [rowId("Customer", "a")]);
      const [batch] = await prisma.$transaction([prisma.customer.findMany({ where })]);
      assert.deepEqual(ids(batch), [rowId("Customer", "a")]);
      const rawRows = await prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Customer" WHERE id LIKE 'rlst_Customer_%'`;
      assert.deepEqual(ids(rawRows), [rowId("Customer", "a")]);
    });
  });

  test("system context and code outside a request see everything (service role)", async () => {
    const all = [rowId("Customer", "a"), rowId("Customer", "b"), rowId("Customer", "c"), rowId("Customer", "x")];
    assert.deepEqual(ids(await prisma.customer.findMany({ where })), all);
    await ctx.runAsUser(branchActor("a", "TECHNICIAN").id, async () => {
      assert.deepEqual(ids(await ctx.runAsSystem(() => prisma.customer.findMany({ where }))), all);
    });
  });

  test("pooled connections never keep a user's role or id", async () => {
    // Many parallel user queries, then system queries on the same (reused) connections.
    await Promise.all(
      Array.from({ length: 20 }, () => ctx.runAsUser(branchActor("b", "MANAGER").id, () => prisma.customer.findMany({ where }))),
    );
    const leftovers = await Promise.all(
      Array.from({ length: 20 }, () => prisma.$queryRaw<Array<{ r: string; u: string | null }>>`SELECT current_user AS r, current_setting('app.user_id', true) AS u`),
    );
    for (const [row] of leftovers) {
      assert.notEqual(row.r, "app_user");
      assert.ok(!row.u, `app.user_id leaked: ${row.u}`);
    }
  });

  test("parallel requests of different users never see each other's rows", async () => {
    const users = (["a", "b", "c"] as const).map((b) => [b, branchActor(b, "FRONT_DESK").id] as const);
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => {
        const [b, id] = users[i % 3];
        return ctx.runAsUser(id, async () => [b, ids(await prisma.customer.findMany({ where }))] as const);
      }),
    );
    for (const [b, seen] of results) assert.deepEqual(seen, [rowId("Customer", b)]);
  });

  test("a disabled user's still-valid token reads nothing", async () => {
    await ctx.runAsUser("rlst_u_disabled", async () => {
      assert.deepEqual(await prisma.customer.findMany({ where }), []);
      assert.equal(await prisma.tenant.count({ where: { id: T1 } }), 0);
    });
  });
});
