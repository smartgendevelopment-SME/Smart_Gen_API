/**
 * BE-05 account registration and email verification, and how a new account moves on to sign-in.
 * The emailed code cannot be read in tests, so a test sets a known code on the stored row.
 * Every response is checked against docs/api/auth.yaml.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { api, db, emailOf, hashCode, idemKey, PASSWORD, startApp, stopApp } from "./harness";

before(startApp);
after(stopApp);

const phone = () => `+94 7${crypto.randomInt(10_000_000, 99_999_999)}`;
function account(id: string, extra: Record<string, unknown> = {}) {
  return { full_name: `Test ${id}`, email: emailOf(id), phone: phone(), password: PASSWORD, role: "technician", language: "en", ...extra };
}
const register = (body: unknown, key: string | null = idemKey()) =>
  api("POST", "/v1/register/account", { body, headers: key ? { "idempotency-key": key } : {} });

/** Replaces the user's open code with a known one. */
async function setCode(userId: string, code: string) {
  await db.query(`UPDATE email_verifications SET code_hash = $2 WHERE user_id = $1 AND used_at IS NULL`, [userId, hashCode(code)]);
}
/** Moves the user's codes back in time (past the resend cooldown). */
async function age(userId: string, seconds: number) {
  await db.query(`UPDATE email_verifications SET created_at = created_at - ($2::int * interval '1 second') WHERE user_id = $1`, [userId, seconds]);
}

