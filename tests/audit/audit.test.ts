/**
 * BE-10 audit log for auth events, end to end through the real Express app:
 *  - every listed event is written exactly once, with actor, action, target, branch, time and the
 *    client IP taken from X-Forwarded-For (through the trusted proxy);
 *  - no password, token, code or email ever lands in a row;
 *  - GET /admin/audit-logs is read-only, admin only, by branch.
 *
 * Uses the BE-09 fixtures: company T1 with branches a/b/c, company T2 with branch x.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import bcrypt from "bcrypt";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import { addUser, branchActor, cleanup, OWNER_T1, purgeAudit, seed, shopId, T1, testDatabaseUrl, type Actor } from "../rls/fixtures";

const PASSWORD = "Audit!Pass#2026";
const NEW_PASSWORD = "Fresh!Pass#2027";
const SIGNER = "rlsau_signer"; // TECHNICIAN at branch a, with a real password
const SIGNER_EMAIL = `${SIGNER}@rls.test`;
const APPLICANT_OK = "rlsau_applicant_ok";
const APPLICANT_NO = "rlsau_applicant_no";
const UNVERIFIED = "rlsau_unverified";

const ADMIN_A = branchActor("a", "ADMIN");
const TECH_A = branchActor("a", "TECHNICIAN");
const MGR_A = branchActor("a", "MANAGER");
const DESK_A = branchActor("a", "FRONT_DESK");

const db = new Client({ connectionString: testDatabaseUrl() });
let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;
let signAccessToken: typeof import("@/utils/jwt.util").signAccessToken;
let signRegistrationToken: typeof import("@/utils/jwt.util").signRegistrationToken;
let hashEmail: typeof import("@/services/auth/loginAttempt.service").hashEmail;
let hashResetToken: typeof import("@/services/auth/passwordReset.service").hashResetToken;

/** Every secret this suite sends; none may appear in any audit row. */
const secrets: string[] = [PASSWORD, NEW_PASSWORD];
const startedAt = new Date(Date.now() - 1000);

async function purgeSideTables() {
  const hashes = [SIGNER_EMAIL, "nobody-rlsau@rls.test"].map((e) => hashEmail(e));
  await db.query(`DELETE FROM login_attempts WHERE email_hash = ANY ($1)`, [hashes]);
  await db.query(`DELETE FROM password_reset_requests WHERE email_hash = ANY ($1)`, [hashes]);
}

before(async () => {
  await db.connect();
  await seed(db);

  const app = (await import("@/app")).default;
  ({ prisma } = await import("@/db/prisma"));
  ({ signAccessToken, signRegistrationToken } = await import("@/utils/jwt.util"));
  ({ hashEmail } = await import("@/services/auth/loginAttempt.service"));
  ({ hashResetToken } = await import("@/services/auth/passwordReset.service"));
  // No real email: the flows only need sendMail to succeed.
  const { transporter } = await import("@/config/email.config");
  (transporter as any).sendMail = async () => ({ messageId: "test" });

  await purgeSideTables();
  await addUser(db, { id: SIGNER, tenant: T1, shop: shopId("a"), role: "TECHNICIAN" });
  await db.query(`UPDATE "User" SET password = $2 WHERE id = $1`, [SIGNER, await bcrypt.hash(PASSWORD, 4)]);
  await addUser(db, { id: APPLICANT_OK, tenant: T1, shop: null, role: "TECHNICIAN", active: false, status: "REGISTERED" });
  await addUser(db, { id: APPLICANT_NO, tenant: T1, shop: null, role: "TECHNICIAN", active: false, status: "REGISTERED" });
  await addUser(db, { id: UNVERIFIED, tenant: T1, shop: shopId("b"), role: "TECHNICIAN" });
  await db.query(`UPDATE "User" SET "isEmailVerified" = false WHERE id = $1`, [UNVERIFIED]);

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await purgeSideTables();
  // Rows written for T1 go with cleanup(); the company-less ones (unknown email, attempt while
  // locked: no account lookup) here.
  await purgeAudit(db, `DELETE FROM auth_audit_logs WHERE tenant_id IS NULL AND email_hash = ANY ($1)`, [
    [SIGNER_EMAIL, "nobody-rlsau@rls.test"].map((e) => hashEmail(e)),
  ]);
  await cleanup(db);
  await db.end();
});

function token(actor: Actor) {
  const branch = Object.keys(actor.branchRoles)[0];
  return signAccessToken({
    sub: actor.id,
    email: `${actor.id}@rls.test`,
    role: (Object.values(actor.branchRoles)[0] ?? "ADMIN") as any,
    tenantId: actor.tenant,
    shopId: branch ? shopId(branch as any) : (null as any),
  });
}

