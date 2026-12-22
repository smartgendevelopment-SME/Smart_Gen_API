import bcrypt from "bcrypt";
import type { Prisma } from "@prisma/client";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { checkPasswordPolicy, PASSWORD_HISTORY_DEPTH, type PasswordRuleKey } from "@/utils/passwordPolicy";

/**
 * One place for setting a password (PR #6 review): every path that sets a password applies the same
 * server policy (utils/passwordPolicy.ts, the source of truth), and every path that changes the
 * password of an existing account also checks the last passwords, keeps history and signs the user
 * out everywhere.
 */
export const PASSWORD_BCRYPT_ROUNDS = 12;

export class PasswordPolicyError extends Error {
  readonly status = 422;
  readonly statusCode = 422;
  readonly code = "PASSWORD_POLICY";
  constructor(public readonly failed_rules: PasswordRuleKey[]) {
    super(`Password does not meet the requirements: ${failed_rules.join(", ")}`);
  }
  toJSON() {
    return { success: false, code: this.code, message: "Password does not meet the requirements", failed_rules: this.failed_rules };
  }
}

export class PasswordReusedError extends Error {
  readonly status = 422;
  readonly statusCode = 422;
  readonly code = "PASSWORD_REUSED";
  constructor() {
    super(`You can't reuse one of your last ${PASSWORD_HISTORY_DEPTH} passwords`);
  }
  toJSON() {
    return { success: false, code: this.code, message: this.message };
  }
}

/** Throws PasswordPolicyError (422, with failed_rules) when the password breaks the policy. */
export function assertPasswordPolicy(password: string): void {
  const failed = checkPasswordPolicy(password);
  if (failed.length) throw new PasswordPolicyError(failed);
}

/** Policy check + bcrypt hash, for a new account. */
export async function hashNewPassword(password: string): Promise<string> {
  assertPasswordPolicy(password);
  return bcrypt.hash(password, PASSWORD_BCRYPT_ROUNDS);
}

/** True when the password matches the current one or one in the user's recent history. */
export async function isRecentPassword(
  tx: Prisma.TransactionClient,
  userId: string,
  currentHash: string,
  password: string,
): Promise<boolean> {
  const history = await tx.passwordHistory.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: PASSWORD_HISTORY_DEPTH - 1,
    select: { passwordHash: true },
  });
  const recent = [currentHash, ...history.map((h) => h.passwordHash)];
  const matches = await Promise.all(recent.map((h) => bcrypt.compare(password, h).catch(() => false)));
  return matches.some(Boolean);
}

/**
 * Sets a new password on an existing account, inside the caller's transaction. The caller has
 * already checked the policy (assertPasswordPolicy) and the account, and passes the bcrypt hash,
 * which is computed before the transaction so no lock is held while hashing.
 *  - refuses the current password and the last ones (PasswordReusedError)
 *  - keeps the old hash in password_history (only as many as the reuse check needs)
 *  - signs out everywhere: refresh tokens revoked, access and registration tokens issued before now rejected
 *  - lifts any sign-in lockout for the email, so the new password works at once
 */
export async function applyNewPassword(
  tx: Prisma.TransactionClient,
  account: { id: string; email: string | null; password: string },
  newPassword: string,
  newHash: string,
): Promise<Date> {
  if (await isRecentPassword(tx, account.id, account.password, newPassword)) throw new PasswordReusedError();

  const now = new Date();
  await tx.passwordHistory.create({ data: { userId: account.id, passwordHash: account.password, createdAt: now } });
  const keep = await tx.passwordHistory.findMany({
    where: { userId: account.id },
    orderBy: { createdAt: "desc" },
    take: PASSWORD_HISTORY_DEPTH - 1,
    select: { id: true },
  });
  await tx.passwordHistory.deleteMany({ where: { userId: account.id, id: { notIn: keep.map((k) => k.id) } } });

  await tx.user.update({ where: { id: account.id }, data: { password: newHash, sessionsValidAfter: now } });
  await tx.refreshToken.updateMany({ where: { userId: account.id, revokedAt: null }, data: { revokedAt: now } });
  if (account.email) await tx.loginAttempt.deleteMany({ where: { emailHash: hashEmail(account.email.toLowerCase()) } });
  return now;
}
