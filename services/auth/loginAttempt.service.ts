import crypto from "crypto";
import { env } from "@/config/env";
import { prisma } from "@/db/prisma";

export const MAX_FAILED_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_SECONDS = 15 * 60;
export const LOCK_SECONDS = 15 * 60;

/**
 * Keyed hash so login_attempts / auth_audit_logs never hold a raw email,
 * and the hashes can't be reversed with a dictionary of known emails.
 */
export function hashEmail(normalisedEmail: string): string {
  return crypto
    .createHmac("sha256", env.ACCESS_TOKEN_SECRET)
    .update(`login-email:${normalisedEmail}`)
    .digest("hex");
}

// All time maths happens in Postgres in UTC: Prisma stores TIMESTAMP(3) without a zone as UTC,
// so mixing JS Dates with the server's local now() would skew lock expiry.
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Seconds until the (email, ip) lock lifts, or 0 if not locked. */
export async function getLockRemainingSeconds(emailHash: string, ip: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ remaining: number }>>(
    `SELECT CEIL(EXTRACT(EPOCH FROM (locked_until - ${NOW_UTC})))::int AS remaining
       FROM login_attempts
      WHERE email_hash = $1 AND ip = $2 AND locked_until > ${NOW_UTC}`,
    emailHash,
    ip,
  );
  return rows[0]?.remaining ?? 0;
}

/**
 * Atomically count a failure. A fresh window starts when the old one is older than
 * ATTEMPT_WINDOW_SECONDS or a previous lock has expired, so a lock can never be permanent.
 * Returns whether this failure triggered a lock.
 */
export async function recordFailedAttempt(
  emailHash: string,
  ip: string,
): Promise<{ failedCount: number; lockedNow: boolean; lockSeconds: number }> {
  const reset = `(login_attempts.window_start < ${NOW_UTC} - ($4::int * interval '1 second')
                  OR (login_attempts.locked_until IS NOT NULL AND login_attempts.locked_until <= ${NOW_UTC}))`;

  const rows = await prisma.$queryRawUnsafe<Array<{ failed_count: number; locked: boolean }>>(
    `INSERT INTO login_attempts (id, email_hash, ip, failed_count, window_start, locked_until, updated_at)
     VALUES ($1, $2, $3, 1, ${NOW_UTC}, NULL, ${NOW_UTC})
     ON CONFLICT (email_hash, ip) DO UPDATE SET
       failed_count = CASE WHEN ${reset} THEN 1 ELSE login_attempts.failed_count + 1 END,
       window_start = CASE WHEN ${reset} THEN ${NOW_UTC} ELSE login_attempts.window_start END,
       locked_until = CASE
                        WHEN ${reset} THEN NULL
                        WHEN login_attempts.failed_count + 1 >= $5::int
                          THEN ${NOW_UTC} + ($6::int * interval '1 second')
                        ELSE login_attempts.locked_until
                      END,
       updated_at = ${NOW_UTC}
     RETURNING failed_count, (locked_until IS NOT NULL AND locked_until > ${NOW_UTC}) AS locked`,
    crypto.randomUUID(),
    emailHash,
    ip,
    ATTEMPT_WINDOW_SECONDS,
    MAX_FAILED_ATTEMPTS,
    LOCK_SECONDS,
  );

  const row = rows[0];
  return {
    failedCount: row.failed_count,
    lockedNow: row.locked && row.failed_count === MAX_FAILED_ATTEMPTS,
    lockSeconds: LOCK_SECONDS,
  };
}

export async function clearFailedAttempts(emailHash: string, ip: string): Promise<void> {
  await prisma.loginAttempt.deleteMany({ where: { emailHash, ip } });
}