async function call(
  actor: Actor | string | null,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "rlsau-test/1.0", ...extra };
  if (actor) headers.authorization = `Bearer ${typeof actor === "string" ? actor : token(actor)}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

type Row = Record<string, any>;
async function rows(where: string, values: unknown[] = []): Promise<Row[]> {
  return (
    await db.query(
      `SELECT id, event::text AS action, actor_id, target_type, target_id, user_id, tenant_id, branch_id, email_hash, ip, user_agent, reason, metadata, created_at
         FROM auth_audit_logs WHERE created_at >= ($1::timestamptz AT TIME ZONE 'UTC') AND ${where} ORDER BY created_at, id`,
      [startedAt, ...values],
    )
  ).rows;
}
const forTarget = (id: string, action?: string) =>
  action ? rows(`target_id = $2 AND event::text = $3`, [id, action]) : rows(`target_id = $2`, [id]);

/** Background work (reset requests) writes after the response; wait for it. */
async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  return fn();
}

describe("every auth event is logged exactly once", () => {
  test("LOGIN_SUCCESS: actor, target, branch, time and the client IP from X-Forwarded-For", async () => {
    // The left entry is whatever the client claims; only the hop added by the trusted proxy counts.
    const r = await call(null, "POST", "/auth/sign-in", { email: SIGNER_EMAIL, password: PASSWORD }, { "x-forwarded-for": "198.51.100.66, 203.0.113.10" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [row, ...more] = await forTarget(SIGNER, "LOGIN_SUCCESS");
    assert.equal(more.length, 0);
    assert.equal(row.actor_id, SIGNER);
    assert.equal(row.target_type, "user");
    assert.equal(row.user_id, SIGNER);
    assert.equal(row.tenant_id, T1);
    assert.equal(row.branch_id, shopId("a"));
    assert.equal(row.ip, "203.0.113.10");
    assert.equal(row.user_agent, "rlsau-test/1.0");
    assert.equal(row.email_hash, hashEmail(SIGNER_EMAIL));
    assert.deepEqual(row.metadata, { source: "sign_in", remember_me: false });
    assert.ok(row.created_at instanceof Date);
  });

  test("LOGIN_FAILED for a wrong password and an unknown email; LOGIN_LOCKED once when the lock starts", async () => {
    const ip = { "x-forwarded-for": "203.0.113.20" };
    assert.equal((await call(null, "POST", "/auth/sign-in", { email: "nobody-rlsau@rls.test", password: "x" }, ip)).status, 401);
    const unknown = await rows(`event::text = 'LOGIN_FAILED' AND email_hash = $2`, [hashEmail("nobody-rlsau@rls.test")]);
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].actor_id, null, "anonymous");
    assert.equal(unknown[0].tenant_id, null);
    assert.equal(unknown[0].reason, "unknown_email");

    for (let i = 0; i < 5; i++) {
      assert.equal((await call(null, "POST", "/auth/sign-in", { email: SIGNER_EMAIL, password: `wrong-${i}` }, ip)).status, 401);
    }
    // The 6th attempt is refused because of the lock: a failure, not a second lock.
    assert.equal((await call(null, "POST", "/auth/sign-in", { email: SIGNER_EMAIL, password: PASSWORD }, ip)).status, 429);

    const failed = await rows(`event::text = 'LOGIN_FAILED' AND email_hash = $2 AND ip = '203.0.113.20'`, [hashEmail(SIGNER_EMAIL)]);
    assert.deepEqual(failed.map((f) => f.reason), ["bad_password", "bad_password", "bad_password", "bad_password", "bad_password", "locked"]);
    assert.ok(failed.slice(0, 5).every((f) => f.target_id === SIGNER && f.branch_id === shopId("a")));
    const locked = await forTarget(SIGNER, "LOGIN_LOCKED");
    assert.equal(locked.length, 1);
    assert.equal(locked[0].metadata.lock_seconds, 900);
  });

  test("PASSWORD_RESET_REQUESTED and PASSWORD_RESET_COMPLETED", async () => {
    await db.query(`DELETE FROM login_attempts WHERE email_hash = $1`, [hashEmail(SIGNER_EMAIL)]);
    assert.equal((await call(null, "POST", "/auth/forgot-password", { email: SIGNER_EMAIL }, { "x-forwarded-for": "203.0.113.30" })).status, 200);
    const requested = await eventually(() => forTarget(SIGNER, "PASSWORD_RESET_REQUESTED"), (r) => r.length > 0);
    assert.equal(requested.length, 1);
    assert.equal(requested[0].reason, "email_queued");
    assert.equal(requested[0].actor_id, null);
    assert.equal(requested[0].ip, "203.0.113.30", "IP kept for work done after the response");

    // The emailed link is not readable here, so issue a fresh one the same way the service does.
    const raw = crypto.randomBytes(32).toString("base64url");
    secrets.push(raw);
    await db.query(`UPDATE "PasswordResetToken" SET "usedAt" = now() WHERE "userId" = $1 AND "usedAt" IS NULL`, [SIGNER]);
    await db.query(
      `INSERT INTO "PasswordResetToken" (id, "userId", "tokenHash", "expiresAt") VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') + interval '30 minutes')`,
      [crypto.randomUUID(), SIGNER, hashResetToken(raw)],
    );
    const done = await call(null, "POST", "/auth/reset", { token: raw, new_password: NEW_PASSWORD });
    assert.equal(done.status, 204, JSON.stringify(done.body));
    const completed = await forTarget(SIGNER, "PASSWORD_RESET_COMPLETED");
    assert.equal(completed.length, 1);
    assert.equal(completed[0].actor_id, SIGNER);
    assert.deepEqual(completed[0].metadata, { sessions_revoked: true });

    // Reusing the link fails and writes nothing more.
    assert.equal((await call(null, "POST", "/auth/reset", { token: raw, new_password: "Other!Pass#2028" })).status, 410);
    assert.equal((await forTarget(SIGNER, "PASSWORD_RESET_COMPLETED")).length, 1);
  });

  test("ACCOUNT_CREATED by an admin; ROLE_CHANGED only when the role or branch really changes", async () => {
    const email = `rlsau.created.${Date.now()}@rls.test`;
    const created = await call(OWNER_T1, "POST", "/users", { email, password: PASSWORD, role: "TECHNICIAN", shopId: shopId("b"), fullName: "Created By Admin" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body?.data?.id ?? created.body?.id ?? created.body?.user?.id;
    assert.ok(id, JSON.stringify(created.body));

    const [account, ...dup] = await forTarget(id, "ACCOUNT_CREATED");
    assert.equal(dup.length, 0);
    assert.equal(account.actor_id, OWNER_T1.id, "who: the admin");
    assert.equal(account.branch_id, shopId("b"));
    assert.deepEqual(account.metadata, { source: "admin_users_api", role: "TECHNICIAN" });

    assert.equal((await call(OWNER_T1, "PATCH", `/users/${id}`, { role: "MANAGER" })).status, 200);
    assert.equal((await call(OWNER_T1, "PATCH", `/users/${id}`, { role: "MANAGER" })).status, 200, "same role again");
    assert.equal((await call(OWNER_T1, "PATCH", `/users/${id}`, { isActive: true })).status, 200, "no role change");
    const changed = await forTarget(id, "ROLE_CHANGED");
    assert.equal(changed.length, 1);
    assert.equal(changed[0].actor_id, OWNER_T1.id);
    assert.deepEqual(changed[0].metadata, {
      source: "admin_users_api",
      from_role: "TECHNICIAN",
      to_role: "MANAGER",
      from_branch_id: shopId("b"),
      to_branch_id: shopId("b"),
    });
  });

  test("EMAIL_VERIFIED once, even when the link is opened twice", async () => {
    const raw = crypto.randomUUID();
    secrets.push(raw);
    await db.query(
      `INSERT INTO "EmailVerificationToken" (id, "userId", token, "expiresAt", used) VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') + interval '30 minutes', false)`,
      [`rlsau_evt_${Date.now()}`, UNVERIFIED, raw],
    );
    // The endpoint redirects to the frontend login page with the outcome.
    const open = async () => (await fetch(`${base}/users/verify-email?token=${raw}`, { redirect: "manual" })).headers.get("location") ?? "";
    assert.match(await open(), /verified=true/);
    assert.match(await open(), /error=Token%20already%20used/);
    const verified = await forTarget(UNVERIFIED, "EMAIL_VERIFIED");
    assert.equal(verified.length, 1);
    assert.equal(verified[0].actor_id, UNVERIFIED);
    assert.equal(verified[0].branch_id, shopId("b"));
  });

  test("REGISTRATION_SUBMITTED once per submission (idempotent replay adds nothing), then REQUEST_APPROVED / REQUEST_REJECTED", async () => {
    const submit = (user: string, key: string) => {
      const tok = signRegistrationToken(user);
      secrets.push(tok);
      return call(tok, "POST", "/register/request", { role: "technician", company_id: T1, branch_id: shopId("a"), job_title: "Technician" }, { "idempotency-key": key });
    };
    const ok = await submit(APPLICANT_OK, `rlsau-${Date.now()}-ok`);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const key = `rlsau-${Date.now()}-no`;
    const no = await submit(APPLICANT_NO, key);
    assert.equal(no.status, 201, JSON.stringify(no.body));
    const replay = await submit(APPLICANT_NO, key);
    assert.ok([200, 201].includes(replay.status), "replayed, not resubmitted");
    assert.equal(replay.body.request_id, no.body.request_id);

    for (const [user, request] of [[APPLICANT_OK, ok.body.request_id], [APPLICANT_NO, no.body.request_id]]) {
      const submitted = await rows(`user_id = $2 AND event::text = 'REGISTRATION_SUBMITTED'`, [user]);
      assert.equal(submitted.length, 1, user);
      assert.equal(submitted[0].target_type, "registration_request");
      assert.equal(submitted[0].target_id, request);
      assert.equal(submitted[0].actor_id, user);
      assert.equal(submitted[0].branch_id, shopId("a"));
    }

    assert.equal((await call(ADMIN_A, "POST", `/admin/registrations/${ok.body.request_id}/approve`, {})).status, 200);
    const reason = "Position already filled, sorry";
    assert.equal((await call(ADMIN_A, "POST", `/admin/registrations/${no.body.request_id}/reject`, { reason })).status, 200);

    const approved = await rows(`user_id = $2 AND event::text = 'REQUEST_APPROVED'`, [APPLICANT_OK]);
    assert.equal(approved.length, 1);
    assert.equal(approved[0].actor_id, ADMIN_A.id);
    assert.equal(approved[0].target_id, ok.body.request_id);
    assert.deepEqual(approved[0].metadata, { role: "TECHNICIAN", requested_role: "TECHNICIAN" });
    assert.equal((await rows(`user_id = $2 AND event::text = 'ROLE_CHANGED'`, [APPLICANT_OK])).length, 0, "approval is one event");

    const rejected = await rows(`user_id = $2 AND event::text = 'REQUEST_REJECTED'`, [APPLICANT_NO]);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].actor_id, ADMIN_A.id);
    assert.ok(!JSON.stringify(rejected[0]).includes(reason), "free text stays on the request");
  });

  test("no password, token, code or email in any row written by this suite", async () => {
    const all = await rows(`tenant_id IS NULL OR tenant_id = $2`, [T1]);
    assert.ok(all.length >= 15, `expected the events above, got ${all.length}`);
    const covered = new Set(all.map((r) => r.action));
    for (const action of ["LOGIN_SUCCESS", "LOGIN_FAILED", "LOGIN_LOCKED", "PASSWORD_RESET_REQUESTED", "PASSWORD_RESET_COMPLETED", "ACCOUNT_CREATED", "EMAIL_VERIFIED", "REGISTRATION_SUBMITTED", "REQUEST_APPROVED", "REQUEST_REJECTED", "ROLE_CHANGED"]) {
      assert.ok(covered.has(action), `${action} covered`);
    }
    for (const row of all) {
      const text = JSON.stringify(row);
      assert.ok(!text.includes("@"), `no email in ${row.action}: ${text}`);
      assert.ok(!/bearer|eyJ/i.test(text), `no JWT in ${row.action}`);
      for (const s of secrets) assert.ok(!text.includes(s), `secret leaked in ${row.action}`);
    }
  });
});

