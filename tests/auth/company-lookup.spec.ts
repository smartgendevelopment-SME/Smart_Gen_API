/**
 * BE-06 public company and branch lookup (GET /v1/companies?q=, GET /v1/companies/{id}/branches).
 * Companies and branches made here have ids starting with `be06_` and names ending in "Qzv", so the
 * assertions don't depend on other data in the test database. Every response is checked against
 * docs/api/auth.yaml. Each test sends its own client IP (X-Forwarded-For, trusted from loopback in
 * tests), so each one has its own rate-limit budget.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { api, db, startApp, stopApp } from "./harness";

const LANKA = "be06_lanka";
const HUB = "be06_hub";
const CLOSED = "be06_closed"; // only an inactive branch
const NOREG = "be06_noreg"; // only a branch that doesn't accept registrations
const WILD = "be06_wild";

let ipCounter = 0;
/** A fresh client IP (TEST-NET-2), so each test starts with its own 30 requests. */
const newIp = () => `198.51.100.${++ipCounter}`;
const get = (path: string, ip: string) => api("GET", path, { headers: { "x-forwarded-for": ip } });

async function addCompany(id: string, name: string) {
  await db.query(`INSERT INTO "Tenant" (id, name, address, phone, tin, "updatedAt") VALUES ($1, $2, 'Secret road 1', '+94770000000', 'TIN-1', now())`, [id, name]);
}
async function addBranch(
  id: string,
  company: string,
  name: string,
  opts: { city?: string | null; active?: boolean; registrations?: boolean } = {},
) {
  await db.query(
    `INSERT INTO "Shop" (id, "shopCode", "tenantId", name, city, address, phone, email, "taxNumber", "isActive", "acceptsStaffRegistrations", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, 'Branch street 9', '+94771111111', 'branch@be06.test', 'TAX-9', $6, $7, now())`,
    [id, `BE06-${id.slice(5).toUpperCase()}`, company, name, opts.city === undefined ? "Kandy" : opts.city, opts.active ?? true, opts.registrations ?? true],
  );
}

async function purge() {
  await db.query(`DELETE FROM "Shop" WHERE id LIKE 'be06_%'`);
  await db.query(`DELETE FROM "Tenant" WHERE id LIKE 'be06_%'`);
}

before(async () => {
  await startApp();
  await purge();
  await addCompany(LANKA, "Lanka Mobile Care Qzv");
  await addBranch("be06_l_kandy", LANKA, "Kandy", { city: "Kandy" });
  await addBranch("be06_l_colombo", LANKA, "Colombo 03", { city: null });
  await addBranch("be06_l_closed", LANKA, "Galle (closed)", { city: "Galle", active: false });
  await addBranch("be06_l_noreg", LANKA, "Jaffna (no sign-ups)", { city: "Jaffna", registrations: false });

  await addCompany(HUB, "Sri Lanka Phone Hub Qzv");
  await addBranch("be06_h_main", HUB, "Main", { city: "Negombo" });

  await addCompany(CLOSED, "Lanka Closed Qzv");
  await addBranch("be06_c_only", CLOSED, "Old shop", { active: false });

  await addCompany(NOREG, "Lanka Invite Only Qzv");
  await addBranch("be06_n_only", NOREG, "HQ", { registrations: false });

  await addCompany(WILD, "100% Lanka_Qzv");
  await addBranch("be06_w_main", WILD, "Main");

  for (let i = 1; i <= 12; i++) {
    const id = `be06_bulk${String(i).padStart(2, "0")}`;
    await addCompany(id, `Bulk Lanka Qzv ${String(i).padStart(2, "0")}`);
    await addBranch(`${id}_b`, id, "Main");
  }
});
after(async () => {
  await purge();
  await stopApp();
});

