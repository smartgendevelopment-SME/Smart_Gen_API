import crypto from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { env } from "@/config/env";
import { logger } from "@/config/logger.config";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { normaliseEmail } from "@/services/auth/signIn.service";
import { logAuthEvent } from "@/services/auth/authAudit.service";
import { sendPasswordChangedEmail, sendPasswordResetEmail } from "@/services/email/email.service";
import { formatSriLankaPhone, isTextLkConfigured, sendPasswordResetSms } from "@/services/sms/textlk.service";
import { checkPasswordPolicy } from "@/utils/passwordPolicy";
import { applyNewPassword, PASSWORD_BCRYPT_ROUNDS, PasswordReusedError } from "@/services/auth/passwordChange.service";

export const RESET_COOLDOWN_SECONDS = 45;
export const RESET_DAILY_LIMIT_PER_EMAIL = 5;
export const RESET_HOURLY_LIMIT_PER_IP = 20;
export const RESET_TOKEN_TTL_MINUTES = 30;

/**
 * Which accounts may reset their password: not rejected or disabled, and an approved account must be
 * active. One rule, used when the email is sent and again when the reset completes (PR #6 review),
 * so nobody gets a link that can only fail. The SQL form is used inside the reset transaction.
 */
const RESETTABLE_STATUSES = ["APPROVED", "PENDING", "REGISTERED"] as const;
export function isResettableAccount(user: { status: string; isActive: boolean }): boolean {
  return (RESETTABLE_STATUSES as readonly string[]).includes(user.status) && !(user.status === "APPROVED" && !user.isActive);
}
const RESETTABLE_ACCOUNT_SQL = `u.status::text IN (${RESETTABLE_STATUSES.map((s) => `'${s}'`).join(", ")}) AND NOT (u.status = 'APPROVED' AND u."isActive" = false)`;

export class AccountNotFoundError extends Error {
  constructor(message = "No account found with that email or mobile number.") {
    super(message);
  }
}

export class ResetRateLimitError extends Error {
  constructor(
    public readonly retryAfterSeconds: number,
    public readonly limit: "cooldown" | "daily_email" | "hourly_ip",
  ) {
    super("Too many password reset requests");
  }
}

export function hashResetToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Applies the limits and records the request. Does exactly the same work whether or not the
 * email belongs to an account, so neither the response nor its timing reveals that.
 * The account lookup, token and email happen afterwards in the background.
 */
