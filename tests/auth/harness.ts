/**
 * Shared setup for the BE-12 auth integration suites (tests/auth/*.spec.ts).
 *
 * Starts the real Express app on a random port against the test database, seeds the BE-09 fixtures
 * (company T1 with branches a/b/c, company T2 with branch x), and sends every request through
 * `api()`, which checks the response against docs/api/auth.yaml (see contract.ts).
 *
 * Users made by a suite use ids and emails starting with `be12_`, so they can be removed afterwards
 * even when they have no company yet (BE-05 sign-ups).
 */
import crypto from "crypto";
import bcrypt from "bcrypt";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import { addUser, cleanup, purgeAudit, seed, shopId, testDatabaseUrl, type Actor, type BranchKey } from "../rls/fixtures";
import { assertContract } from "./contract";

export const PASSWORD = "Be12!Strong#Pass";
export const db = new Client({ connectionString: testDatabaseUrl() });

let server: Server;
let base = "";
export let prisma: typeof import("@/db/prisma").prisma;
export let jwt: typeof import("@/utils/jwt.util");
let hashEmail: (email: string) => string;

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("base64url");
export const hashCode = sha256; // BE-05 verification codes are stored as sha256 base64url

export async function startApp() {
  await db.connect();
  await purgeBe12();
  await seed(db);
  const app = (await import("@/app")).default;
  ({ prisma } = await import("@/db/prisma"));
  jwt = await import("@/utils/jwt.util");
  ({ hashEmail } = await import("@/services/auth/loginAttempt.service"));
  // No real email: every flow only needs sendMail to succeed.
  const { transporter } = await import("@/config/email.config");
  (transporter as any).sendMail = async () => ({ messageId: "test" });

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}

export async function stopApp() {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await purgeBe12();
  await cleanup(db);
  await db.end();
}

/** Removes everything the suites created outside the fixture companies. */
async function purgeBe12() {
  const ids = (await db.query(`SELECT id, email FROM "User" WHERE id LIKE 'be12_%' OR email LIKE '%@be12.test'`)).rows;
  const userIds = ids.map((r) => r.id);
  const emails = ids.map((r) => r.email).filter(Boolean);
  const { hashEmail: hash } = await import("@/services/auth/loginAttempt.service");
  const hashes = [...emails, ...["nobody@be12.test"]].map((e: string) => hash(e));
  await purgeAudit(db, `DELETE FROM auth_audit_logs WHERE user_id = ANY ($1) OR target_id = ANY ($1) OR actor_id = ANY ($1) OR email_hash = ANY ($2)`, [userIds, hashes]);
  await db.query(`DELETE FROM login_attempts WHERE email_hash = ANY ($1)`, [hashes]);
  await db.query(`DELETE FROM password_reset_requests WHERE email_hash = ANY ($1) OR ip LIKE '198.18.%'`, [hashes]);
  await db.query(`DELETE FROM idempotency_keys WHERE key LIKE 'be12-%'`);
  await db.query(`DELETE FROM staff_registration_requests WHERE user_id = ANY ($1)`, [userIds]);
  await db.query(`DELETE FROM user_branch_roles WHERE user_id = ANY ($1)`, [userIds]);
  await db.query(`DELETE FROM "RefreshToken" WHERE "userId" = ANY ($1)`, [userIds]);
  await db.query(`DELETE FROM "PasswordResetToken" WHERE "userId" = ANY ($1)`, [userIds]);
  await db.query(`DELETE FROM password_history WHERE user_id = ANY ($1)`, [userIds]);
  await db.query(`DELETE FROM "User" WHERE id = ANY ($1)`, [userIds]);
}

export type ApiResult = { status: number; body: any; headers: Headers; cookies: string[] };

/** Calls the API and checks the response against the spec. `token` is sent as a Bearer token. */
export async function api(
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; headers?: Record<string, string>; cookie?: string } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  assertContract(method, path, res.status, res.headers, text);
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers, cookies: res.headers.getSetCookie() };
}

/** The `refresh_token=...` pair from a Set-Cookie list, ready to send back as a Cookie header. */
export function refreshCookie(r: ApiResult): string {
  const c = r.cookies.find((x) => x.startsWith("refresh_token="));
  if (!c) throw new Error("no refresh_token cookie");
  return c.split(";")[0];
}

/** An access token for a fixture actor, signed the way sign-in does. */
export function accessToken(actor: Actor | { id: string; tenant: string; branch?: BranchKey; role?: string }) {
  const branch = "branchRoles" in actor ? (Object.keys(actor.branchRoles)[0] as BranchKey | undefined) : actor.branch;
  const role = "branchRoles" in actor ? (Object.values(actor.branchRoles)[0] ?? "ADMIN") : (actor.role ?? "ADMIN");
  return jwt.signAccessToken({
    sub: actor.id,
    email: `${actor.id}@rls.test`,
    role: role as any,
    tenantId: actor.tenant,
    shopId: branch ? shopId(branch) : (null as any),
  });
}

/**
 * Adds a `be12_` user with a real password. Defaults: approved TECHNICIAN at T1 branch a, email verified.
 */
export async function addBe12User(
  id: string,
  opts: { tenant?: string | null; shop?: string | null; role?: string; status?: string; active?: boolean; verified?: boolean; password?: string } = {},
) {
  if (!id.startsWith("be12_")) throw new Error("be12 user ids must start with be12_");
  await addUser(db, {
    id,
    tenant: (opts.tenant === undefined ? "rlst_t1" : opts.tenant) as string,
    shop: opts.shop === undefined ? shopId("a") : opts.shop,
    role: opts.role ?? "TECHNICIAN",
    status: opts.status ?? "APPROVED",
    active: opts.active ?? true,
  });
  await db.query(`UPDATE "User" SET email = $2, password = $3, "isEmailVerified" = $4 WHERE id = $1`, [
    id,
    emailOf(id),
    await bcrypt.hash(opts.password ?? PASSWORD, 4),
    opts.verified ?? true,
  ]);
  return { id, email: emailOf(id) };
}

export const emailOf = (id: string) => `${id}@be12.test`;

/** Clears the sign-in lockout counters for an email. */
export async function resetLogin(email: string) {
  await db.query(`DELETE FROM login_attempts WHERE email_hash = $1`, [hashEmail(email)]);
}

/** Issues a usable password reset link for a user (the emailed one cannot be read in tests). */
export async function issueResetToken(userId: string, opts: { expired?: boolean } = {}): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  await db.query(`UPDATE "PasswordResetToken" SET "usedAt" = now() WHERE "userId" = $1 AND "usedAt" IS NULL`, [userId]);
  await db.query(
    `INSERT INTO "PasswordResetToken" (id, "userId", "tokenHash", "expiresAt")
     VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') + $4::interval)`,
    [crypto.randomUUID(), userId, crypto.createHash("sha256").update(raw).digest("hex"), opts.expired ? "-1 minute" : "30 minutes"],
  );
  return raw;
}

export const idemKey = () => `be12-${crypto.randomUUID()}`;
