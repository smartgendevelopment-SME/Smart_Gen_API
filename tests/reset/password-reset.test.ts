/**
 * BE-03 / BE-04 integration tests (PR #6 review): forgot password -> validate link -> reset, against
 * the real Express app and a disposable database (TEST_DATABASE_URL, see tests/setup.ts).
 *
 * Everything this suite creates uses ids starting with `be04t_` and emails at `@be04.test`, and is
 * removed before and after the run. Emails are not sent: the SMTP transporter is replaced by a
 * recorder, so the reset link can be read from the "sent" email like a user would.
 *
 * Expiry is evaluated with the database clock, so the boundary tests set "expiresAt" in SQL.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import bcrypt from "bcrypt";
import type { Server } from "http";
import type { AddressInfo } from "net";

const PASSWORD = "Old#Passw0rd!";
const NEW_PASSWORD = "New#Passw0rd!";
const TENANT = "be04t_tenant";
const SHOP = "be04t_shop";
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;
let jwt: typeof import("@/utils/jwt.util");
const sent: Array<{ to: string; subject: string; html: string }> = [];

type Res = { status: number; body: any; headers: Headers; cookies: string[] };

async function api(method: string, path: string, opts: { body?: unknown; token?: string; cookie?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers, cookies: res.headers.getSetCookie() };
}

const emailOf = (id: string) => `${id}@be04.test`;

async function addUser(id: string, opts: { status?: string; active?: boolean; role?: string; password?: string } = {}) {
  await prisma.user.create({
    data: {
      id,
      tenantId: TENANT,
      shopId: SHOP,
      fullName: id,
      email: emailOf(id),
      password: await bcrypt.hash(opts.password ?? PASSWORD, 4),
      role: (opts.role ?? "TECHNICIAN") as any,
      status: (opts.status ?? "APPROVED") as any,
      isActive: opts.active ?? true,
      isEmailVerified: true,
    },
  });
  return { id, email: emailOf(id) };
}

/** A usable reset token for the user, with its expiry set by the database clock. */
async function addToken(userId: string, expiresInSeconds = 30 * 60): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  const { hashResetToken } = await import("@/services/auth/passwordReset.service");
  await prisma.$executeRawUnsafe(
    `INSERT INTO "PasswordResetToken" (id, "userId", "tokenHash", "expiresAt", "createdAt")
     VALUES ($1, $2, $3, ${NOW_UTC} + ($4::int * interval '1 second'), ${NOW_UTC})`,
    crypto.randomUUID(),
    userId,
    hashResetToken(token),
    expiresInSeconds,
  );
  return token;
}

