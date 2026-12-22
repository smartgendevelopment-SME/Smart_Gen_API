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
    .createHmac("sha256", env.EMAIL_HASH_SECRET || env.ACCESS_TOKEN_SECRET)
    .update(`login-email:${normalisedEmail}`)
    .digest("hex");
}

// All time maths happens in Postgres in UTC: Prisma stores TIMESTAMP(3) without a zone as UTC,
// so mixing JS Dates with the server's local now() would skew lock expiry.
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Reserves one sign-in attempt for (email, ip) before the password is checked, in one statement,
 * so parallel requests can't all pass a separate "is it locked?" check (PR #2 review: lockout race).
 *
 * - While a lock is active nothing is counted and the attempt is refused.
 * - Otherwise the attempt is counted now. If it is beyond MAX_FAILED_ATTEMPTS (only possible when
 *   requests run in parallel), the lock starts at once and this attempt is refused too.
 * - A fresh window starts when the old one is older than ATTEMPT_WINDOW_SECONDS or a previous lock
 *   has expired, so a lock can never be permanent.
 * A successful sign-in deletes the row (clearFailedAttempts), so reserved attempts of a correct
 * password never count against the user.
 */
export async function reserveAttempt(
  emailHash: string,
  ip: string,
): Promise<{ allowed: boolean; attempt: number; retryAfterSeconds: number }> {
  const reset = `(login_attempts.window_start < ${NOW_UTC} - ($4::int * interval '1 second')
                  OR (login_attempts.locked_until IS NOT NULL AND login_attempts.locked_until <= ${NOW_UTC}))`;
  const lockedNow = `(login_attempts.locked_until IS NOT NULL AND login_attempts.locked_until > ${NOW_UTC})`;

  const rows = await prisma.$queryRawUnsafe<Array<{ failed_count: number; remaining: number | null }>>(
    `WITH up AS (
       INSERT INTO login_attempts (id, email_hash, ip, failed_count, window_start, locked_until, updated_at)
       VALUES ($1, $2, $3, 1, ${NOW_UTC}, NULL, ${NOW_UTC})
       ON CONFLICT (email_hash, ip) DO UPDATE SET
         failed_count = CASE WHEN ${reset} THEN 1
                             WHEN ${lockedNow} THEN login_attempts.failed_count
                             ELSE login_attempts.failed_count + 1 END,
         window_start = CASE WHEN ${reset} THEN ${NOW_UTC} ELSE login_attempts.window_start END,
         locked_until = CASE WHEN ${reset} THEN NULL
                             WHEN ${lockedNow} THEN login_attempts.locked_until
                             WHEN login_attempts.failed_count + 1 > $5::int
                               THEN ${NOW_UTC} + ($6::int * interval '1 second')
                             ELSE login_attempts.locked_until END,
         updated_at = ${NOW_UTC}
       RETURNING failed_count, locked_until
     )
     SELECT failed_count,
            CASE WHEN locked_until > ${NOW_UTC}
                 THEN CEIL(EXTRACT(EPOCH FROM (locked_until - ${NOW_UTC})))::int END AS remaining
       FROM up`,
    crypto.randomUUID(),
    emailHash,
    ip,
    ATTEMPT_WINDOW_SECONDS,
    MAX_FAILED_ATTEMPTS,
    LOCK_SECONDS,
  );

  const row = rows[0];
  const remaining = row.remaining ?? 0;
  return { allowed: remaining <= 0, attempt: row.failed_count, retryAfterSeconds: remaining };
}

/**
 * Called after a reserved attempt turned out to be a failure. Starts the lock when this was the
 * MAX_FAILED_ATTEMPTS-th failure of the window. Returns whether this call started the lock.
 */
export async function recordFailedAttempt(
  emailHash: string,
  ip: string,
): Promise<{ lockedNow: boolean; lockSeconds: number }> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `UPDATE login_attempts
        SET locked_until = ${NOW_UTC} + ($3::int * interval '1 second'), updated_at = ${NOW_UTC}
      WHERE email_hash = $1 AND ip = $2
        AND failed_count >= $4::int
        AND (locked_until IS NULL OR locked_until <= ${NOW_UTC})
      RETURNING id`,
    emailHash,
    ip,
    LOCK_SECONDS,
    MAX_FAILED_ATTEMPTS,
  );
  return { lockedNow: rows.length > 0, lockSeconds: LOCK_SECONDS };
}

/**
 * Gives back a reserved attempt that was not a failed guess: the password was correct but the
 * account can't sign in yet (pending, rejected, disabled, unverified). Checking "am I approved
 * yet?" must never lock the user out.
 */
export async function releaseAttempt(emailHash: string, ip: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE login_attempts SET failed_count = GREATEST(failed_count - 1, 0), updated_at = ${NOW_UTC}
      WHERE email_hash = $1 AND ip = $2`,
    emailHash,
    ip,
  );
}

export async function clearFailedAttempts(emailHash: string, ip: string): Promise<void> {
  await prisma.loginAttempt.deleteMany({ where: { emailHash, ip } });
}
