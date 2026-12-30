import "dotenv/config";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { prisma } from "@/db/prisma";
import * as emailService from "@/services/email/email.service";

// Set tight test limits BEFORE importing app/rateLimit middleware
process.env.REGISTER_ACCOUNT_IP_LIMIT = "3";
process.env.REGISTER_VERIFY_IP_LIMIT = "10";
process.env.REGISTER_RESEND_IP_LIMIT = "5";

import app from "@/app";

type UserRow = Record<string, any>;
type VerificationRow = Record<string, any>;
type IdempotencyRow = Record<string, any>;

const users: UserRow[] = [];
const verifications: VerificationRow[] = [];
const idempotencyKeys: IdempotencyRow[] = [];
const auditLogs: Array<Record<string, unknown>> = [];
const sentOtps: Array<{ userId: string; email: string; code: string }> = [];
let seq = 0;
const nextId = (p: string) => `${p}_${++seq}`;

const db: any = {
  user: {
    findUnique: async ({ where }: any) => {
      if (where.id) return users.find((u) => u.id === where.id) ?? null;
      if (where.email) return users.find((u) => u.email === where.email) ?? null;
      if (where.phone) return users.find((u) => u.phone === where.phone) ?? null;
      return null;
    },
    create: async ({ data }: any) => {
      const row = { id: nextId("usr"), ...data };
      users.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const row = users.find((u) => u.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
  },
  emailVerification: {
    create: async ({ data }: any) => {
      const row = { id: nextId("ver"), usedAt: null, createdAt: new Date(), ...data };
      verifications.push(row);
      return row;
    },
    findFirst: async ({ where, orderBy }: any) => {
      let rows = verifications.filter((v) => v.userId === where.userId);
      if (where.usedAt === null) rows = rows.filter((v) => v.usedAt === null);
      if (orderBy?.createdAt === "desc") rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return rows[0] ?? null;
    },
    findMany: async ({ where }: any) =>
      verifications.filter((v) => v.userId === where.userId && (where.isResend === undefined || v.isResend === where.isResend)),
    update: async ({ where, data }: any) => {
      const row = verifications.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      if (data.attempts?.increment) row.attempts += data.attempts.increment;
      return { attempts: row.attempts, maxAttempts: row.maxAttempts };
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const row of verifications) {
        if (where.id && row.id !== where.id) continue;
        if (where.userId && row.userId !== where.userId) continue;
        if (where.usedAt === null && row.usedAt !== null) continue;
        if (where.attempts?.lt !== undefined && !(row.attempts < where.attempts.lt)) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
  },
  idempotencyKey: {
    findUnique: async ({ where }: any) => {
      const k = where.userId_endpoint_key;
      return idempotencyKeys.find((r) => r.userId === k.userId && r.endpoint === k.endpoint && r.key === k.key) ?? null;
    },
    create: async ({ data }: any) => {
      idempotencyKeys.push(data);
      return data;
    },
  },
  authAuditLog: {
    create: async ({ data }: any) => {
      auditLogs.push(data);
      return data;
    },
  },
};

Object.assign(prisma, db, { $transaction: async (fn: any) => fn(db) });
(emailService as any).sendVerificationCodeEmail = async (userId: string, email: string, code: string) => {
  sentOtps.push({ userId, email, code });
};

async function post(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

async function run() {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    // 1. Missing Idempotency-Key -> 400
    const noKey = await post(baseUrl, "/v1/register/account", {});
    assert.equal(noKey.status, 400);
    assert.equal(noKey.body.code, "IDEMPOTENCY_KEY_REQUIRED");
    console.log("PASS 1: POST /api/v1/register/account (no key) -> 400 IDEMPOTENCY_KEY_REQUIRED");

    // 2. Valid signup -> 201 + rate limit headers present
    const validPayload = {
      full_name: "Grace Hopper",
      email: "grace@example.com",
      phone: "+94771112233",
      password: "StrongPassword!123",
      role: "TECHNICIAN",
      language: "en",
    };
    const signup = await post(baseUrl, "/v1/register/account", validPayload, { "Idempotency-Key": "http-key-1" });
    assert.equal(signup.status, 201);
    assert.equal(signup.body.success, true);
    assert.ok(signup.headers.get("ratelimit-limit"));
    assert.equal(auditLogs[0].ip, "127.0.0.1");
    console.log(`PASS 2: POST /api/v1/register/account (valid) -> 201 user_id=${signup.body.user_id} (RateLimit-Limit=${signup.headers.get("ratelimit-limit")})`);

    // 3. Idempotent replay -> 201 same user_id
    const replay = await post(baseUrl, "/v1/register/account", validPayload, { "Idempotency-Key": "http-key-1" });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.user_id, signup.body.user_id);
    console.log("PASS 3: POST /api/v1/register/account (idempotent replay) -> 201 same user_id");

    // 4. Rate limit on 4th request -> 429 TOO_MANY_ATTEMPTS + Retry-After
    const limited = await post(baseUrl, "/v1/register/account", validPayload, { "Idempotency-Key": "http-key-2" });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "TOO_MANY_ATTEMPTS");
    assert.ok(limited.headers.get("retry-after"));
    console.log(`PASS 4: POST /api/v1/register/account (4th req) -> 429 TOO_MANY_ATTEMPTS (Retry-After=${limited.headers.get("retry-after")}s)`);

    // 5. Resend within cooldown -> 429 COOLDOWN_ACTIVE
    const resend = await post(baseUrl, "/v1/register/resend", { user_id: signup.body.user_id });
    assert.equal(resend.status, 429);
    assert.equal(resend.body.code, "COOLDOWN_ACTIVE");
    assert.ok(resend.headers.get("retry-after"));
    console.log(`PASS 5: POST /api/v1/register/resend (cooldown) -> 429 COOLDOWN_ACTIVE (Retry-After=${resend.headers.get("retry-after")}s)`);

    // 6. Verify with correct OTP -> 200
    const verify = await post(baseUrl, "/v1/register/verify", {
      user_id: signup.body.user_id,
      code: sentOtps[0].code,
    });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.email_verified, true);
    console.log("PASS 6: POST /api/v1/register/verify (valid code) -> 200 email_verified=true");

    // 7. Re-verify already verified -> 409 EMAIL_ALREADY_VERIFIED
    const reverify = await post(baseUrl, "/v1/register/verify", {
      user_id: signup.body.user_id,
      code: sentOtps[0].code,
    });
    assert.equal(reverify.status, 409);
    assert.equal(reverify.body.code, "EMAIL_ALREADY_VERIFIED");
    console.log("PASS 7: POST /api/v1/register/verify (already verified) -> 409 EMAIL_ALREADY_VERIFIED");

    console.log("\nALL 7 HTTP ENDPOINT CHECKS PASSED.");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error("HTTP test failed:", err);
  process.exit(1);
});
