import crypto from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { sha256Base64Url } from "@/utils/crypto.util";
import { RegistrationError } from "@/utils/registrationErrors";
import { auditLog } from "@/services/audit/auditLog.service";
import { sendVerificationCodeEmail } from "@/services/email/email.service";
import type {
  RegisterAccountInput,
  ResendCodeInput,
  VerifyEmailInput,
} from "@/validators/auth/register.validator";

const BCRYPT_ROUNDS = 12;
const CODE_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const MAX_VERIFY_ATTEMPTS = 5;
export const RESEND_COOLDOWN_SECONDS = 45;
const RESEND_MAX_PER_HOUR = 5;
const REGISTER_ACCOUNT_ENDPOINT = "POST:/v1/register/account";

type RequestContext = {
  ip?: string;
  userAgent?: string;
};

function generateOtpCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function hashOtpCode(code: string): string {
  return sha256Base64Url(code);
}

function verifyOtpHash(code: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashOtpCode(code), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function hashRequestBody(input: RegisterAccountInput): string {
  return sha256Base64Url(
    JSON.stringify({
      full_name: input.full_name,
      email: input.email,
      phone: input.phone,
      password: input.password,
      role: input.role,
      language: input.language,
    })
  );
}

export async function registerAccount(
  idempotencyKey: string,
  input: RegisterAccountInput,
  ctx?: RequestContext
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  if (input.role === "ADMIN") {
    throw new RegistrationError("INVITE_REQUIRED");
  }

  const requestHash = hashRequestBody(input);

  const existingKey = await prisma.idempotencyKey.findUnique({
    where: {
      scope_endpoint_key: {
        scope: "public",
        endpoint: REGISTER_ACCOUNT_ENDPOINT,
        key: idempotencyKey,
      },
    },
  });

  if (existingKey) {
    if (existingKey.requestHash !== requestHash) {
      throw new RegistrationError("IDEMPOTENCY_KEY_MISMATCH");
    }
    return {
      httpStatus: existingKey.statusCode,
      body: existingKey.responseBody as Record<string, unknown>,
    };
  }

  const [existingEmail, existingPhone] = await Promise.all([
    prisma.user.findUnique({ where: { email: input.email }, select: { id: true } }),
    prisma.user.findUnique({ where: { phone: input.phone }, select: { id: true } }),
  ]);

  if (existingEmail) {
    throw new RegistrationError("EMAIL_EXISTS");
  }
  if (existingPhone) {
    throw new RegistrationError("PHONE_EXISTS");
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  const otpCode = generateOtpCode();
  const codeHash = hashOtpCode(otpCode);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_EXPIRY_MS);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          tenantId: null,
          shopId: null,
          fullName: input.full_name,
          name: input.full_name,
          email: input.email,
          phone: input.phone,
          password: passwordHash,
          role: input.role,
          status: "UNVERIFIED",
          isActive: false,
          isEmailVerified: false,
          emailVerifiedAt: null,
          preferredLanguage: input.language,
        },
        select: { id: true },
      });

      await tx.emailVerification.create({
        data: {
          userId: user.id,
          codeHash,
          expiresAt,
          attempts: 0,
          maxAttempts: MAX_VERIFY_ATTEMPTS,
          isResend: false,
        },
      });

      // BE-10: through the central helper (email stored only as email_hash).
      await auditLog(
        {
          action: "ACCOUNT_CREATED",
          actorId: user.id,
          targetType: "user",
          targetId: user.id,
          email: input.email,
          ip: ctx?.ip,
          userAgent: ctx?.userAgent,
          metadata: { source: "self_signup", role: input.role },
        },
        tx,
      );

      const responseBody = {
        success: true,
        user_id: user.id,
        verification: {
          method: "code",
          cooldown_seconds: RESEND_COOLDOWN_SECONDS,
        },
      };

      await tx.idempotencyKey.create({
        data: {
          scope: "public",
          endpoint: REGISTER_ACCOUNT_ENDPOINT,
          key: idempotencyKey,
          requestHash,
          statusCode: 201,
          responseBody,
        },
      });

      return { userId: user.id, responseBody };
    });

    try {
      await sendVerificationCodeEmail(result.userId, input.email, otpCode);
    } catch (emailErr: any) {
      logger.warn(
        { userId: result.userId, err: emailErr?.message ?? String(emailErr) },
        "[AccountRegistration] Failed to send verification email"
      );
    }

    return { httpStatus: 201, body: result.responseBody };
  } catch (error: any) {
    if (error?.code === "P2002") {
      const target = Array.isArray(error?.meta?.target) ? error.meta.target.join(",") : String(error?.meta?.target ?? "");
      if (target.includes("email")) throw new RegistrationError("EMAIL_EXISTS");
      if (target.includes("phone")) throw new RegistrationError("PHONE_EXISTS");
      if (target.includes("key")) {
        const replayed = await prisma.idempotencyKey.findUnique({
          where: {
            scope_endpoint_key: {
              scope: "public",
              endpoint: REGISTER_ACCOUNT_ENDPOINT,
              key: idempotencyKey,
            },
          },
        });
        if (replayed) {
          if (replayed.requestHash !== requestHash) {
            throw new RegistrationError("IDEMPOTENCY_KEY_MISMATCH");
          }
          return {
            httpStatus: replayed.statusCode,
            body: replayed.responseBody as Record<string, unknown>,
          };
        }
      }
    }
    throw error;
  }
}