async function signIn(email: string, password = PASSWORD) {
  const r = await api("POST", "/v1/auth/sign-in", { body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cookie = r.cookies.find((c) => c.startsWith("refresh_token="))!.split(";")[0];
  return { access: r.body.session.access_token as string, cookie };
}

async function waitFor<T>(fn: () => Promise<T | undefined | null>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function purge() {
  const users = await prisma.user.findMany({
    where: { OR: [{ id: { startsWith: "be04t_" } }, { email: { endsWith: "@be04.test" } }] },
    select: { id: true, email: true },
  });
  const ids = users.map((u) => u.id);
  const { hashEmail } = await import("@/services/auth/loginAttempt.service");
  const hashes = [...users.map((u) => hashEmail(u.email!)), hashEmail("nobody@be04.test")];
  await prisma.authAuditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { emailHash: { in: hashes } }] } });
  await prisma.loginAttempt.deleteMany({ where: { emailHash: { in: hashes } } });
  await prisma.$executeRawUnsafe(`DELETE FROM password_reset_requests WHERE email_hash = ANY ($1)`, hashes);
  await prisma.emailLog.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.shop.deleteMany({ where: { id: SHOP } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
}

before(async () => {
  process.env.SIGN_IN_IP_LIMIT = "100000";
  process.env.RESET_IP_LIMIT = "100000";
  ({ prisma } = await import("@/db/prisma"));
  jwt = await import("@/utils/jwt.util");
  const { transporter } = await import("@/config/email.config");
  (transporter as any).sendMail = async (mail: { to: string; subject: string; html: string }) => {
    sent.push({ to: mail.to, subject: mail.subject, html: mail.html });
    return { messageId: "test" };
  };
  await purge();
  await prisma.tenant.create({ data: { id: TENANT, name: "BE04 test" } });
  await prisma.shop.create({ data: { id: SHOP, tenantId: TENANT, shopCode: "BE04T1", name: "BE04 test shop" } as any });

  const app = (await import("@/app")).default;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await purge();
  await prisma.$disconnect();
});

beforeEach(() => {
  sent.length = 0;
});

describe("forgot password -> email link", () => {
  test("the emailed link uses FRONTEND_URL and its expiry is set by the database clock (30 min)", async () => {
    const u = await addUser("be04t_link");
    const r = await api("POST", "/v1/auth/forgot-password", { body: { email: u.email } });
    assert.equal(r.status, 200);
    const mail = await waitFor(async () => sent.find((m) => m.to === u.email));
    const { env } = await import("@/config/env");
    const link = mail.html.match(/href="([^"]+)"/)![1];
    assert.ok(link.startsWith(`${env.FRONTEND_URL}/auth/reset-password?token=`), link);
    assert.ok(!mail.subject.includes(new URL(link).searchParams.get("token")!), "no token in the subject");
    const rows = await prisma.$queryRawUnsafe<Array<{ minutes: number }>>(
      `SELECT EXTRACT(EPOCH FROM ("expiresAt" - "createdAt")) / 60 AS minutes FROM "PasswordResetToken" WHERE "userId" = $1`,
      u.id,
    );
    assert.equal(Number(rows[0].minutes), 30);
    // the link from the email validates
    const token = new URL(link).searchParams.get("token")!;
    const v = await api("GET", `/v1/auth/reset/validate?token=${encodeURIComponent(token)}`);
    assert.equal(v.status, 200);
  });

  test("an approved but inactive account gets no email", async () => {
    const u = await addUser("be04t_inactive", { active: false });
    const r = await api("POST", "/v1/auth/forgot-password", { body: { email: u.email } });
    assert.equal(r.status, 200, "same answer as for any email");
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(sent.filter((m) => m.to === u.email).length, 0);
    assert.equal(await prisma.passwordResetToken.count({ where: { userId: u.id } }), 0);
  });
});

describe("forgot password limits (PR #7 review)", () => {
  test("the cooldown gives the same answers for an unknown email as for a known one", async () => {
    const u = await addUser("be04t_cool");
    const unknown = "nobody@be04.test";
    const k1 = await api("POST", "/v1/auth/forgot-password", { body: { email: u.email } });
    const n1 = await api("POST", "/v1/auth/forgot-password", { body: { email: unknown } });
    assert.equal(k1.status, 200);
    assert.equal(n1.status, 200);
    assert.deepEqual(n1.body, k1.body, "first request: same body");

    const k2 = await api("POST", "/v1/auth/forgot-password", { body: { email: u.email } });
    const n2 = await api("POST", "/v1/auth/forgot-password", { body: { email: unknown } });
    assert.equal(k2.status, 429);
    assert.equal(n2.status, 429, "an unknown email is limited too, so the 429 reveals nothing");
    assert.equal(n2.body.code, k2.body.code);
    assert.deepEqual(Object.keys(n2.body).sort(), Object.keys(k2.body).sort());
    assert.ok(Number(k2.headers.get("retry-after")) > 0);
    assert.ok(Number(n2.headers.get("retry-after")) > 0);
  });
});

describe("audit IP (PR #7 review)", () => {
  test("audit rows store the client's real IPv6 address; lockout counters use the /56 key", async () => {
    const u = await addUser("be04t_ipv6");
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://[::1]:${port}/api/v1/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: u.email, password: "Wrong#Passw0rd!" }),
    });
    assert.equal(res.status, 401);
    const { hashEmail } = await import("@/services/auth/loginAttempt.service");
    const audit = await prisma.authAuditLog.findFirst({ where: { userId: u.id, event: "LOGIN_FAILED" } });
    assert.equal(audit?.ip, "::1", "the real address, not ::/56");
    const attempt = await prisma.loginAttempt.findFirst({ where: { emailHash: hashEmail(u.email) } });
    assert.equal(attempt?.ip, "::/56", "the counter is keyed by the /56 prefix");
  });
});

