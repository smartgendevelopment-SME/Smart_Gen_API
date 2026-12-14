/**
 * BE-03 forgot password and BE-04 reset password (plus the legacy /auth/reset-password).
 * Every response is checked against docs/api/auth.yaml.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { addBe12User, api, emailOf, issueResetToken, PASSWORD, refreshCookie, resetLogin, startApp, stopApp } from "./harness";

const USER = "be12_pr_user";
const LEGACY = "be12_pr_legacy";
const NEW_PASSWORD = "Brand!New#Pass1";
const ip = (n: number) => ({ "x-forwarded-for": `198.18.0.${n}` });

before(async () => {
  await startApp();
  await addBe12User(USER);
  await addBe12User(LEGACY);
});
after(stopApp);

describe("POST /v1/auth/forgot-password (BE-03)", () => {
  test("200 with the same body for a known and an unknown email", async () => {
    const known = await api("POST", "/v1/auth/forgot-password", { body: { email: emailOf(USER) }, headers: ip(1) });
    const unknown = await api("POST", "/v1/auth/forgot-password", { body: { email: "nobody@be12.test" }, headers: ip(2) });
    assert.equal(known.status, 200);
    assert.deepEqual(known.body, unknown.body);
    assert.equal(known.body.cooldown_seconds, 45);
  });

  test("429 TOO_MANY_REQUESTS with Retry-After inside the 45 s cooldown", async () => {
    const r = await api("POST", "/v1/auth/forgot-password", { body: { email: emailOf(USER) }, headers: ip(3) });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, "TOO_MANY_REQUESTS");
    assert.ok(r.body.retry_after_seconds >= 1 && r.body.retry_after_seconds <= 45);
    assert.equal(r.headers.get("retry-after"), String(r.body.retry_after_seconds));
  });

  test("400 VALIDATION_ERROR without an email", async () => {
    const r = await api("POST", "/v1/auth/forgot-password", { body: {}, headers: ip(4) });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "VALIDATION_ERROR");
  });
});

describe("GET /v1/auth/reset/validate (BE-04)", () => {
  test("200 with the masked email for a usable link", async () => {
    const token = await issueResetToken(USER);
    const r = await api("GET", `/v1/auth/reset/validate?token=${encodeURIComponent(token)}`);
    assert.equal(r.status, 200);
    assert.ok(!r.body.email_masked.includes(USER), "email is masked");
    assert.match(r.body.email_masked, /\*/);
  });

  test("410 LINK_EXPIRED for an expired, unknown or missing token", async () => {
    const expired = await issueResetToken(USER, { expired: true });
    for (const q of [`?token=${expired}`, "?token=unknown", ""]) {
      const r = await api("GET", `/v1/auth/reset/validate${q}`);
      assert.equal(r.status, 410, q);
      assert.equal(r.body.code, "LINK_EXPIRED");
    }
  });
});

describe("POST /v1/auth/reset (BE-04)", () => {
  test("400 VALIDATION_ERROR when a field is missing", async () => {
    const r = await api("POST", "/v1/auth/reset", { body: { token: "x" } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "VALIDATION_ERROR");
  });

  test("410 LINK_EXPIRED for an expired link", async () => {
    const r = await api("POST", "/v1/auth/reset", { body: { token: await issueResetToken(USER, { expired: true }), new_password: NEW_PASSWORD } });
    assert.equal(r.status, 410);
    assert.equal(r.body.code, "LINK_EXPIRED");
  });

  test("422 PASSWORD_POLICY lists the failed rules and keeps the link usable; 422 PASSWORD_REUSED for the current password", async () => {
    const token = await issueResetToken(USER);
    const weak = await api("POST", "/v1/auth/reset", { body: { token, new_password: "short" } });
    assert.equal(weak.status, 422);
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    assert.deepEqual([...weak.body.failed_rules].sort(), ["min_length", "number", "special", "uppercase"]);
    const reused = await api("POST", "/v1/auth/reset", { body: { token, new_password: PASSWORD } });
    assert.equal(reused.status, 422);
    assert.equal(reused.body.code, "PASSWORD_REUSED");
    assert.equal((await api("GET", `/v1/auth/reset/validate?token=${token}`)).status, 200, "link not burned");
  });

  test("204: password changed, link burned, every session signed out, cookie cleared", async () => {
    await resetLogin(emailOf(USER));
    const session = await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(USER), password: PASSWORD } });
    const cookie = refreshCookie(session);
    await new Promise((r) => setTimeout(r, 1100)); // tokens have 1-second precision

    const token = await issueResetToken(USER);
    const r = await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } });
    assert.equal(r.status, 204);
    assert.ok(r.cookies.some((c) => /^refresh_token=;/.test(c)), "cookie cleared");

    assert.equal((await api("POST", "/v1/auth/reset", { body: { token, new_password: "Other!Pass#9" } })).status, 410, "link burned");
    const me = await api("GET", "/v1/auth/me", { token: session.body.session.access_token });
    assert.equal(me.body.code, "SESSION_REVOKED");
    assert.equal((await api("POST", "/v1/auth/refresh", { cookie })).body.code, "SESSION_EXPIRED");
    assert.equal((await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(USER), password: NEW_PASSWORD } })).status, 200);
  });
});

describe("POST /v1/auth/reset-password (legacy)", () => {
  test("200, 400 VALIDATION_ERROR, 410 LINK_EXPIRED, 422 PASSWORD_POLICY and PASSWORD_REUSED", async () => {
    const missing = await api("POST", "/v1/auth/reset-password", { body: { token: "x" } });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, "VALIDATION_ERROR");

    const expired = await api("POST", "/v1/auth/reset-password", { body: { token: await issueResetToken(LEGACY, { expired: true }), password: NEW_PASSWORD } });
    assert.equal(expired.body.code, "LINK_EXPIRED");

    const token = await issueResetToken(LEGACY);
    assert.equal((await api("POST", "/v1/auth/reset-password", { body: { token, password: "weak" } })).body.code, "PASSWORD_POLICY");
    assert.equal((await api("POST", "/v1/auth/reset-password", { body: { token, password: PASSWORD } })).body.code, "PASSWORD_REUSED");
    const ok = await api("POST", "/v1/auth/reset-password", { body: { token, password: NEW_PASSWORD } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
  });
});
