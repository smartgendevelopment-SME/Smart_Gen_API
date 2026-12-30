import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { prisma } from "@/db/prisma";
import { env } from "@/config/env";
import * as emailService from "@/services/email/email.service";
import {
  RESEND_COOLDOWN_SECONDS,
  registerAccount,
  resendVerificationCode,
  verifyEmailCode,
} from "@/services/registration/accountRegistration.service";
import { RegistrationError } from "@/utils/registrationErrors";

type UserRow = {
  id: string;
  tenantId: string | null;
  shopId: string | null;
  fullName: string;
  name: string;
  email: string;
  phone: string;
  password: string;
  role: string;
  status: string;
  isActive: boolean;
  isEmailVerified: boolean;
  emailVerifiedAt: Date | null;
  preferredLanguage: string;
};

type VerificationRow = {
  id: string;
  userId: string;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  maxAttempts: number;
  isResend: boolean;
  usedAt: Date | null;
  createdAt: Date;
};

type IdempotencyRow = {
  userId: string;
  endpoint: string;
  key: string;
  requestHash: string;
  statusCode: number;
  responseBody: Record<string, unknown>;
};

let users: UserRow[];
let verifications: VerificationRow[];
let idempotencyKeys: IdempotencyRow[];
let auditLogs: Array<Record<string, unknown>>;
let sentOtps: Array<{ userId: string; email: string; code: string }>;
let idCounter: number;

const nextId = (prefix: string) => `${prefix}_${++idCounter}`;

function hmacOtp(code: string) {
  return crypto.createHmac("sha256", env.ACCESS_TOKEN_SECRET).update(code).digest("base64url");
}