export async function requestPasswordReset(
  rawIdentifier: string,
  ctx: { ip: string; ipKey?: string; userAgent?: string },
): Promise<void> {
  const trimmed = rawIdentifier.trim();
  const isPhone = !trimmed.includes("@") && Boolean(formatSriLankaPhone(trimmed));
  const normalizedPhone = isPhone ? formatSriLankaPhone(trimmed) : null;
  const identifierKey = normalizedPhone ?? normaliseEmail(trimmed);
  // Limits count by ipKey (IPv6 grouped by /56); audit rows keep the real ip (PR #7 review).
  const ipKey = ctx.ipKey ?? ctx.ip;
  const emailHash = hashEmail(identifierKey);

  // Check synchronously whether an account exists for the entered email or mobile number
  const existingUser = await runAsSystem(async () => {
    if (normalizedPhone) {
      const last9 = normalizedPhone.slice(-9);
      const candidates = await prisma.user.findMany({
        where: { phone: { not: null } },
        select: { id: true, email: true, phone: true, fullName: true, tenantId: true, status: true, isActive: true },
      });
      return (
        candidates.find((c) => {
          const digits = (c.phone ?? "").replace(/\D/g, "");
          return digits.endsWith(last9);
        }) ?? null
      );
    }
    return prisma.user.findUnique({
      where: { email: identifierKey },
      select: { id: true, email: true, phone: true, fullName: true, tenantId: true, status: true, isActive: true },
    });
  });

  if (!existingUser) {
    await logAuthEvent({
      event: "PASSWORD_RESET_REQUESTED",
      emailHash,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      reason: normalizedPhone ? "unknown_phone" : "unknown_email",
    });
    throw new AccountNotFoundError(
      normalizedPhone
        ? "No account found with that mobile number."
        : "No account found with that email address.",
    );
  }

  await prisma.$transaction(async (tx) => {
    // Serialise requests per IP and per email, so parallel requests can't all pass the cooldown or
    // the hourly IP limit (PR #5 review). Always IP first, then email: one order, no deadlocks.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pwreset-ip:${ipKey}`);
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pwreset:${emailHash}`);

    const [limits] = await tx.$queryRawUnsafe<
      Array<{ cooldown: number | null; day_count: number; day_retry: number | null; ip_count: number; ip_retry: number | null }>
    >(
      `SELECT
         (SELECT CEIL(EXTRACT(EPOCH FROM (max(created_at) + ($3::int * interval '1 second') - ${NOW_UTC})))::int
            FROM password_reset_requests
           WHERE email_hash = $1 AND created_at > ${NOW_UTC} - ($3::int * interval '1 second')) AS cooldown,
         (SELECT count(*)::int FROM password_reset_requests
           WHERE email_hash = $1 AND created_at > ${NOW_UTC} - interval '24 hours') AS day_count,
         (SELECT CEIL(EXTRACT(EPOCH FROM (min(created_at) + interval '24 hours' - ${NOW_UTC})))::int
            FROM (SELECT created_at FROM password_reset_requests
                   WHERE email_hash = $1 AND created_at > ${NOW_UTC} - interval '24 hours'
                   ORDER BY created_at DESC LIMIT $4::int) recent) AS day_retry,
         (SELECT count(*)::int FROM password_reset_requests
           WHERE ip = $2 AND created_at > ${NOW_UTC} - interval '1 hour') AS ip_count,
         (SELECT CEIL(EXTRACT(EPOCH FROM (min(created_at) + interval '1 hour' - ${NOW_UTC})))::int
            FROM (SELECT created_at FROM password_reset_requests
                   WHERE ip = $2 AND created_at > ${NOW_UTC} - interval '1 hour'
                   ORDER BY created_at DESC LIMIT $5::int) recent) AS ip_retry`,
      emailHash,
      ipKey,
      RESET_COOLDOWN_SECONDS,
      RESET_DAILY_LIMIT_PER_EMAIL,
      RESET_HOURLY_LIMIT_PER_IP,
    );

    if (limits.cooldown && limits.cooldown > 0) throw new ResetRateLimitError(limits.cooldown, "cooldown");
    if (limits.day_count >= RESET_DAILY_LIMIT_PER_EMAIL) {
      throw new ResetRateLimitError(Math.max(1, limits.day_retry ?? 1), "daily_email");
    }
    if (limits.ip_count >= RESET_HOURLY_LIMIT_PER_IP) {
      throw new ResetRateLimitError(Math.max(1, limits.ip_retry ?? 1), "hourly_ip");
    }

    await tx.$executeRawUnsafe(
      `INSERT INTO password_reset_requests (id, email_hash, ip, created_at) VALUES ($1, $2, $3, ${NOW_UTC})`,
      crypto.randomUUID(),
      emailHash,
      ipKey,
    );
  }).catch(async (err) => {
    if (err instanceof ResetRateLimitError) {
      await logAuthEvent({
        event: "PASSWORD_RESET_REQUESTED",
        emailHash,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        reason: `rate_limited:${err.limit}`,
      });
    }
    throw err;
  });

  // Not awaited: the response must not wait for (or depend on) the account lookup or the email/SMS.
  setImmediate(() => {
    issueResetToken(identifierKey, normalizedPhone, emailHash, ctx).catch((e) =>
      logger.error({ err: e?.message }, "[PasswordReset] background processing failed"),
    );
  });
}

async function issueResetToken(
  identifierKey: string,
  normalizedPhone: string | null,
  emailHash: string,
  ctx: { ip: string; ipKey?: string; userAgent?: string },
) {
  const audit = { event: "PASSWORD_RESET_REQUESTED" as const, emailHash, ip: ctx.ip, userAgent: ctx.userAgent };

  const user = await runAsSystem(async () => {
    if (normalizedPhone) {
      const last9 = normalizedPhone.slice(-9);
      const candidates = await prisma.user.findMany({
        where: { phone: { not: null } },
        select: { id: true, email: true, phone: true, fullName: true, tenantId: true, status: true, isActive: true },
      });
      return (
        candidates.find((c) => {
          const digits = (c.phone ?? "").replace(/\D/g, "");
          return digits.endsWith(last9);
        }) ?? null
      );
    }
    return prisma.user.findUnique({
      where: { email: identifierKey },
      select: { id: true, email: true, phone: true, fullName: true, tenantId: true, status: true, isActive: true },
    });
  });

  if (!user) {
    await logAuthEvent({ ...audit, reason: normalizedPhone ? "unknown_phone" : "unknown_email" });
    return;
  }
  if (!isResettableAccount(user)) {
    const why = user.isActive ? `status_${user.status}` : "inactive";
    await logAuthEvent({ ...audit, userId: user.id, tenantId: user.tenantId, reason: `not_sent:${why}` });
    return;
  }

  const token = crypto.randomBytes(32).toString("base64url");

  await runAsSystem(() =>
    prisma.$transaction(async (tx) => {
      // A new request makes every older, unused link stop working.
      await tx.$executeRawUnsafe(
        `UPDATE "PasswordResetToken" SET "usedAt" = ${NOW_UTC} WHERE "userId" = $1 AND "usedAt" IS NULL`,
        user.id,
      );
      // Expiry comes from the database clock, the same clock that checks it (PR #6 review: no app/DB skew).
      await tx.$executeRawUnsafe(
        `INSERT INTO "PasswordResetToken" (id, "userId", "tokenHash", "expiresAt", "createdAt")
         VALUES ($1, $2, $3, ${NOW_UTC} + ($4::int * interval '1 minute'), ${NOW_UTC})`,
        crypto.randomUUID(),
        user.id,
        hashResetToken(token),
        RESET_TOKEN_TTL_MINUTES,
      );
    }),
  );

  // The token is never written to the audit log.
  await logAuthEvent({ ...audit, userId: user.id, tenantId: user.tenantId, reason: normalizedPhone ? "sms_queued" : "email_queued" });

  const latestRequest = await runAsSystem(() =>
    prisma.staffRegistrationRequest.findUnique({
      where: { userId: user.id },
      select: { preferredLanguage: true },
    }),
  );

  // FRONTEND_URL is validated at startup (config/env.ts), like every other emailed/SMS link.
  const resetUrl = `${env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(token)}`;
  const targetPhone = normalizedPhone ?? user.phone;

  if (isTextLkConfigured() && targetPhone) {
    const sms = await sendPasswordResetSms(targetPhone, {
      name: user.fullName,
      resetUrl,
      expiresInMinutes: RESET_TOKEN_TTL_MINUTES,
    });
    if (sms.sent) return;
    logger.warn({ userId: user.id, reason: sms.reason }, "[PasswordReset] SMS failed, trying email fallback");
  }

  if (user.email) {
    await sendPasswordResetEmail(user.id, user.email, resetUrl, {
      name: user.fullName,
      language: latestRequest?.preferredLanguage ?? "en",
      expiresInMinutes: RESET_TOKEN_TTL_MINUTES,
    }).catch((e) => logger.warn({ err: e?.message, userId: user.id }, "[PasswordReset] email failed"));
  }
}

/** Request rows are needed for 24 hours (limits); kept 30 days for investigating abuse, then deleted. */
export const RESET_REQUEST_RETENTION_DAYS = 30;

/** Deletes old password_reset_requests rows (they hold the raw client IP). Run daily (jobs/authCleanup.job.ts). */
export async function purgeOldResetRequests(): Promise<number> {
  return prisma.$executeRawUnsafe(
    `DELETE FROM password_reset_requests WHERE created_at < ${NOW_UTC} - ($1::int * interval '1 day')`,
    RESET_REQUEST_RETENTION_DAYS,
  );
}

/**
 * Deletes rows that only matter for a short time (PR #6 review), run daily with the request purge:
 *  - reset tokens expired or used more than a day ago (kept a day so support can see what happened);
 *  - sign-in lockout rows whose window ended more than a day ago and that are not locked.
 */
export async function purgeExpiredAuthRows(): Promise<{ resetTokens: number; loginAttempts: number }> {
  const resetTokens = await prisma.$executeRawUnsafe(
    `DELETE FROM "PasswordResetToken"
      WHERE "expiresAt" < ${NOW_UTC} - interval '1 day' OR "usedAt" < ${NOW_UTC} - interval '1 day'`,
  );
  const loginAttempts = await prisma.$executeRawUnsafe(
    `DELETE FROM login_attempts
      WHERE window_start < ${NOW_UTC} - interval '1 day'
        AND (locked_until IS NULL OR locked_until < ${NOW_UTC})`,
  );
  return { resetTokens, loginAttempts };
}

// ── BE-04: validate link + reset password ────────────────────────────────

export type ResetErrorCode = "VALIDATION_ERROR" | "LINK_EXPIRED" | "PASSWORD_POLICY" | "PASSWORD_REUSED";

const RESET_ERRORS: Record<ResetErrorCode, { status: number; message: string }> = {
  VALIDATION_ERROR: { status: 422, message: "token and new_password are required" },
  LINK_EXPIRED: { status: 410, message: "This reset link has expired or was already used. Please request a new one." },
  PASSWORD_POLICY: { status: 422, message: "Password does not meet the requirements" },
  PASSWORD_REUSED: { status: 422, message: "You can't reuse one of your last 5 passwords" },
};

export class ResetError extends Error {
  public readonly status: number;
  constructor(
    public readonly code: ResetErrorCode,
    public readonly details?: Record<string, unknown>,
  ) {
    super(RESET_ERRORS[code].message);
    this.status = RESET_ERRORS[code].status;
  }
  toJSON() {
    return { success: false, code: this.code, message: this.message, ...this.details };
  }
}

/** "tech@be02.test" -> "t**h@be02.test" */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const masked = local.length <= 2 ? `${local[0]}*` : `${local[0]}${"*".repeat(Math.min(local.length - 2, 6))}${local[local.length - 1]}`;
  return `${masked}@${domain}`;
}


/** Usable token = known hash, not used, not expired. Unknown, used and expired all look the same (410). */
export async function validateResetToken(token: string): Promise<{ email_masked: string }> {
  if (!token) throw new ResetError("LINK_EXPIRED");
  const rows = await prisma.$queryRawUnsafe<Array<{ email: string | null }>>(
    `SELECT u.email FROM "PasswordResetToken" t JOIN "User" u ON u.id = t."userId"
      WHERE t."tokenHash" = $1 AND t."usedAt" IS NULL AND t."expiresAt" > ${NOW_UTC}
        AND ${RESETTABLE_ACCOUNT_SQL}`,
    hashResetToken(token),
  );
  if (!rows[0]?.email) throw new ResetError("LINK_EXPIRED");
  return { email_masked: maskEmail(rows[0].email) };
}

/**
 * Sets a new password from a reset token, in one transaction:
 * lock token row -> check usable -> policy -> account state -> last 5 passwords -> update password ->
 * save old hash to history -> burn token (and any other open tokens) -> revoke all sessions -> audit.
 * A policy or reuse failure does not burn the token, so the user can try another password.
 * The bcrypt hash is computed before the transaction, so no row lock is held while hashing.
 * Failed attempts (bad link, policy, reuse) are logged for security monitoring; the token never is.
 */
export async function resetPassword(
  token: string,
  newPassword: string,
  ctx: { ip?: string; userAgent?: string },
): Promise<void> {
  const tokenHash = hashResetToken(token);
  const failedRules = checkPasswordPolicy(newPassword);
  const newHash = failedRules.length ? null : await bcrypt.hash(newPassword, PASSWORD_BCRYPT_ROUNDS);

  let userId: string | undefined;
  try {
    const user = await prisma.$transaction(
      async (tx) => {
        // Row lock: a parallel submit with the same token waits here, then sees used_at and gets 410.
        const rows = await tx.$queryRawUnsafe<Array<{ id: string; userId: string; usable: boolean }>>(
          `SELECT id, "userId", ("usedAt" IS NULL AND "expiresAt" > ${NOW_UTC}) AS usable
             FROM "PasswordResetToken" WHERE "tokenHash" = $1 FOR UPDATE`,
          tokenHash,
        );
        const row = rows[0];
        if (!row || !row.usable) throw new ResetError("LINK_EXPIRED");
        userId = row.userId;

        if (!newHash) throw new ResetError("PASSWORD_POLICY", { failed_rules: failedRules });

        // Account state is checked here, inside the transaction, not only when the email was sent.
        const allowed = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT u.id FROM "User" u WHERE u.id = $1 AND ${RESETTABLE_ACCOUNT_SQL} FOR UPDATE`,
          row.userId,
        );
        if (allowed.length === 0) throw new ResetError("LINK_EXPIRED");
        const account = await tx.user.findUnique({
          where: { id: row.userId },
          select: { id: true, email: true, fullName: true, tenantId: true, password: true },
        });
        if (!account) throw new ResetError("LINK_EXPIRED");

        let now: Date;
        try {
          // Reuse check, history, new password, sign out everywhere, lockout lifted.
          now = await applyNewPassword(tx, account, newPassword, newHash);
        } catch (error) {
          if (error instanceof PasswordReusedError) throw new ResetError("PASSWORD_REUSED");
          throw error;
        }
        await tx.passwordResetToken.updateMany({ where: { userId: account.id, usedAt: null }, data: { usedAt: now } });

        await tx.authAuditLog.create({
          data: {
            event: "PASSWORD_RESET_COMPLETED",
            userId: account.id,
            tenantId: account.tenantId,
            emailHash: hashEmail((account.email ?? "").toLowerCase()),
            ip: ctx.ip ?? null,
            userAgent: ctx.userAgent?.slice(0, 512) ?? null,
            reason: "sessions_revoked",
          },
        });
        return account;
      },
      { timeout: 15_000 },
    );

    // Not awaited: the response must not wait for the email.
    if (user.email) {
      const email = user.email;
      setImmediate(() => {
        sendPasswordChangedEmail(user.id, email, user.fullName).catch((e) =>
          logger.warn({ err: e?.message, userId: user.id }, "[PasswordReset] password-changed email failed"),
        );
      });
    }
  } catch (error) {
    if (error instanceof ResetError) {
      logger.warn(
        { event: "PASSWORD_RESET_FAILED", reason: error.code, userId, ip: ctx.ip, failed_rules: error.details?.failed_rules },
        "[PasswordReset] reset attempt failed",
      );
    }
    throw error;
  }
}
