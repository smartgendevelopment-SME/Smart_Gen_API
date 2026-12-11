import bcrypt from "bcrypt";
import crypto from "crypto";
import { prisma } from "@/db/prisma";
import { AuthError, type AuthErrorCode } from "@/utils/authErrors";
import { createTokensForUser, SIGN_IN_ACCESS_TTL_SECONDS } from "@/services/auth/auth.service";
import { getUserBranches, type BranchSummary } from "@/services/auth/branches.service";
import { signRegistrationToken, REGISTRATION_TOKEN_TTL_SECONDS } from "@/utils/jwt.util";
import { auditLog } from "@/services/audit/auditLog.service";
import {
  clearFailedAttempts,
  getLockRemainingSeconds,
  hashEmail,
  recordFailedAttempt,
} from "@/services/auth/loginAttempt.service";

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 h
export const REMEMBER_ME_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Compared against when the email is unknown, so that path costs the same bcrypt work
// as a wrong password (no timing leak of account existence). Cost 12 matches BCRYPT_ROUNDS.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 12);

export type SignInContext = { ip: string; userAgent?: string };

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
  const audit = { emailHash, ip: ctx.ip, userAgent: ctx.userAgent, metadata: { source: "sign_in" } };

  // 1. Lockout: refuse before looking at the password at all.
  const lockRemaining = await getLockRemainingSeconds(emailHash, ctx.ip);
  if (lockRemaining > 0) {
    // The lockout itself was logged once (LOGIN_LOCKED) when it started; refused attempts are failures.
    await auditLog({ ...audit, action: "LOGIN_FAILED", reason: "locked" });
    throw new AuthError("TOO_MANY_ATTEMPTS", { retry_after_seconds: lockRemaining });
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
    const { lockedNow, lockSeconds } = await recordFailedAttempt(emailHash, ctx.ip);
    const target = user ? { targetType: "user" as const, targetId: user.id, tenantId: user.tenantId, branchId: user.shopId } : {};
    await auditLog({ ...audit, ...target, action: "LOGIN_FAILED", reason: user ? "bad_password" : "unknown_email" });
    if (lockedNow) {
      await auditLog({
        ...audit,
        ...target,
        action: "LOGIN_LOCKED",
        reason: "threshold_reached",
        metadata: { source: "sign_in", lock_seconds: lockSeconds },
      });
    }
    throw new AuthError("INVALID_CREDENTIALS");
  }

  // 3. Account state. Only revealed to someone who knows the password.
  const blocked = accountBlockReason(user);
  if (blocked) {
    await auditLog({ ...audit, action: "LOGIN_FAILED", targetType: "user", targetId: user.id, tenantId: user.tenantId, branchId: user.shopId, reason: blocked });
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
  await clearFailedAttempts(emailHash, ctx.ip);

  const branches = await getUserBranches(user);
  const sessionTtl = input.rememberMe ? REMEMBER_ME_SESSION_TTL_MS : SESSION_TTL_MS;
  const tokens = await createTokensForUser(
    // tenantId is set: accountBlockReason refuses accounts without a company.
    { id: user.id, email, role: user.role, tenantId: user.tenantId!, shopId: user.shopId },
    {
      absoluteExpiresAt: new Date(Date.now() + sessionTtl),
      accessExpiresInSeconds: SIGN_IN_ACCESS_TTL_SECONDS,
      extraAccessClaims: { app_role: user.role, branch_ids: branches.map((b) => b.id) },
    },
  );

  await auditLog({
    ...audit,
    action: "LOGIN_SUCCESS",
    actorId: user.id,
    targetType: "user",
    targetId: user.id,
    tenantId: user.tenantId,
    branchId: user.shopId,
    metadata: { source: "sign_in", remember_me: input.rememberMe },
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
  tenantId: string | null;
  status: string;
  isActive: boolean;
  isEmailVerified: boolean;
  _count: { emailVerificationTokens: number };
}): AuthErrorCode | null {
  // BE-05: a self-registered account must enter its email code before anything else.
  if (user.status === "UNVERIFIED") return "EMAIL_NOT_VERIFIED";
  if (user.status === "REGISTERED") return "REGISTRATION_INCOMPLETE";
  if (user.status === "PENDING") return "ACCOUNT_PENDING";
  if (user.status === "REJECTED") return "ACCOUNT_REJECTED";
  if (user.status === "DISABLED" || !user.isActive || !user.tenantId) return "ACCOUNT_DISABLED";
  // Only accounts that were sent a verification email must complete it
  // (admin-created staff never receive one and are verified by the admin creating them).
  if (!user.isEmailVerified && user._count.emailVerificationTokens > 0) return "EMAIL_NOT_VERIFIED";
  return null;
}