describe("metadata whitelist", () => {
  test("unknown keys, emails and long values are dropped before writing", async () => {
    const { sanitizeMetadata } = await import("@/services/audit/auditLog.service");
    const { clean, dropped } = sanitizeMetadata({
      source: "sign_in",
      role: "ADMIN",
      password: "hunter2",
      token: "abc",
      otp_code: "123456",
      to_role: "a@b.c",
      from_role: "x".repeat(500),
      remember_me: true,
      status: { nested: true },
    });
    assert.deepEqual(clean, { source: "sign_in", role: "ADMIN", remember_me: true });
    assert.deepEqual(dropped.sort(), ["from_role", "otp_code", "password", "status", "to_role", "token"]);
  });
});

describe("append-only", () => {
  test("no role can update, delete or truncate audit rows (the table owner included)", async () => {
    for (const sql of [`UPDATE auth_audit_logs SET reason = 'x'`, `DELETE FROM auth_audit_logs`, `TRUNCATE auth_audit_logs`]) {
      await db.query("BEGIN");
      try {
        await assert.rejects(db.query(sql), (e: any) => e.code === "42501" && /append-only/.test(e.message), sql);
      } finally {
        await db.query("ROLLBACK");
      }
    }
  });
});

describe("GET /admin/audit-logs", () => {
  test("a non-admin is refused", async () => {
    for (const actor of [TECH_A, MGR_A, DESK_A]) {
      const r = await call(actor, "GET", "/admin/audit-logs");
      assert.equal(r.status, 403, actor.label);
      assert.equal(r.body.code, "NOT_BRANCH_ADMIN");
    }
    assert.equal((await call(null, "GET", "/admin/audit-logs")).status, 401);
  });

  test("the owner reads the whole company, newest first, with names", async () => {
    const r = await call(OWNER_T1, "GET", "/admin/audit-logs?page_size=100");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const branches = new Set(r.body.items.map((i: any) => i.branch?.id));
    assert.ok(branches.has(shopId("a")) && branches.has(shopId("b")));
    const times = r.body.items.map((i: any) => i.created_at);
    assert.deepEqual(times, [...times].sort().reverse());
    const login = r.body.items.find((i: any) => i.action === "LOGIN_SUCCESS" && i.user?.id === SIGNER);
    assert.equal(login.actor.full_name, SIGNER);
    assert.equal(login.branch.name, "Branch a");
    assert.equal(login.ip, "203.0.113.10");
    assert.deepEqual(login.target, { type: "user", id: SIGNER });
    assert.ok(!("email_hash" in login));
    assert.ok(r.body.items.every((i: any) => i.branch === null || i.branch.id !== shopId("x")), "never another company");
  });

  test("a branch admin reads only their branches; another branch is 403, an unknown one 404", async () => {
    const mine = await call(ADMIN_A, "GET", "/admin/audit-logs?page_size=100");
    assert.equal(mine.status, 200);
    assert.ok(mine.body.items.length > 0);
    assert.ok(mine.body.items.every((i: any) => i.branch?.id === shopId("a")));
    assert.equal((await call(ADMIN_A, "GET", `/admin/audit-logs?branch_id=${shopId("b")}`)).status, 403);
    assert.equal((await call(ADMIN_A, "GET", `/admin/audit-logs?branch_id=${shopId("x")}`)).status, 404);
    assert.equal((await call(ADMIN_A, "GET", `/admin/audit-logs?branch_id=nope`)).status, 404);
  });

  test("filters: branch, action, from/to (company days) and pages", async () => {
    const b = await call(OWNER_T1, "GET", `/admin/audit-logs?branch_id=${shopId("b")}`);
    assert.ok(b.body.items.length > 0 && b.body.items.every((i: any) => i.branch.id === shopId("b")));

    const roles = await call(OWNER_T1, "GET", "/admin/audit-logs?action=role_changed,EMAIL_VERIFIED");
    assert.equal(roles.status, 200);
    assert.deepEqual([...new Set(roles.body.items.map((i: any) => i.action))].sort(), ["EMAIL_VERIFIED", "ROLE_CHANGED"]);

    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date());
    const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date(Date.now() + 86_400_000));
    const inDay = await call(OWNER_T1, "GET", `/admin/audit-logs?from=${today}&to=${today}&page_size=1`);
    assert.equal(inDay.status, 200);
    assert.ok(inDay.body.total >= 15);
    assert.equal(inDay.body.items.length, 1);
    assert.equal(inDay.body.total_pages, inDay.body.total);
    assert.equal((await call(OWNER_T1, "GET", `/admin/audit-logs?from=${tomorrow}`)).body.total, 0);

    const page2 = await call(OWNER_T1, "GET", `/admin/audit-logs?page=2&page_size=5`);
    const page1 = await call(OWNER_T1, "GET", `/admin/audit-logs?page=1&page_size=5`);
    assert.equal(page2.body.page, 2);
    assert.ok(!page2.body.items.some((i: any) => page1.body.items.some((j: any) => j.id === i.id)));
  });

  test("bad parameters are 422", async () => {
    for (const q of ["action=LOGIN", "from=yesterday", "from=2026-12-10T10:00:00", "page=0", "page_size=500", "foo=1", `from=2026-12-10&to=2026-12-09`]) {
      const r = await call(OWNER_T1, "GET", `/admin/audit-logs?${q}`);
      assert.equal(r.status, 422, q);
      assert.equal(r.body.code, "VALIDATION_ERROR");
    }
  });
});