function setupMocks() {
  const db: any = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id) return users.find((u) => u.id === where.id) ?? null;
        if (where.email) return users.find((u) => u.email === where.email) ?? null;
        if (where.phone) return users.find((u) => u.phone === where.phone) ?? null;
        return null;
      },
      create: async ({ data }: any) => {
        const row: UserRow = { id: nextId("usr"), ...data };
        users.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = users.find((u) => u.id === where.id);
        if (!row) throw new Error("User not found");
        Object.assign(row, data);
        return row;
      },
    },
    emailVerification: {
      create: async ({ data }: any) => {
        const row: VerificationRow = {
          id: nextId("ver"),
          usedAt: null,
          createdAt: new Date(),
          ...data,
        };
        verifications.push(row);
        return row;
      },
      findFirst: async ({ where, orderBy }: any) => {
        let rows = verifications.filter((v) => v.userId === where.userId);
        if (where.usedAt === null) rows = rows.filter((v) => v.usedAt === null);
        if (orderBy?.createdAt === "desc") rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return rows[0] ?? null;
      },
      findMany: async ({ where, orderBy }: any) => {
        let rows = verifications.filter((v) => v.userId === where.userId);
        if (where.isResend !== undefined) rows = rows.filter((v) => v.isResend === where.isResend);
        if (where.createdAt?.gte) rows = rows.filter((v) => v.createdAt >= where.createdAt.gte);
        if (orderBy?.createdAt === "asc") rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return rows;
      },
      update: async ({ where, data }: any) => {
        const row = verifications.find((v) => v.id === where.id);
        if (!row) throw new Error("Verification not found");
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
        return (
          idempotencyKeys.find((r) => r.userId === k.userId && r.endpoint === k.endpoint && r.key === k.key) ?? null
        );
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

  Object.assign(prisma, db, {
    $transaction: async (fn: any) => fn(db),
  });

  (emailService as any).sendVerificationCodeEmail = async (userId: string, email: string, code: string) => {
    sentOtps.push({ userId, email, code });
  };
}

const baseInput = {
  full_name: "Ada Lovelace",
  email: "ada@example.com",
  phone: "+94771234567",
  password: "StrongPassword!123",
  role: "TECHNICIAN" as const,
  language: "en" as const,
};

beforeEach(() => {
  users = [];
  verifications = [];
  idempotencyKeys = [];
  auditLogs = [];
  sentOtps = [];
  idCounter = 0;
  setupMocks();
});

describe("BE-05 accountRegistration.service", () => {
  it("valid signup creates UNVERIFIED user, HMAC-SHA256 OTP, audit log, and sends code", async () => {
    const res = await registerAccount("key-valid-1", baseInput, { ip: "2001:db8::1", userAgent: "test-agent" });

    assert.equal(res.httpStatus, 201);
    assert.equal(res.body.success, true);
    assert.equal(users.length, 1);
    assert.equal(users[0].status, "UNVERIFIED");
    assert.equal(users[0].isActive, false);
    assert.equal(users[0].isEmailVerified, false);
    assert.equal(users[0].tenantId, null);

    assert.equal(sentOtps.length, 1);
    assert.equal(verifications[0].codeHash, hmacOtp(sentOtps[0].code));
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].event, "ACCOUNT_CREATED");
    assert.equal(auditLogs[0].ip, "2001:db8::1");
  });

  it("rejects duplicate email with 409 EMAIL_EXISTS", async () => {
    await registerAccount("key-dup-1", baseInput);

    await assert.rejects(
      () => registerAccount("key-dup-2", { ...baseInput, phone: "+94779999999" }),
      (err: unknown) => err instanceof RegistrationError && err.code === "EMAIL_EXISTS" && err.status === 409,
    );
  });

  it("rejects ADMIN role signup with 403 INVITE_REQUIRED", async () => {
    await assert.rejects(
      () => registerAccount("key-admin-1", { ...baseInput, role: "ADMIN" }),
      (err: unknown) => err instanceof RegistrationError && err.code === "INVITE_REQUIRED" && err.status === 403,
    );
    assert.equal(users.length, 0);
  });

  it("verifies email with correct code and logs EMAIL_VERIFIED", async () => {
    const signup = await registerAccount("key-verify-1", baseInput);
    const userId = String(signup.body.user_id);
    const code = sentOtps[0].code;

    const result = await verifyEmailCode({ user_id: userId, code }, { ip: "2001:db8::2" });

    assert.equal(result.success, true);
    assert.equal(result.email_verified, true);
    assert.equal(users[0].isEmailVerified, true);
    assert.ok(users[0].emailVerifiedAt instanceof Date);
    assert.ok(verifications[0].usedAt instanceof Date);
    assert.equal(auditLogs[auditLogs.length - 1]?.event, "EMAIL_VERIFIED");
  });

  it("blocks verification after 5 wrong codes with 429 TOO_MANY_ATTEMPTS", async () => {
    const signup = await registerAccount("key-wrong-1", baseInput);
    const userId = String(signup.body.user_id);
    const wrongCode = sentOtps[0].code === "000000" ? "111111" : "000000";

    for (let i = 1; i <= 5; i++) {
      await assert.rejects(
        () => verifyEmailCode({ user_id: userId, code: wrongCode }),
        (err: unknown) =>
          err instanceof RegistrationError &&
          err.code === "CODE_INVALID" &&
          err.status === 422 &&
          err.details?.attempts_left === 5 - i,
      );
    }

    await assert.rejects(
      () => verifyEmailCode({ user_id: userId, code: sentOtps[0].code }),
      (err: unknown) => err instanceof RegistrationError && err.code === "TOO_MANY_ATTEMPTS" && err.status === 429,
    );
  });

  it("rejects expired verification code with 410 CODE_EXPIRED", async () => {
    const signup = await registerAccount("key-exp-1", baseInput);
    const userId = String(signup.body.user_id);
    verifications[0].expiresAt = new Date(Date.now() - 1000);

    await assert.rejects(
      () => verifyEmailCode({ user_id: userId, code: sentOtps[0].code }),
      (err: unknown) => err instanceof RegistrationError && err.code === "CODE_EXPIRED" && err.status === 410,
    );
  });

  it("enforces resend cooldown with 429 COOLDOWN_ACTIVE", async () => {
    const signup = await registerAccount("key-cool-1", baseInput);
    const userId = String(signup.body.user_id);

    await assert.rejects(
      () => resendVerificationCode({ user_id: userId }),
      (err: unknown) =>
        err instanceof RegistrationError &&
        err.code === "COOLDOWN_ACTIVE" &&
        err.status === 429 &&
        typeof err.details?.retry_after_seconds === "number",
    );

    verifications[0].createdAt = new Date(Date.now() - (RESEND_COOLDOWN_SECONDS + 1) * 1000);
    await resendVerificationCode({ user_id: userId });
    assert.equal(sentOtps.length, 2);
  });

  it("enforces hourly resend limit (5 resends per hour) with 429 TOO_MANY_ATTEMPTS", async () => {
    const signup = await registerAccount("key-hour-1", baseInput);
    const userId = String(signup.body.user_id);
    const now = Date.now();
    verifications[0].createdAt = new Date(now - 20 * 60 * 1000);

    for (let i = 0; i < 5; i++) {
      verifications.push({
        id: nextId("ver"),
        userId,
        codeHash: hmacOtp("123456"),
        expiresAt: new Date(now + 10 * 60 * 1000),
        attempts: 0,
        maxAttempts: 5,
        isResend: true,
        usedAt: new Date(now - (i + 2) * 60 * 1000),
        createdAt: new Date(now - (i + 2) * 60 * 1000),
      });
    }

    await assert.rejects(
      () => resendVerificationCode({ user_id: userId }),
      (err: unknown) =>
        err instanceof RegistrationError &&
        err.code === "TOO_MANY_ATTEMPTS" &&
        err.status === 429 &&
        typeof err.details?.retry_after_seconds === "number",
    );
  });

  it("replays identical idempotent signup and rejects mismatched body", async () => {
    const first = await registerAccount("key-idem-1", baseInput);
    const replay = await registerAccount("key-idem-1", baseInput);

    assert.equal(replay.httpStatus, first.httpStatus);
    assert.deepEqual(replay.body, first.body);
    assert.equal(users.length, 1);

    await assert.rejects(
      () => registerAccount("key-idem-1", { ...baseInput, email: "other@example.com" }),
      (err: unknown) =>
        err instanceof RegistrationError && err.code === "IDEMPOTENCY_KEY_MISMATCH" && err.status === 422,
    );
  });
});