describe("GET /auth/reset/validate", () => {
  test("200 { email_masked } for a usable link", async () => {
    const u = await addUser("be04t_validate");
    const token = await addToken(u.id);
    const r = await api("GET", `/v1/auth/reset/validate?token=${token}`);
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body), ["email_masked"]);
    assert.match(r.body.email_masked, /^b\*+e@be04\.test$/);
  });

  test("410 LINK_EXPIRED for an unknown, a used, a missing and a repeated token", async () => {
    const u = await addUser("be04t_validate_bad");
    const used = await addToken(u.id);
    await prisma.$executeRawUnsafe(`UPDATE "PasswordResetToken" SET "usedAt" = ${NOW_UTC} WHERE "userId" = $1`, u.id);
    for (const q of [`?token=${crypto.randomBytes(32).toString("base64url")}`, `?token=${used}`, "", "?token=a&token=b"]) {
      const r = await api("GET", `/v1/auth/reset/validate${q}`);
      assert.equal(r.status, 410, q);
      assert.equal(r.body.code, "LINK_EXPIRED");
    }
  });
});

describe("POST /auth/reset", () => {
  test("204, then the same link returns 410 (single use)", async () => {
    const u = await addUser("be04t_reuse");
    const token = await addToken(u.id);
    const ok = await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } });
    assert.equal(ok.status, 204);
    const again = await api("POST", "/v1/auth/reset", { body: { token, new_password: "Other#Passw0rd!" } });
    assert.equal(again.status, 410);
    assert.equal(again.body.code, "LINK_EXPIRED");
  });

  test("expiry boundary: 1 s before expiry works, 1 s after returns 410", async () => {
    const u = await addUser("be04t_expiry");
    const late = await addToken(u.id, -1); // issued 30:01 ago
    const r1 = await api("POST", "/v1/auth/reset", { body: { token: late, new_password: NEW_PASSWORD } });
    assert.equal(r1.status, 410);
    const justInTime = await addToken(u.id, 2); // issued 29:58 ago
    const r2 = await api("POST", "/v1/auth/reset", { body: { token: justInTime, new_password: NEW_PASSWORD } });
    assert.equal(r2.status, 204);
  });

  test("two parallel submits with the same token: exactly one succeeds", async () => {
    const u = await addUser("be04t_parallel");
    const token = await addToken(u.id);
    const results = await Promise.all([
      api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } }),
      api("POST", "/v1/auth/reset", { body: { token, new_password: "Other#Passw0rd!" } }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [204, 410]);
  });

  test("422 PASSWORD_POLICY with failed_rules; the token is not burnt", async () => {
    const u = await addUser("be04t_policy");
    const token = await addToken(u.id);
    const r = await api("POST", "/v1/auth/reset", { body: { token, new_password: "short" } });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "PASSWORD_POLICY");
    assert.deepEqual(r.body.failed_rules.sort(), ["min_length", "number", "special", "uppercase"]);
    const long = await api("POST", "/v1/auth/reset", { body: { token, new_password: "Aa1!" + "x".repeat(70) } });
    assert.deepEqual(long.body.failed_rules, ["max_length"]);
    const ok = await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } });
    assert.equal(ok.status, 204, "still usable after a policy failure");
  });

  test("422 PASSWORD_REUSED for the current password; the token is not burnt", async () => {
    const u = await addUser("be04t_reused");
    const token = await addToken(u.id);
    const r = await api("POST", "/v1/auth/reset", { body: { token, new_password: PASSWORD } });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "PASSWORD_REUSED");
    assert.equal((await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } })).status, 204);
  });

  test("422 VALIDATION_ERROR for missing or wrongly typed fields", async () => {
    for (const body of [{}, { token: 123, new_password: NEW_PASSWORD }, { token: "x", new_password: ["a"] }]) {
      const r = await api("POST", "/v1/auth/reset", { body });
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.equal(r.body.code, "VALIDATION_ERROR");
    }
  });

  test("sign out everywhere: old access token -> SESSION_REVOKED, refresh token revoked, a new sign-in works at once", async () => {
    const u = await addUser("be04t_sessions");
    const before = await signIn(u.email);
    assert.equal((await api("GET", "/v1/auth/me", { token: before.access })).status, 200);

    const token = await addToken(u.id);
    assert.equal((await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } })).status, 204);

    const me = await api("GET", "/v1/auth/me", { token: before.access });
    assert.equal(me.status, 401);
    assert.equal(me.body.code, "SESSION_REVOKED");
    const refresh = await api("POST", "/v1/auth/refresh", { cookie: before.cookie });
    assert.equal(refresh.status, 401);
    assert.equal(await prisma.refreshToken.count({ where: { userId: u.id, revokedAt: null } }), 0);

    // Same second as the reset: still accepted (millisecond cutoff).
    const after = await signIn(u.email, NEW_PASSWORD);
    assert.equal((await api("GET", "/v1/auth/me", { token: after.access })).status, 200);
  });

  test("a registration token issued before the reset stops working", async () => {
    const u = await addUser("be04t_regtoken", { status: "REGISTERED" });
    const old = jwt.signRegistrationToken(u.id);
    assert.notEqual((await api("GET", "/v1/register/status", { token: old })).status, 401);
    const token = await addToken(u.id);
    assert.equal((await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } })).status, 204);
    assert.equal((await api("GET", "/v1/register/status", { token: old })).status, 401);
    const fresh = jwt.signRegistrationToken(u.id);
    assert.notEqual((await api("GET", "/v1/register/status", { token: fresh })).status, 401);
  });

  test("a sign-in lockout is lifted by the reset", async () => {
    const u = await addUser("be04t_lockout");
    for (let i = 0; i < 6; i++) await api("POST", "/v1/auth/sign-in", { body: { email: u.email, password: "Wrong#Pass1" } });
    const locked = await api("POST", "/v1/auth/sign-in", { body: { email: u.email, password: PASSWORD } });
    assert.equal(locked.status, 429);
    const token = await addToken(u.id);
    assert.equal((await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } })).status, 204);
    await signIn(u.email, NEW_PASSWORD);
  });

  test("a disabled account can't use a link it was sent earlier (410)", async () => {
    const u = await addUser("be04t_disabled");
    const token = await addToken(u.id);
    await prisma.user.update({ where: { id: u.id }, data: { status: "DISABLED" as any, isActive: false } });
    const r = await api("POST", "/v1/auth/reset", { body: { token, new_password: NEW_PASSWORD } });
    assert.equal(r.status, 410);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    assert.ok(await bcrypt.compare(PASSWORD, user.password), "password unchanged");
  });

  test("history: the last passwords can't be reused, and a password-changed email is sent", async () => {
    const u = await addUser("be04t_history");
    const passwords = ["Second#Pass1", "Third#Pass1"];
    for (const p of passwords) {
      assert.equal((await api("POST", "/v1/auth/reset", { body: { token: await addToken(u.id), new_password: p } })).status, 204);
    }
    const r = await api("POST", "/v1/auth/reset", { body: { token: await addToken(u.id), new_password: PASSWORD } });
    assert.equal(r.body.code, "PASSWORD_REUSED", "the original password is still in history");
    await waitFor(async () => sent.find((m) => m.to === u.email && /changed/i.test(m.subject)));
  });
});

