/**
 * BE-07 staff registration request: a verified account without a role asks a branch to join.
 * Uses the BE-09 fixtures: company T1 (branches a, b, c) and company T2 (branch x).
 * Every response is checked against docs/api/auth.yaml.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { shopId, T1, userId } from "../rls/fixtures";
import { accessToken, addBe12User, api, db, emailOf, idemKey, jwt, PASSWORD, startApp, stopApp } from "./harness";

const APPLICANT = "be12_rq_applicant";
let token = "";

before(async () => {
  await startApp();
  // A BE-05 sign-up after email verification: no company yet, cannot sign in.
  await addBe12User(APPLICANT, { tenant: null, shop: null, status: "REGISTERED", active: false });
  token = jwt.signRegistrationToken(APPLICANT);
});
after(stopApp);

const request = (extra: Record<string, unknown> = {}) => ({
  role: "technician",
  company_id: T1,
  branch_id: shopId("a"),
  job_title: "Phone technician",
  employee_id: "EMP-0042",
  approver: userId("a", "ADMIN"),
  note_to_admin: "Starting Monday",
  preferred_language: "si",
  ...extra,
});
const submit = (body: unknown, opts: { key?: string | null; as?: string } = {}) =>
  api("POST", "/v1/register/request", {
    body,
    token: opts.as ?? token,
    headers: opts.key === null ? {} : { "idempotency-key": opts.key ?? idemKey() },
  });

describe("GET /v1/register/status (BE-07)", () => {
  test("200 not_submitted before any request", async () => {
    const r = await api("GET", "/v1/register/status", { token });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "not_submitted");
  });

  test("401 UNAUTHORIZED without a registration token, or with an access token", async () => {
    for (const t of [undefined, accessToken({ id: userId("a", "ADMIN"), tenant: T1, branch: "a" })]) {
      const r = await api("GET", "/v1/register/status", { token: t });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "UNAUTHORIZED");
    }
  });
});

describe("POST /v1/register/request (BE-07)", () => {
  test("401 UNAUTHORIZED without a registration token", async () => {
    const r = await api("POST", "/v1/register/request", { body: request(), headers: { "idempotency-key": idemKey() } });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "UNAUTHORIZED");
  });

  test("400 IDEMPOTENCY_KEY_REQUIRED without the header", async () => {
    const r = await submit(request(), { key: null });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  });

  test("422 VALIDATION_ERROR: unknown fields, POS for a non-front-desk role, an approver from elsewhere", async () => {
    const smuggled = await submit(request({ status: "approved" }));
    assert.equal(smuggled.status, 422);
    assert.equal(smuggled.body.code, "VALIDATION_ERROR");
    const pos = await submit(request({ pos_enabled: true }));
    assert.deepEqual(pos.body.errors.map((e: any) => e.field), ["pos_enabled"]);
    const approver = await submit(request({ approver: userId("x", "ADMIN") }));
    assert.equal(approver.body.code, "VALIDATION_ERROR");
    assert.deepEqual(approver.body.errors.map((e: any) => e.field), ["approver"]);
  });

  test("403 FORBIDDEN when user_id is someone else", async () => {
    const r = await submit(request({ user_id: userId("a", "TECHNICIAN") }));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "FORBIDDEN");
  });

  test("404 BRANCH_NOT_FOUND for a branch of another company", async () => {
    const r = await submit(request({ branch_id: shopId("x") }));
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "BRANCH_NOT_FOUND");
  });

  test("403 REGISTRATION_CLOSED when the branch does not accept registrations", async () => {
    await db.query(`UPDATE "Shop" SET "acceptsStaffRegistrations" = false WHERE id = $1`, [shopId("c")]);
    try {
      const r = await submit(request({ branch_id: shopId("c"), approver: null }));
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "REGISTRATION_CLOSED");
    } finally {
      await db.query(`UPDATE "Shop" SET "acceptsStaffRegistrations" = true WHERE id = $1`, [shopId("c")]);
    }
  });

  test("403 INVITE_REQUIRED and INVITE_INVALID for the admin role", async () => {
    const none = await submit(request({ role: "admin" }));
    assert.equal(none.status, 403);
    assert.equal(none.body.code, "INVITE_REQUIRED");
    const bogus = await submit(request({ role: "admin", invite_token: "not-a-real-invite" }));
    assert.equal(bogus.status, 403);
    assert.equal(bogus.body.code, "INVITE_INVALID");
  });

  test("403 ACCOUNT_DISABLED and EMAIL_NOT_VERIFIED", async () => {
    await addBe12User("be12_rq_disabled", { tenant: null, shop: null, status: "DISABLED", active: false });
    const disabled = await submit(request(), { as: jwt.signRegistrationToken("be12_rq_disabled") });
    assert.equal(disabled.body.code, "ACCOUNT_DISABLED");
    await addBe12User("be12_rq_unverified", { tenant: null, shop: null, status: "UNVERIFIED", active: false, verified: false });
    const unverified = await submit(request(), { as: jwt.signRegistrationToken("be12_rq_unverified") });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.body.code, "EMAIL_NOT_VERIFIED");
  });

  let key = "";
  test("201: request pending, account joins the company as PENDING; sign-in now says ACCOUNT_PENDING", async () => {
    key = idemKey();
    const r = await submit(request(), { key });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, "pending");
    const [u] = (await db.query(`SELECT status::text, "tenantId", "isActive" FROM "User" WHERE id = $1`, [APPLICANT])).rows;
    assert.deepEqual(u, { status: "PENDING", tenantId: T1, isActive: false });

    const signIn = await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(APPLICANT), password: PASSWORD } });
    assert.equal(signIn.body.code, "ACCOUNT_PENDING");
  });

  test("200: the same key and body replays the answer; a different body is 422 IDEMPOTENCY_KEY_MISMATCH", async () => {
    const replay = await submit(request(), { key });
    assert.equal(replay.status, 200);
    const mismatch = await submit(request({ job_title: "Cashier" }), { key });
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.body.code, "IDEMPOTENCY_KEY_MISMATCH");
  });

  test("409 REQUEST_EXISTS for a second request while one is pending", async () => {
    const r = await submit(request({ branch_id: shopId("b"), approver: null }));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "REQUEST_EXISTS");
  });

  test("GET /v1/register/status shows the pending request", async () => {
    const r = await api("GET", "/v1/register/status", { token });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "pending");
    assert.deepEqual(r.body.company, { id: T1, name: T1 });
    assert.deepEqual(r.body.branch, { id: shopId("a"), name: "Branch a" });
    assert.equal(r.body.role, "technician");
  });

  test("201 for the admin role with a valid invitation for that email and branch", async () => {
    await addBe12User("be12_rq_invited", { tenant: null, shop: null, status: "REGISTERED", active: false });
    const raw = crypto.randomBytes(24).toString("base64url");
    await db.query(
      `INSERT INTO invitations (id, token_hash, tenant_id, shop_id, role, email, expires_at)
       VALUES ($1, $2, $3, $4, 'ADMIN', $5, (now() AT TIME ZONE 'UTC') + interval '7 days')`,
      [`be12_inv_${crypto.randomUUID()}`, crypto.createHash("sha256").update(raw).digest("hex"), T1, shopId("b"), emailOf("be12_rq_invited")],
    );
    const r = await submit(request({ role: "admin", branch_id: shopId("b"), approver: null, invite_token: raw }), {
      as: jwt.signRegistrationToken("be12_rq_invited"),
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  });
});
