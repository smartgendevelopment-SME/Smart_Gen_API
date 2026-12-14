/**
 * BE-02 sign in, plus the session endpoints the sign-in screen depends on (refresh, logout, me)
 * and the legacy /auth/login. Every response is checked against docs/api/auth.yaml.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { shopId } from "../rls/fixtures";
import { accessToken, addBe12User, api, db, emailOf, PASSWORD, refreshCookie, resetLogin, startApp, stopApp } from "./harness";

const OK = "be12_si_ok";
const OWNER = "be12_si_owner";

before(async () => {
  await startApp();
  await addBe12User(OK, { role: "TECHNICIAN" });
  await addBe12User(OWNER, { role: "ADMIN" });
  await db.query(`UPDATE "User" SET "isSuperAdmin" = true WHERE id = $1`, [OWNER]);
});
after(stopApp);

const signIn = (email: string, password = PASSWORD, extra: Record<string, unknown> = {}) =>
  api("POST", "/v1/auth/sign-in", { body: { email, password, ...extra } });

describe("POST /v1/auth/sign-in (BE-02)", () => {
  test("200: session, user, role and branches; refresh token only in an httpOnly cookie", async () => {
    const r = await signIn(emailOf(OK));
    assert.equal(r.status, 200);
    assert.equal(r.body.user.id, OK);
    assert.equal(r.body.role, "TECHNICIAN");
    assert.deepEqual(r.body.branches.map((b: any) => b.id), [shopId("a")]);
    assert.ok(r.body.session.expires_at > Date.now() / 1000);
    assert.equal(r.body.refreshToken, undefined, "refresh token is not in the body");
    const cookie = r.cookies.find((c) => c.startsWith("refresh_token="))!;
    assert.match(cookie, /HttpOnly/i);
  });

  test("200: the company owner gets every branch of the company", async () => {
    const r = await signIn(emailOf(OWNER));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.branches.map((b: any) => b.id).sort(), [shopId("a"), shopId("b"), shopId("c")]);
  });

  test("400 VALIDATION_ERROR when the password is missing", async () => {
    const r = await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(OK) } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "VALIDATION_ERROR");
  });

  test("401 INVALID_CREDENTIALS: the same answer for an unknown email and a wrong password", async () => {
    const unknown = await signIn("nobody@be12.test", "whatever");
    const wrong = await signIn(emailOf(OK), "Wrong!Pass1");
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(unknown.body.code, "INVALID_CREDENTIALS");
    assert.deepEqual(unknown.body, wrong.body);
    await resetLogin(emailOf(OK));
  });

  for (const [status, code, extra] of [
    ["REGISTERED", "REGISTRATION_INCOMPLETE", { tenant: null, shop: null, active: false }],
    ["PENDING", "ACCOUNT_PENDING", { active: false }],
    ["REJECTED", "ACCOUNT_REJECTED", { active: false }],
  ] as const) {
    test(`403 ${code} with a registration token for a ${status} account`, async () => {
      const id = `be12_si_${status.toLowerCase()}`;
      await addBe12User(id, { status, ...extra });
      const r = await signIn(emailOf(id));
      assert.equal(r.status, 403);
      assert.equal(r.body.code, code);
      assert.equal(r.body.registration_token_expires_in, 3600);
      assert.equal(jwtSub(r.body.registration_token), id);
      // The registration token is not an access token.
      assert.equal((await api("GET", "/v1/auth/me", { token: r.body.registration_token })).status, 401);
    });
  }

  test("403 ACCOUNT_DISABLED without a registration token", async () => {
    await addBe12User("be12_si_disabled", { status: "DISABLED", active: false });
    const r = await signIn(emailOf("be12_si_disabled"));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "ACCOUNT_DISABLED");
    assert.equal(r.body.registration_token, undefined);
  });

  test("403 EMAIL_NOT_VERIFIED for a BE-05 sign-up that has not entered its code", async () => {
    await addBe12User("be12_si_unverified", { status: "UNVERIFIED", tenant: null, shop: null, active: false, verified: false });
    const r = await signIn(emailOf("be12_si_unverified"));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "EMAIL_NOT_VERIFIED");
  });

  test("account state is only revealed with the right password", async () => {
    const r = await signIn(emailOf("be12_si_disabled"), "Wrong!Pass1");
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "INVALID_CREDENTIALS");
    await resetLogin(emailOf("be12_si_disabled"));
  });

  test("429 TOO_MANY_ATTEMPTS with Retry-After after 5 failures, even with the right password", async () => {
    await addBe12User("be12_si_lock");
    for (let i = 0; i < 5; i++) assert.equal((await signIn(emailOf("be12_si_lock"), `Wrong!${i}`)).status, 401);
    const r = await signIn(emailOf("be12_si_lock"));
    assert.equal(r.status, 429);
    assert.equal(r.body.code, "TOO_MANY_ATTEMPTS");
    assert.ok(r.body.retry_after_seconds > 0 && r.body.retry_after_seconds <= 900);
    assert.equal(r.headers.get("retry-after"), String(r.body.retry_after_seconds));
  });
});

function jwtSub(token: string): string {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
}

describe("POST /v1/auth/refresh", () => {
  test("200 with the cookie: new access token, rotated cookie; the old cookie stops working (401 SESSION_EXPIRED)", async () => {
    await resetLogin(emailOf(OK));
    const first = await signIn(emailOf(OK));
    const cookie = refreshCookie(first);
    const r = await api("POST", "/v1/auth/refresh", { cookie });
    assert.equal(r.status, 200);
    assert.ok(r.body.data.tokens.accessToken);
    assert.equal(r.body.data.tokens.refreshToken, undefined, "cookie clients never see the refresh token");
    assert.notEqual(refreshCookie(r), cookie);
    assert.equal(r.body.data.user.id, OK);

    const again = await api("POST", "/v1/auth/refresh", { cookie });
    assert.equal(again.status, 401);
    assert.equal(again.body.code, "SESSION_EXPIRED");
  });

  test("200 with refreshToken in the body (legacy clients) returns the new refresh token in the body", async () => {
    const login = await api("POST", "/v1/auth/login", { body: { email: emailOf(OK), password: PASSWORD } });
    const r = await api("POST", "/v1/auth/refresh", { body: { refreshToken: login.body.refreshToken } });
    assert.equal(r.status, 200);
    assert.ok(r.body.data.tokens.refreshToken);
  });

  test("400 VALIDATION_ERROR without a token; 401 SESSION_EXPIRED for garbage", async () => {
    const none = await api("POST", "/v1/auth/refresh");
    assert.equal(none.status, 400);
    assert.equal(none.body.code, "VALIDATION_ERROR");
    const bad = await api("POST", "/v1/auth/refresh", { body: { refreshToken: "not-a-token" } });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.code, "SESSION_EXPIRED");
  });

  test("403 EMAIL_NOT_VERIFIED when the account went back to unverified", async () => {
    await addBe12User("be12_si_refresh_unv");
    const cookie = refreshCookie(await signIn(emailOf("be12_si_refresh_unv")));
    await db.query(`UPDATE "User" SET status = 'UNVERIFIED' WHERE id = $1`, ["be12_si_refresh_unv"]);
    const r = await api("POST", "/v1/auth/refresh", { cookie });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "EMAIL_NOT_VERIFIED");
  });
});

describe("POST /v1/auth/logout", () => {
  test("200 revokes the refresh token and clears the cookie", async () => {
    const cookie = refreshCookie(await signIn(emailOf(OK)));
    const r = await api("POST", "/v1/auth/logout", { cookie });
    assert.equal(r.status, 200);
    assert.ok(r.cookies.some((c) => /^refresh_token=;/.test(c)), "cookie cleared");
    assert.equal((await api("POST", "/v1/auth/refresh", { cookie })).body.code, "SESSION_EXPIRED");
  });

  test("200 for an invalid token too (idempotent); 400 VALIDATION_ERROR without one", async () => {
    assert.equal((await api("POST", "/v1/auth/logout", { body: { refreshToken: "nope" } })).status, 200);
    const r = await api("POST", "/v1/auth/logout");
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "VALIDATION_ERROR");
  });
});

describe("GET /v1/auth/me", () => {
  test("200 with the access token from sign-in", async () => {
    const s = await signIn(emailOf(OK));
    const r = await api("GET", "/v1/auth/me", { token: s.body.session.access_token });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.id, OK);
    assert.equal(r.body.data.shopId, shopId("a"));
  });

  test("401 UNAUTHORIZED without a token or with a bad one", async () => {
    for (const token of [undefined, "garbage"]) {
      const r = await api("GET", "/v1/auth/me", { token });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "UNAUTHORIZED");
    }
  });

  test("401 SESSION_REVOKED for a token issued before a password reset", async () => {
    await addBe12User("be12_si_revoked");
    const token = accessToken({ id: "be12_si_revoked", tenant: "rlst_t1", branch: "a", role: "TECHNICIAN" });
    await db.query(`UPDATE "User" SET "sessionsValidAfter" = (now() AT TIME ZONE 'UTC') + interval '1 minute' WHERE id = $1`, ["be12_si_revoked"]);
    const r = await api("GET", "/v1/auth/me", { token });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "SESSION_REVOKED");
  });
});

describe("POST /v1/auth/login (legacy)", () => {
  test("200 returns both tokens in the body", async () => {
    const r = await api("POST", "/v1/auth/login", { body: { email: emailOf(OK), password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.ok(r.body.accessToken && r.body.refreshToken);
    assert.equal(r.body.user.id, OK);
  });

  test("400 VALIDATION_ERROR, 401 INVALID_CREDENTIALS, 403 EMAIL_NOT_VERIFIED", async () => {
    const missing = await api("POST", "/v1/auth/login", { body: { email: emailOf(OK) } });
    assert.equal(missing.body.code, "VALIDATION_ERROR");
    const wrong = await api("POST", "/v1/auth/login", { body: { email: emailOf(OK), password: "Wrong!1" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, "INVALID_CREDENTIALS");
    const unverified = await api("POST", "/v1/auth/login", { body: { email: emailOf("be12_si_unverified"), password: PASSWORD } });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.body.code, "EMAIL_NOT_VERIFIED");
  });
});