describe("legacy POST /auth/reset-password", () => {
  test("uses the same rules: policy, single use, 200 with the old shape", async () => {
    const u = await addUser("be04t_legacy");
    const token = await addToken(u.id);
    const weak = await api("POST", "/v1/auth/reset-password", { body: { token, password: "weakpassword" } });
    assert.equal(weak.status, 422);
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    const ok = await api("POST", "/v1/auth/reset-password", { body: { token, password: NEW_PASSWORD } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal((await api("POST", "/v1/auth/reset-password", { body: { token, password: "Other#Passw0rd!" } })).status, 410);
  });
});

describe("other places that set a password", () => {
  test("PATCH /auth/me: current password required and checked, policy applied, sessions revoked", async () => {
    const u = await addUser("be04t_me");
    const s = await signIn(u.email);
    const missing = await api("PATCH", "/v1/auth/me", { token: s.access, body: { password: NEW_PASSWORD } });
    assert.equal(missing.status, 422);
    assert.equal(missing.body.code, "CURRENT_PASSWORD_REQUIRED");
    const wrong = await api("PATCH", "/v1/auth/me", { token: s.access, body: { password: NEW_PASSWORD, current_password: "Nope#Pass1" } });
    assert.equal(wrong.body.code, "CURRENT_PASSWORD_INCORRECT");
    const weak = await api("PATCH", "/v1/auth/me", { token: s.access, body: { password: "weak", current_password: PASSWORD } });
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    const same = await api("PATCH", "/v1/auth/me", { token: s.access, body: { password: PASSWORD, current_password: PASSWORD } });
    assert.equal(same.body.code, "PASSWORD_REUSED");

    const ok = await api("PATCH", "/v1/auth/me", { token: s.access, body: { password: NEW_PASSWORD, current_password: PASSWORD } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.sessions_revoked, true);
    assert.equal((await api("GET", "/v1/auth/me", { token: s.access })).body.code, "SESSION_REVOKED");
    await signIn(u.email, NEW_PASSWORD);

    // a name-only change doesn't sign anyone out
    const s2 = await signIn(u.email, NEW_PASSWORD);
    const name = await api("PATCH", "/v1/auth/me", { token: s2.access, body: { fullName: "New Name" } });
    assert.equal(name.body.sessions_revoked, false);
    assert.equal((await api("GET", "/v1/auth/me", { token: s2.access })).status, 200);
  });

  test("an admin setting a staff member's password under RLS: history kept, the staff member signed out", async () => {
    const admin = await addUser("be04t_staffadmin", { role: "ADMIN" });
    const staff = await addUser("be04t_staffpw");
    const a = await signIn(admin.email);
    const st = await signIn(staff.email);

    const weak = await api("PUT", `/v1/staff/${staff.id}`, { token: a.access, body: { password: "weakpassword" } });
    assert.equal(weak.status, 422);
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    const ok = await api("PUT", `/v1/staff/${staff.id}`, { token: a.access, body: { password: NEW_PASSWORD } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await api("GET", "/v1/auth/me", { token: st.access })).body.code, "SESSION_REVOKED");
    assert.equal(await prisma.refreshToken.count({ where: { userId: staff.id, revokedAt: null } }), 0);
    const history = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM password_history WHERE user_id = $1`,
      staff.id,
    );
    assert.equal(history[0].n, 1, "the old password went to password_history");
    await signIn(staff.email, NEW_PASSWORD);
  });

  test("an admin creating staff gets 422 PASSWORD_POLICY for a weak password; emails are stored lowercase", async () => {
    const admin = await addUser("be04t_admin", { role: "ADMIN" });
    const { access } = await signIn(admin.email);
    const weak = await api("POST", "/v1/staff", { token: access, body: { name: "Tech", email: "be04t_staff@be04.test", password: "password1", role: "TECHNICIAN" } });
    assert.equal(weak.status, 422);
    assert.equal(weak.body.code, "PASSWORD_POLICY");
    assert.ok(weak.body.failed_rules.includes("uppercase"));
    const ok = await api("POST", "/v1/staff", { token: access, body: { name: "Tech", email: "BE04T_Staff@BE04.test", password: NEW_PASSWORD, role: "TECHNICIAN" } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.ok(await prisma.user.findFirst({ where: { email: "be04t_staff@be04.test" } }), "stored lowercase");
  });
});

describe("access tokens follow the account state", () => {
  test("a token stops working once the account is disabled", async () => {
    const u = await addUser("be04t_state");
    const { access } = await signIn(u.email);
    await prisma.user.update({ where: { id: u.id }, data: { status: "DISABLED" as any, isActive: false } });
    const r = await api("GET", "/v1/auth/me", { token: access });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "ACCOUNT_DISABLED");
  });
});

describe("email log", () => {
  test("a failing email_logs insert after a successful send does not send the email again", async () => {
    const u = await addUser("be04t_emaillog");
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION be04t_fail_email_log() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'email log unavailable'; END; $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER be04t_fail_email_log BEFORE INSERT ON "EmailLog" FOR EACH ROW EXECUTE FUNCTION be04t_fail_email_log()`);
    try {
      const { sendPasswordChangedEmail } = await import("@/services/email/email.service");
      await sendPasswordChangedEmail(u.id, u.email, "Name");
      assert.equal(sent.filter((m) => m.to === u.email).length, 1);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS be04t_fail_email_log ON "EmailLog"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS be04t_fail_email_log()`);
    }
  });
});

describe("rate limit", () => {
  test("the reset endpoints are limited per IP (429 TOO_MANY_REQUESTS with Retry-After)", async () => {
    process.env.RESET_IP_LIMIT = "3";
    try {
      let last: Res | undefined;
      for (let i = 0; i < 40 && last?.status !== 429; i++) last = await api("GET", "/v1/auth/reset/validate?token=x");
      assert.equal(last!.status, 429);
      assert.equal(last!.body.code, "TOO_MANY_REQUESTS");
      assert.ok(Number(last!.headers.get("retry-after")) > 0);
    } finally {
      process.env.RESET_IP_LIMIT = "100000";
    }
  });
});
