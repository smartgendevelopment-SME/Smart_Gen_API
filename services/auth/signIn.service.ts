import bcrypt from "bcrypt";
import crypto from "crypto";
import { prisma } from "@/db/prisma";
import { AuthError, type AuthErrorCode } from "@/utils/authErrors";
import { createTokensForUser, SIGN_IN_ACCESS_TTL_SECONDS } from "@/services/auth/auth.service";
import { getUserBranches, type BranchSummary } from "@/services/auth/branches.service";
import { signRegistrationToken, REGISTRATION_TOKEN_TTL_SECONDS } from "@/utils/jwt.util";
import { logAuthEvent } from "@/services/auth/authAudit.service";
import {
  clearFailedAttempts,
  hashEmail,
  recordFailedAttempt,
  releaseAttempt,
  reserveAttempt,
} from "@/services/auth/loginAttempt.service";

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 h
export const REMEMBER_ME_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Compared against when the email is unknown, so that path costs the same bcrypt work
// as a wrong password (no timing leak of account existence). Cost 12 matches BCRYPT_ROUNDS.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 12);

/** ip: stored in audit rows. ipKey: rate-limit / lockout key (IPv6 grouped by /56); defaults to ip. */
export type SignInContext = { ip: string; ipKey?: string; userAgent?: string };

export type SignInResult = {
  session: { access_token: string; expires_at: number };
  user: { id: string; full_name: string; status: string };
  role: string;
  branches: BranchSummary[];
  refreshToken: string;
  refreshExpiresAt: Date;
};

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function signIn(
  input: { email: string; password: string; rememberMe: boolean },
  ctx: SignInContext,
): Promise<SignInResult> {
  const email = normaliseEmail(input.email);
  const emailHash = hashEmail(email);
  const audit = { emailHash, ip: ctx.ip, userAgent: ctx.userAgent };
  const ipKey = ctx.ipKey ?? ctx.ip;

  // 1. Lockout: reserve this attempt atomically and refuse before looking at the password at all.
  //    Counting before the password check means parallel requests get at most 5 guesses.
  const slot = await reserveAttempt(emailHash, ipKey);
  if (!slot.allowed) {
    await logAuthEvent({ ...audit, event: "LOGIN_LOCKED", reason: "attempt_while_locked" });
    throw new AuthError("TOO_MANY_ATTEMPTS", { retry_after_seconds: slot.retryAfterSeconds });
  }

  // 2. Credentials. Always run bcrypt, even for an unknown email.
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      fullName: true,
      name: true,
      password: true,
      role: true,
      tenantId: true,
      shopId: true,
      isActive: true,
      isEmailVerified: true,
      isSuperAdmin: true,
      status: true,
      _count: { select: { emailVerificationTokens: true } },
    },
  });

  const passwordOk = await bcrypt.compare(input.password, user?.password ?? DUMMY_PASSWORD_HASH);

  if (!user || !passwordOk) {
    const { lockedNow, lockSeconds } = await recordFailedAttempt(emailHash, ipKey);
    await logAuthEvent({
      ...audit,
      event: "LOGIN_FAILED",
      userId: user?.id,
      tenantId: user?.tenantId,
      reason: user ? "bad_password" : "unknown_email",
    });
    if (lockedNow) {
      await logAuthEvent({
        ...audit,
        event: "LOGIN_LOCKED",
        userId: user?.id,
        tenantId: user?.tenantId,
        reason: `threshold_reached:${lockSeconds}s`,
      });
    }
    throw new AuthError("INVALID_CREDENTIALS");
  }

  // 3. Account state. Only revealed to someone who knows the password.
  const blocked = accountBlockReason(user);
  if (blocked) {
    await releaseAttempt(emailHash, ipKey);
    await logAuthEvent({ ...audit, event: "LOGIN_FAILED", userId: user.id, tenantId: user.tenantId, reason: blocked });
    // Users still in the registration flow get a token that only works on /register/* (BE-07).
    if (REGISTRATION_FLOW_CODES.includes(blocked)) {
      throw new AuthError(blocked, {
        registration_token: signRegistrationToken(user.id),
        registration_token_expires_in: REGISTRATION_TOKEN_TTL_SECONDS,
      });
    }
    throw new AuthError(blocked);
  }

  // 4. Success.
  if (!user.tenantId) {
    await releaseAttempt(emailHash, ipKey);
    throw new AuthError("ACCOUNT_DISABLED");
  }
  const tenantId = user.tenantId;
  await clearFailedAttempts(emailHash, ipKey);

  const branches = await getUserBranches({ ...user, tenantId });
  const sessionTtl = input.rememberMe ? REMEMBER_ME_SESSION_TTL_MS : SESSION_TTL_MS;
  const tokens = await createTokensForUser(
    { id: user.id, email, role: user.role, tenantId, shopId: user.shopId },
    {
      absoluteExpiresAt: new Date(Date.now() + sessionTtl),
      accessExpiresInSeconds: SIGN_IN_ACCESS_TTL_SECONDS,
      extraAccessClaims: { app_role: user.role, branch_ids: branches.map((b) => b.id) },
    },
  );

  await logAuthEvent({
    ...audit,
    event: "LOGIN_SUCCESS",
    userId: user.id,
    tenantId: user.tenantId,
    reason: input.rememberMe ? "remember_me" : null,
  });

  return {
    session: {
      access_token: tokens.accessToken,
      expires_at: Math.floor(Date.now() / 1000) + SIGN_IN_ACCESS_TTL_SECONDS,
    },
    user: { id: user.id, full_name: user.fullName || user.name || "", status: user.status },
    role: user.role,
    branches,
    refreshToken: tokens.refreshToken,
    refreshExpiresAt: tokens.refreshExpiresAt,
  };
}

const REGISTRATION_FLOW_CODES: AuthErrorCode[] = ["REGISTRATION_INCOMPLETE", "ACCOUNT_PENDING", "ACCOUNT_REJECTED"];

function accountBlockReason(user: {
  status: string;
  isActive: boolean;
  isEmailVerified: boolean;
  _count: { emailVerificationTokens: number };
}): AuthErrorCode | null {
  if (user.status === "UNVERIFIED") return "EMAIL_NOT_VERIFIED";
  if (user.status === "REGISTERED") return "REGISTRATION_INCOMPLETE";
  if (user.status === "PENDING") return "ACCOUNT_PENDING";
  if (user.status === "REJECTED") return "ACCOUNT_REJECTED";
  if (user.status === "DISABLED" || !user.isActive) return "ACCOUNT_DISABLED";
  // Only accounts that were sent a verification email must complete it
  // (admin-created staff never receive one and are verified by the admin creating them).
  if (!user.isEmailVerified && user._count.emailVerificationTokens > 0) return "EMAIL_NOT_VERIFIED";
  return null;
}