describe("GET /v1/companies?q= (BE-06)", () => {
  test('scenario: "Lanka" returns matching companies with only id and name', async () => {
    const r = await get("/v1/companies?q=Lanka", newIp());
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body));
    assert.ok(r.body.length >= 1 && r.body.length <= 10);
    for (const c of r.body) assert.deepEqual(Object.keys(c).sort(), ["id", "name"]);
    // Names starting with the query come first.
    assert.deepEqual(r.body[0], { id: LANKA, name: "Lanka Mobile Care Qzv" });
    assert.equal(r.headers.get("cache-control"), "public, max-age=60");
  });

  test("companies without a branch open for registration are not listed", async () => {
    const r = await get("/v1/companies?q=Qzv", newIp());
    const ids = r.body.map((c: any) => c.id);
    assert.ok(!ids.includes(CLOSED), "company whose only branch is closed");
    assert.ok(!ids.includes(NOREG), "company whose only branch doesn't accept registrations");
  });

  test("case-insensitive match anywhere in the name; surrounding spaces ignored", async () => {
    const r = await get(`/v1/companies?q=${encodeURIComponent("  phone HUB ")}`, newIp());
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, [{ id: HUB, name: "Sri Lanka Phone Hub Qzv" }]);
  });

  test("never more than 10 results", async () => {
    const r = await get(`/v1/companies?q=${encodeURIComponent("Bulk Lanka Qzv")}`, newIp());
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 10);
    assert.deepEqual(
      r.body.map((c: any) => c.name),
      Array.from({ length: 10 }, (_, i) => `Bulk Lanka Qzv ${String(i + 1).padStart(2, "0")}`),
    );
  });

  test("% and _ are matched literally, so they can't list every company", async () => {
    const ip = newIp();
    const pct = await get(`/v1/companies?q=${encodeURIComponent("%%")}`, ip);
    assert.deepEqual(pct.body, []);
    const under = await get(`/v1/companies?q=${encodeURIComponent("__")}`, ip);
    assert.deepEqual(under.body, []);
    const literal = await get(`/v1/companies?q=${encodeURIComponent("a_Q")}`, ip);
    assert.deepEqual(literal.body, [{ id: WILD, name: "100% Lanka_Qzv" }]);
    const backslash = await get(`/v1/companies?q=${encodeURIComponent("\\%")}`, ip);
    assert.deepEqual(backslash.body, []);
  });

  test("no match returns an empty list", async () => {
    const r = await get("/v1/companies?q=zzqqxxnomatch", newIp());
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, []);
  });

  test("q missing, under 2 or over 100 characters: 422 VALIDATION_ERROR on q", async () => {
    const ip = newIp();
    for (const qs of ["", "?q=", "?q=a", `?q=${encodeURIComponent("  a  ")}`, `?q=${"x".repeat(101)}`, "?q=ab&q=cd"]) {
      const r = await get(`/v1/companies${qs}`, ip);
      assert.equal(r.status, 422, qs);
      assert.equal(r.body.code, "VALIDATION_ERROR");
      assert.equal(r.body.errors[0].field, "q");
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
  });

  test("no private data in the response", async () => {
    const r = await get("/v1/companies?q=Qzv", newIp());
    const text = JSON.stringify(r.body);
    for (const secret of ["Secret road", "+9477", "TIN-1", "be06.test", "Kandy", "BE06-"]) {
      assert.ok(!text.includes(secret), secret);
    }
  });
});

describe("GET /v1/companies/{id}/branches (BE-06)", () => {
  test("scenario: a closed branch is not returned; only id, name and city", async () => {
    const r = await get(`/v1/companies/${LANKA}/branches`, newIp());
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, [
      { id: "be06_l_colombo", name: "Colombo 03", city: null },
      { id: "be06_l_kandy", name: "Kandy", city: "Kandy" },
    ]);
    assert.equal(r.headers.get("cache-control"), "public, max-age=60");
    const text = JSON.stringify(r.body);
    for (const secret of ["Branch street", "+9477", "branch@", "TAX-9", "BE06-", "Galle", "Jaffna"]) {
      assert.ok(!text.includes(secret), secret);
    }
  });

  test("unknown company, or one with no open branch: the same 404 COMPANY_NOT_FOUND", async () => {
    const ip = newIp();
    const bodies: unknown[] = [];
    for (const id of ["be06_does_not_exist", CLOSED, NOREG, "x".repeat(65)]) {
      const r = await get(`/v1/companies/${id}/branches`, ip);
      assert.equal(r.status, 404, id);
      assert.equal(r.body.code, "COMPANY_NOT_FOUND");
      assert.equal(r.headers.get("cache-control"), "no-store");
      bodies.push(r.body);
    }
    assert.ok(bodies.every((b) => JSON.stringify(b) === JSON.stringify(bodies[0])), "no way to tell them apart");
  });

  test("a listed branch id is accepted by the BE-07 request rules", async () => {
    const r = await get(`/v1/companies/${HUB}/branches`, newIp());
    const branch = r.body[0];
    const row = (
      await db.query(`SELECT "tenantId", "isActive", "acceptsStaffRegistrations" FROM "Shop" WHERE id = $1`, [branch.id])
    ).rows[0];
    assert.deepEqual(row, { tenantId: HUB, isActive: true, acceptsStaffRegistrations: true });
  });
});

describe("rate limit (BE-06)", () => {
  test("30 lookups per minute per IP, shared by both endpoints; then 429 with Retry-After", async () => {
    const ip = newIp();
    for (let i = 0; i < 30; i++) {
      const r = i % 2 ? await get("/v1/companies?q=Lanka", ip) : await get(`/v1/companies/${LANKA}/branches`, ip);
      assert.equal(r.status, 200, `request ${i + 1}`);
    }
    for (const path of ["/v1/companies?q=Lanka", `/v1/companies/${LANKA}/branches`]) {
      const r = await get(path, ip);
      assert.equal(r.status, 429, path);
      assert.equal(r.body.code, "TOO_MANY_REQUESTS");
      assert.ok(r.body.retry_after_seconds >= 1 && r.body.retry_after_seconds <= 60);
      assert.equal(r.headers.get("retry-after"), String(r.body.retry_after_seconds));
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    // Another IP is not affected.
    assert.equal((await get("/v1/companies?q=Lanka", newIp())).status, 200);
  });
});
