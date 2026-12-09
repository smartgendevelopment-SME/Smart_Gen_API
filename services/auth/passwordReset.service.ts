import crypto from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { normaliseEmail } from "@/services/auth/signIn.service";
import { logAuthEvent } from "@/services/auth/authAudit.service";
import { sendPasswordResetEmail } from "@/services/email/email.service";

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
    // Serialise requests for the same email, so two parallel requests can't both pass the cooldown.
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
                   ORDER BY created_at DESC LIMIT $4) recent) AS day_retry,
         (SELECT count(*)::int FROM password_reset_requests
           WHERE ip = $2 AND created_at > ${NOW_UTC} - interval '1 hour') AS ip_count,
         (SELECT CEIL(EXTRACT(EPOCH FROM (min(created_at) + interval '1 hour' - ${NOW_UTC})))::int
            FROM (SELECT created_at FROM password_reset_requests
                   WHERE ip = $2 AND created_at > ${NOW_UTC} - interval '1 hour'
                   ORDER BY created_at DESC LIMIT $5) recent) AS ip_retry`,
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

/**
 * Sets a new password from a reset token. Single use: the token is claimed with a conditional
 * update, so two parallel calls can't both succeed.
 */
export async function completePasswordReset(token: string, newPassword: string): Promise<void> {
  const stored = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashResetToken(token) } });
  if (!stored || stored.usedAt || stored.expiresAt < new Date()) {
    throw { status: 400, message: "Invalid or expired reset token" };
  }

  const passwordHash = await bcrypt.hash(newPassword, 12);
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: stored.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw { status: 400, message: "Invalid or expired reset token" };
    await tx.user.update({ where: { id: stored.userId }, data: { password: passwordHash } });
  });
}