describe("POST /v1/register/account (BE-05)", () => {
  let created: { key: string; body: any; userId: string };

  test("201: unverified account without a company, code sent, nothing else can be done yet", async () => {
    const key = idemKey();
    const body = account("be12_su_main");
    const r = await register(body, key);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.verification, { method: "code", cooldown_seconds: 45 });
    created = { key, body, userId: r.body.user_id };

    const [u] = (await db.query(`SELECT status::text, "tenantId", "isActive", "isEmailVerified", role::text FROM "User" WHERE id = $1`, [r.body.user_id])).rows;
    assert.deepEqual(u, { status: "UNVERIFIED", tenantId: null, isActive: false, isEmailVerified: false, role: "TECHNICIAN" });
    const codes = (await db.query(`SELECT count(*)::int AS n FROM email_verifications WHERE user_id = $1`, [r.body.user_id])).rows[0].n;
    assert.equal(codes, 1);

    const signIn = await api("POST", "/v1/auth/sign-in", { body: { email: body.email, password: PASSWORD } });
    assert.equal(signIn.body.code, "EMAIL_NOT_VERIFIED");
  });

  test("201 again: the same Idempotency-Key and body replays the first response; no second account", async () => {
    const r = await register(created.body, created.key);
    assert.equal(r.status, 201);
    assert.equal(r.body.user_id, created.userId);
    const n = (await db.query(`SELECT count(*)::int AS n FROM "User" WHERE email = $1`, [created.body.email])).rows[0].n;
    assert.equal(n, 1);
  });

  test("422 IDEMPOTENCY_KEY_MISMATCH: the same key with a different body", async () => {
    const r = await register({ ...created.body, full_name: "Someone Else" }, created.key);
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "IDEMPOTENCY_KEY_MISMATCH");
  });

  test("400 IDEMPOTENCY_KEY_REQUIRED without the header", async () => {
    const r = await register(account("be12_su_nokey"), null);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  });

  test("403 INVITE_REQUIRED for the admin role", async () => {
    const r = await register(account("be12_su_admin", { role: "admin" }));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "INVITE_REQUIRED");
  });

  test("409 EMAIL_EXISTS and PHONE_EXISTS", async () => {
    const email = await register(account("be12_su_dup", { email: created.body.email }));
    assert.equal(email.status, 409);
    assert.equal(email.body.code, "EMAIL_EXISTS");
    const ph = await register(account("be12_su_dup2", { phone: created.body.phone }));
    assert.equal(ph.status, 409);
    assert.equal(ph.body.code, "PHONE_EXISTS");
  });

  test("422 VALIDATION_ERROR lists the fields; 422 PASSWORD_POLICY lists the rules", async () => {
    const bad = await register(account("be12_su_bad", { email: "not-an-email", phone: "x" }));
    assert.equal(bad.status, 422);
    assert.equal(bad.body.code, "VALIDATION_ERROR");
    assert.deepEqual(bad.body.errors.map((e: any) => e.field).sort(), ["email", "phone"]);

    const weak = await register(account("be12_su_weak", { password: "password" }));
    assert.equal(weak.status, 422);
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    assert.ok(weak.body.errors.length >= 3 && weak.body.errors.every((e: any) => e.field === "password"));
  });

  describe("POST /v1/register/verify", () => {
    test("422 VALIDATION_ERROR for a code that is not 6 digits", async () => {
      const r = await api("POST", "/v1/register/verify", { body: { user_id: created.userId, code: "12" } });
      assert.equal(r.status, 422);
      assert.equal(r.body.code, "VALIDATION_ERROR");
    });

    test("404 USER_NOT_FOUND", async () => {
      const r = await api("POST", "/v1/register/verify", { body: { user_id: "be12_nobody", code: "123456" } });
      assert.equal(r.status, 404);
      assert.equal(r.body.code, "USER_NOT_FOUND");
    });

    test("422 CODE_INVALID counts down attempts_left", async () => {
      await setCode(created.userId, "111111");
      const r = await api("POST", "/v1/register/verify", { body: { user_id: created.userId, code: "222222" } });
      assert.equal(r.status, 422);
      assert.equal(r.body.code, "CODE_INVALID");
      assert.equal(r.body.attempts_left, 4);
    });

    test("200: verified; the account moves to REGISTERED and sign-in leads to the registration request", async () => {
      const r = await api("POST", "/v1/register/verify", { body: { user_id: created.userId, code: "111111" } });
      assert.equal(r.status, 200);
      assert.equal(r.body.email_verified, true);
      const [u] = (await db.query(`SELECT status::text, "isEmailVerified" FROM "User" WHERE id = $1`, [created.userId])).rows;
      assert.deepEqual(u, { status: "REGISTERED", isEmailVerified: true });

      const signIn = await api("POST", "/v1/auth/sign-in", { body: { email: created.body.email, password: PASSWORD } });
      assert.equal(signIn.status, 403);
      assert.equal(signIn.body.code, "REGISTRATION_INCOMPLETE");
      assert.ok(signIn.body.registration_token);
    });

    test("409 EMAIL_ALREADY_VERIFIED: the code cannot be used twice", async () => {
      const r = await api("POST", "/v1/register/verify", { body: { user_id: created.userId, code: "111111" } });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "EMAIL_ALREADY_VERIFIED");
    });

    test("410 CODE_EXPIRED after 10 minutes", async () => {
      const r0 = await register(account("be12_su_expired"));
      await setCode(r0.body.user_id, "333333");
      await db.query(`UPDATE email_verifications SET expires_at = expires_at - interval '11 minutes' WHERE user_id = $1`, [r0.body.user_id]);
      const r = await api("POST", "/v1/register/verify", { body: { user_id: r0.body.user_id, code: "333333" } });
      assert.equal(r.status, 410);
      assert.equal(r.body.code, "CODE_EXPIRED");
    });

    test("429 TOO_MANY_ATTEMPTS after 5 wrong codes, even with the right one", async () => {
      const r0 = await register(account("be12_su_attempts"));
      await setCode(r0.body.user_id, "444444");
      for (let i = 0; i < 5; i++) {
        const wrong = await api("POST", "/v1/register/verify", { body: { user_id: r0.body.user_id, code: "000000" } });
        assert.equal(wrong.body.attempts_left, 4 - i);
      }
      const r = await api("POST", "/v1/register/verify", { body: { user_id: r0.body.user_id, code: "444444" } });
      assert.equal(r.status, 429);
      assert.equal(r.body.code, "TOO_MANY_ATTEMPTS");
    });
  });

  describe("POST /v1/register/resend", () => {
    test("429 COOLDOWN_ACTIVE with Retry-After within 45 s, then 204 and the old code stops working", async () => {
      const r0 = await register(account("be12_su_resend"));
      const id = r0.body.user_id;
      const early = await api("POST", "/v1/register/resend", { body: { user_id: id } });
      assert.equal(early.status, 429);
      assert.equal(early.body.code, "COOLDOWN_ACTIVE");
      assert.equal(early.headers.get("retry-after"), String(early.body.retry_after_seconds));

      await setCode(id, "555555");
      await age(id, 46);
      const r = await api("POST", "/v1/register/resend", { body: { user_id: id } });
      assert.equal(r.status, 204);
      const old = await api("POST", "/v1/register/verify", { body: { user_id: id, code: "555555" } });
      assert.equal(old.body.code, "CODE_INVALID", "the new code replaced the old one");
    });

    test("429 TOO_MANY_ATTEMPTS after 5 codes in an hour", async () => {
      const r0 = await register(account("be12_su_hourly"));
      const id = r0.body.user_id;
      for (let i = 1; i <= 5; i++) {
        await db.query(
          `INSERT INTO email_verifications (id, user_id, code_hash, expires_at, is_resend, created_at)
           VALUES ($1, $2, 'x', (now() AT TIME ZONE 'UTC') + interval '5 minutes', true, (now() AT TIME ZONE 'UTC') - ($3::int * interval '1 minute'))`,
          [crypto.randomUUID(), id, 50 - i],
        );
      }
      await age(id, 0);
      await db.query(`UPDATE email_verifications SET created_at = created_at - interval '1 minute' WHERE user_id = $1 AND NOT is_resend`, [id]);
      const r = await api("POST", "/v1/register/resend", { body: { user_id: id } });
      assert.equal(r.status, 429);
      assert.equal(r.body.code, "TOO_MANY_ATTEMPTS");
      assert.ok(r.body.retry_after_seconds > 0);
    });

    test("404 USER_NOT_FOUND, 409 EMAIL_ALREADY_VERIFIED, 422 VALIDATION_ERROR", async () => {
      assert.equal((await api("POST", "/v1/register/resend", { body: { user_id: "be12_nobody" } })).body.code, "USER_NOT_FOUND");
      assert.equal((await api("POST", "/v1/register/resend", { body: { user_id: created.userId } })).body.code, "EMAIL_ALREADY_VERIFIED");
      const r = await api("POST", "/v1/register/resend", { body: {} });
      assert.equal(r.status, 422);
      assert.equal(r.body.code, "VALIDATION_ERROR");
    });
  });
});
