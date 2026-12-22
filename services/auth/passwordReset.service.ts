import crypto from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { normaliseEmail } from "@/services/auth/signIn.service";
import { logAuthEvent } from "@/services/auth/authAudit.service";
import { sendPasswordChangedEmail, sendPasswordResetEmail } from "@/services/email/email.service";
import { checkPasswordPolicy, PASSWORD_HISTORY_DEPTH } from "@/utils/passwordPolicy";

export const RESET_COOLDOWN_SECONDS = 45;
export const RESET_DAILY_LIMIT_PER_EMAIL = 5;
export const RESET_HOURLY_LIMIT_PER_IP = 20;
export const RESET_TOKEN_TTL_MINUTES = 30;

/** Account statuses that may receive a reset email. Rejected and disabled accounts never do. */
const ELIGIBLE_STATUSES = ["APPROVED", "PENDING", "REGISTERED"];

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
export async function requestPasswordReset(rawEmail: string, ctx: { ip: string; userAgent?: string }): Promise<void> {
  const email = normaliseEmail(rawEmail);
  const emailHash = hashEmail(email);

  await prisma.$transaction(async (tx) => {
    // Serialise requests per IP and per email, so parallel requests can't all pass the cooldown or
    // the hourly IP limit (PR #5 review). Always IP first, then email: one order, no deadlocks.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pwreset-ip:${ctx.ip}`);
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
      ctx.ip,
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
      ctx.ip,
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

  // Not awaited: the response must not wait for (or depend on) the account lookup or the email.
  setImmediate(() => {
    issueResetToken(email, emailHash, ctx).catch((e) =>
      logger.error({ err: e?.message }, "[PasswordReset] background processing failed"),
    );
  });
}

async function issueResetToken(email: string, emailHash: string, ctx: { ip: string; userAgent?: string }) {
  const audit = { event: "PASSWORD_RESET_REQUESTED" as const, emailHash, ip: ctx.ip, userAgent: ctx.userAgent };

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, fullName: true, tenantId: true, status: true },
  });
  if (!user || !user.email) {
    await logAuthEvent({ ...audit, reason: "unknown_email" });
    return;
  }
  if (!ELIGIBLE_STATUSES.includes(user.status)) {
    await logAuthEvent({ ...audit, userId: user.id, tenantId: user.tenantId, reason: `not_sent:status_${user.status}` });
    return;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    // A new request makes every older, unused link stop working.
    await tx.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: now },
    });
    await tx.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashResetToken(token),
        expiresAt: new Date(now.getTime() + RESET_TOKEN_TTL_MINUTES * 60 * 1000),
      },
    });
  });

  // The token is never written to the audit log.
  await logAuthEvent({ ...audit, userId: user.id, tenantId: user.tenantId, reason: "email_queued" });

  const latestRequest = await prisma.staffRegistrationRequest.findUnique({
    where: { userId: user.id },
    select: { preferredLanguage: true },
  });

  const resetUrl = `${process.env.APP_URL ?? ""}/auth/reset-password?token=${encodeURIComponent(token)}`;
  await sendPasswordResetEmail(user.id, user.email, resetUrl, {
    name: user.fullName,
    language: latestRequest?.preferredLanguage ?? "en",
    expiresInMinutes: RESET_TOKEN_TTL_MINUTES,
  }).catch((e) => logger.warn({ err: e?.message, userId: user.id }, "[PasswordReset] email failed"));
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

/**
 * An account may finish a reset only while it is not rejected or disabled (PR #5 review): a user
 * disabled after the link was sent can't use it. Same 410 as an expired link, so nothing is revealed.
 */
const RESETTABLE_ACCOUNT_SQL = `u.status::text IN ('APPROVED', 'PENDING', 'REGISTERED') AND NOT (u.status = 'APPROVED' AND u."isActive" = false)`;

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
 * lock token row -> check usable -> policy -> last 5 passwords -> update password ->
 * save old hash to history -> burn token (and any other open tokens) -> revoke all sessions -> audit.
 * A policy or reuse failure does not burn the token, so the user can try another password.
 */
export async function resetPassword(
  token: string,
  newPassword: string,
  ctx: { ip?: string; userAgent?: string },
): Promise<void> {
  const tokenHash = hashResetToken(token);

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

      const failed = checkPasswordPolicy(newPassword);
      if (failed.length) throw new ResetError("PASSWORD_POLICY", { failed_rules: failed });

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

      // Current password + the previous ones, newest first: PASSWORD_HISTORY_DEPTH in total.
      const history = await tx.passwordHistory.findMany({
        where: { userId: account.id },
        orderBy: { createdAt: "desc" },
        take: PASSWORD_HISTORY_DEPTH - 1,
        select: { passwordHash: true },
      });
      const recent = [account.password, ...history.map((h) => h.passwordHash)];
      const matches = await Promise.all(recent.map((h) => bcrypt.compare(newPassword, h).catch(() => false)));
      if (matches.some(Boolean)) throw new ResetError("PASSWORD_REUSED");

      const now = new Date();
      const newHash = await bcrypt.hash(newPassword, 12);

      await tx.passwordHistory.create({ data: { userId: account.id, passwordHash: account.password, createdAt: now } });
      // Keep only what the reuse check needs.
      const keep = await tx.passwordHistory.findMany({
        where: { userId: account.id },
        orderBy: { createdAt: "desc" },
        take: PASSWORD_HISTORY_DEPTH - 1,
        select: { id: true },
      });
      await tx.passwordHistory.deleteMany({ where: { userId: account.id, id: { notIn: keep.map((k) => k.id) } } });

      // Sign out everywhere: refresh tokens revoked, access tokens issued before now rejected.
      await tx.user.update({
        where: { id: account.id },
        data: { password: newHash, sessionsValidAfter: now },
      });
      await tx.passwordResetToken.updateMany({ where: { userId: account.id, usedAt: null }, data: { usedAt: now } });
      await tx.refreshToken.updateMany({ where: { userId: account.id, revokedAt: null }, data: { revokedAt: now } });
      // The new password works at once: any sign-in lockout for this email is lifted.
      if (account.email) await tx.loginAttempt.deleteMany({ where: { emailHash: hashEmail(account.email.toLowerCase()) } });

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
}