export async function verifyEmailCode(
  input: VerifyEmailInput,
  ctx?: RequestContext
): Promise<{ success: true; email_verified: true; email_verified_at: string }> {
  const user = await prisma.user.findUnique({
    where: { id: input.user_id },
    select: { id: true, email: true, isEmailVerified: true, status: true, tenantId: true, shopId: true },
  });

  if (!user) {
    throw new RegistrationError("USER_NOT_FOUND");
  }

  const verification = await prisma.emailVerification.findFirst({
    where: { userId: user.id, usedAt: null },
    orderBy: { createdAt: "desc" },
  });

  if (!verification) {
    if (user.isEmailVerified) {
      throw new RegistrationError("EMAIL_ALREADY_VERIFIED");
    }
    throw new RegistrationError("CODE_INVALID", { attempts_left: 0 });
  }

  if (verification.attempts >= verification.maxAttempts) {
    throw new RegistrationError("TOO_MANY_ATTEMPTS");
  }

  if (verification.expiresAt.getTime() < Date.now()) {
    throw new RegistrationError("CODE_EXPIRED");
  }

  if (!verifyOtpHash(input.code, verification.codeHash)) {
    const updated = await prisma.emailVerification.update({
      where: { id: verification.id },
      data: { attempts: { increment: 1 } },
      select: { attempts: true, maxAttempts: true },
    });

    const attemptsLeft = Math.max(0, updated.maxAttempts - updated.attempts);
    throw new RegistrationError("CODE_INVALID", { attempts_left: attemptsLeft });
  }

  const now = new Date();

  await prisma.$transaction(async (tx) => {
    const claimed = await tx.emailVerification.updateMany({
      where: {
        id: verification.id,
        usedAt: null,
        attempts: { lt: verification.maxAttempts },
      },
      data: { usedAt: now },
    });

    if (claimed.count === 0) {
      throw new RegistrationError("CODE_INVALID", { attempts_left: 0 });
    }

    await tx.user.update({
      where: { id: user.id },
      data: {
        isEmailVerified: true,
        emailVerifiedAt: now,
        // Next step: sign in (REGISTRATION_INCOMPLETE + registration token) and submit a BE-07 request.
        // Only an account still waiting for its code moves on; others keep their status.
        ...(user.status === "UNVERIFIED" ? { status: "REGISTERED" as const } : {}),
      },
    });

    await auditLog(
      {
        action: "EMAIL_VERIFIED",
        actorId: user.id,
        targetType: "user",
        targetId: user.id,
        tenantId: user.tenantId,
        branchId: user.shopId,
        email: user.email,
        ip: ctx?.ip,
        userAgent: ctx?.userAgent,
        metadata: { source: "email_code" },
      },
      tx,
    );
  });

  return {
    success: true,
    email_verified: true,
    email_verified_at: now.toISOString(),
  };
}

export async function resendVerificationCode(input: ResendCodeInput): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: input.user_id },
    select: { id: true, email: true, isEmailVerified: true },
  });

  if (!user) {
    throw new RegistrationError("USER_NOT_FOUND");
  }

  if (user.isEmailVerified) {
    throw new RegistrationError("EMAIL_ALREADY_VERIFIED");
  }

  if (!user.email) {
    throw new RegistrationError("VALIDATION_ERROR");
  }

  const now = Date.now();
  const latest = await prisma.emailVerification.findFirst({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });

  if (latest) {
    const elapsedMs = now - latest.createdAt.getTime();
    const cooldownMs = RESEND_COOLDOWN_SECONDS * 1000;
    if (elapsedMs < cooldownMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
      throw new RegistrationError("COOLDOWN_ACTIVE", {
        retry_after_seconds: retryAfterSeconds,
      });
    }
  }

  const oneHourAgo = new Date(now - 60 * 60 * 1000);
  const recentResends = await prisma.emailVerification.findMany({
    where: {
      userId: user.id,
      isResend: true,
      createdAt: { gte: oneHourAgo },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });

  if (recentResends.length >= RESEND_MAX_PER_HOUR) {
    const oldestMs = recentResends[0].createdAt.getTime();
    const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + 60 * 60 * 1000 - now) / 1000));
    throw new RegistrationError("TOO_MANY_ATTEMPTS", {
      retry_after_seconds: retryAfterSeconds,
    });
  }

  const otpCode = generateOtpCode();
  const codeHash = hashOtpCode(otpCode);
  const nowDate = new Date(now);
  const expiresAt = new Date(now + CODE_EXPIRY_MS);

  await prisma.$transaction(async (tx) => {
    await tx.emailVerification.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: nowDate },
    });

    await tx.emailVerification.create({
      data: {
        userId: user.id,
        codeHash,
        expiresAt,
        attempts: 0,
        maxAttempts: MAX_VERIFY_ATTEMPTS,
        isResend: true,
      },
    });
  });

  try {
    await sendVerificationCodeEmail(user.id, user.email, otpCode);
  } catch (emailErr: any) {
    logger.warn(
      { userId: user.id, err: emailErr?.message ?? String(emailErr) },
      "[AccountRegistration] Failed to resend verification email"
    );
  }
}
