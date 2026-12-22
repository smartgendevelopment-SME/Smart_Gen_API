import { env } from "@/config/env";
import { seedDefaultDepartments } from "@/services/admin/department.service";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { randomToken, sha256Base64Url } from "@/utils/crypto.util";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "@/utils/jwt.util";
import bcrypt from "bcrypt";
import { applyNewPassword, assertPasswordPolicy, PASSWORD_BCRYPT_ROUNDS } from "@/services/auth/passwordChange.service";

import { getUserBranches } from "@/services/auth/branches.service";

const BCRYPT_ROUNDS = 12;

type TokenUser = {
  id: string;
  email: string;
  role: string;
  tenantId: string;
  shopId: string | null;
};

function parseExpiry(expiry: string): number {
  const match = expiry.match(/^(\d+)([smhd])$/);
  if (!match) return 7 * 24 * 60 * 60 * 1000;
  const value = Number(match[1]);
  const unit = match[2];

  switch (unit) {
    case "s":
      return value * 1000;
    case "m":
      return value * 60 * 1000;
    case "h":
      return value * 60 * 60 * 1000;
    case "d":
    default:
      return value * 24 * 60 * 60 * 1000;
  }
}

async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export const SIGN_IN_ACCESS_TTL_SECONDS = 60 * 60; // 1 h

type SessionOptions = {
  /** Hard end of the session. When set, the refresh token expires exactly then and rotation never extends it. */
  absoluteExpiresAt?: Date;
  accessExpiresInSeconds?: number;
  extraAccessClaims?: { app_role?: string; branch_ids?: string[] };
};

export async function createTokensForUser(user: TokenUser, opts: SessionOptions = {}) {
  const accessToken = signAccessToken(
    {
      sub: user.id,
      email: user.email,
      role: user.role as any,
      tenantId: user.tenantId,
      shopId: user.shopId,
      ...opts.extraAccessClaims,
    } as any,
    opts.accessExpiresInSeconds,
  );

  const expiresAt = opts.absoluteExpiresAt ?? new Date(Date.now() + parseExpiry(env.REFRESH_TOKEN_EXPIRY));
  const refreshTtlSeconds = Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000));

  const jti = randomToken(16);
  const refreshToken = signRefreshToken({ sub: user.id, jti }, opts.absoluteExpiresAt ? refreshTtlSeconds : undefined);

  const tokenHash = sha256Base64Url(refreshToken);

  await prisma.refreshToken.create({
    data: {
      id: jti,
      userId: user.id,
      tokenHash,
      tenantId: user.tenantId,
      shopId: user.shopId,
      expiresAt,
      absoluteExpiresAt: opts.absoluteExpiresAt ?? null,
    },
  });

  return { accessToken, refreshToken, refreshExpiresAt: expiresAt };
}

/**
 * Response body of the legacy POST /auth/login for a user who has already signed in through
 * the BE-02 sign-in service (same lockout, account checks and audit). Only builds the old shape.
 */
export async function getLegacyLoginUser(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: {
      shop: {
        select: {
          shopCode: true,
          name: true,
          email: true,
          phone: true,
          address: true,
          city: true,
          country: true,
          postalCode: true,
          taxNumber: true,
          website: true
        }
      }
    },
  });

  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName || user.name,
    role: user.role,
    tenantId: user.tenantId,
    shopId: user.shopId,
    shopCode: user.shop?.shopCode ?? null,
    shopName: user.shop?.name ?? null,
    shopEmail: user.shop?.email ?? null,
    shopPhone: user.shop?.phone ?? null,
    shopAddress: user.shop?.address ?? null,
    shopCity: user.shop?.city ?? null,
    shopCountry: user.shop?.country ?? null,
    shopPostalCode: user.shop?.postalCode ?? null,
    shopTaxNumber: user.shop?.taxNumber ?? null,
    shopWebsite: user.shop?.website ?? null,
  };
}

export async function refreshSession(refreshToken: string) {
  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch {
    throw { status: 401, message: "Invalid or expired refresh token" };
  }

  const tokenHash = sha256Base64Url(refreshToken);
  const stored = await prisma.refreshToken.findUnique({
    where: { id: decoded.jti },
    include: {
      user: {
        include: {
          shop: {
            select: {
              shopCode: true,
              name: true,
              email: true,
              phone: true,
              address: true,
              city: true,
              country: true,
              postalCode: true,
              taxNumber: true,
              website: true
            }
          }
        }
      }
    },
  });

  if (!stored || stored.tokenHash !== tokenHash || stored.revokedAt || stored.expiresAt < new Date()) {
    throw { status: 401, message: "Refresh token is no longer valid" };
  }

  const user = stored.user;
  // Blocked/disabled users must not keep a session alive through refresh.
  if (!user.isActive || user.status !== "APPROVED") {
    throw { status: 401, message: "Refresh token is no longer valid" };
  }
  const tokens = await createTokensForUser(
    {
      id: user.id,
      email: user.email ?? "",
      role: user.role,
      tenantId: user.tenantId,
      shopId: user.shopId,
    },
    stored.absoluteExpiresAt
      ? {
          absoluteExpiresAt: stored.absoluteExpiresAt,
          accessExpiresInSeconds: SIGN_IN_ACCESS_TTL_SECONDS,
          extraAccessClaims: {
            app_role: user.role,
            branch_ids: (await getUserBranches(user)).map((b) => b.id),
          },
        }
      : {},
  );

  await prisma.refreshToken.update({
    where: { id: stored.id },
    data: { revokedAt: new Date() },
  });

  return {
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName || user.name || "",
      role: user.role,
      tenantId: user.tenantId,
      shopId: user.shopId,
      shopCode: user.shop?.shopCode ?? null,
      shopName: user.shop?.name ?? null,
      shopEmail: user.shop?.email ?? null,
      shopPhone: user.shop?.phone ?? null,
      shopAddress: user.shop?.address ?? null,
      shopCity: user.shop?.city ?? null,
      shopCountry: user.shop?.country ?? null,
      shopPostalCode: user.shop?.postalCode ?? null,
      shopTaxNumber: user.shop?.taxNumber ?? null,
      shopWebsite: user.shop?.website ?? null,
    },
    tokens,
  };
}

export async function logoutSession(refreshToken: string): Promise<void> {
  try {
    const decoded = verifyRefreshToken(refreshToken);
    await prisma.refreshToken.updateMany({
      where: { id: decoded.jti },
      data: { revokedAt: new Date() },
    });
  } catch {
    // Keep logout idempotent even for invalid/expired tokens.
  }
}

export async function getCurrentUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      shop: {
        select: {
          shopCode: true,
          name: true,
          email: true,
          phone: true,
          address: true,
          city: true,
          country: true,
          postalCode: true,
          taxNumber: true,
          website: true
        }
      }
    }
  });

  if (!user) {
    throw { status: 404, message: "User not found" };
  }

  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName || user.name || "",
    role: user.role,
    tenantId: user.tenantId,
    shopId: user.shopId,
    shopCode: user.shop?.shopCode ?? null,
    shopName: user.shop?.name ?? null,
    shopEmail: user.shop?.email ?? null,
    shopPhone: user.shop?.phone ?? null,
    shopAddress: user.shop?.address ?? null,
    shopCity: user.shop?.city ?? null,
    shopCountry: user.shop?.country ?? null,
    shopPostalCode: user.shop?.postalCode ?? null,
    shopTaxNumber: user.shop?.taxNumber ?? null,
    shopWebsite: user.shop?.website ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export async function createInitialAdminUser(email: string, password: string, tenantName: string) {
  assertPasswordPolicy(password);
  const existingAdmin = await prisma.user.findFirst({
    where: { role: "ADMIN" },
  });

  if (existingAdmin) {
    throw { status: 409, message: "Admin user already exists" };
  }

  const tenant = await prisma.tenant.create({
    data: { name: tenantName },
  });
  await seedDefaultDepartments(prisma, tenant.id); // BE-13

  const passwordHash = await hashPassword(password);
  const fallbackFullName = email.split("@")[0] || tenantName;
  const user = await prisma.user.create({
    data: {
      email,
      fullName: fallbackFullName,
      password: passwordHash,
      role: "ADMIN",
      status: "APPROVED",
      tenantId: tenant.id,
    },
    select: { id: true, email: true, role: true, tenantId: true, shopId: true, createdAt: true },
  });

  return user;
}

/**
 * PATCH /auth/me. Changing the password needs the current one, follows the same policy and history
 * rules as a reset, and signs the user out everywhere (this session included): they sign in again.
 */
export async function updateCurrentUser(
  userId: string,
  data: { fullName?: string; password?: string; currentPassword?: string },
): Promise<{ user: { id: string; email: string | null; fullName: string; role: string; tenantId: string; shopId: string | null }; sessionsRevoked: boolean }> {
  let newHash: string | null = null;
  if (data.password !== undefined) {
    if (typeof data.password !== "string" || !data.password) throw { status: 422, code: "VALIDATION_ERROR", message: "password must be a non-empty string" };
    if (typeof data.currentPassword !== "string" || !data.currentPassword) {
      throw { status: 422, code: "CURRENT_PASSWORD_REQUIRED", message: "current_password is required to change the password" };
    }
    assertPasswordPolicy(data.password);
    newHash = await bcrypt.hash(data.password, PASSWORD_BCRYPT_ROUNDS);
  }

  // BE-09: runs as system. It only touches the caller's own row (userId comes from the verified
  // token), and the password change also writes system-only tables (password_history,
  // RefreshToken, login_attempts) that the app_user role may not touch.
  return runAsSystem(() => prisma.$transaction(
    async (tx) => {
      if (newHash) {
        const account = await tx.user.findUnique({ where: { id: userId }, select: { id: true, email: true, password: true } });
        if (!account) throw { status: 404, message: "User not found" };
        if (!(await verifyPassword(data.currentPassword!, account.password))) {
          throw { status: 422, code: "CURRENT_PASSWORD_INCORRECT", message: "The current password is incorrect" };
        }
        await applyNewPassword(tx, account, data.password!, newHash);
      }
      const updateData: Record<string, unknown> = {};
      if (data.fullName) {
        updateData.fullName = data.fullName;
        updateData.name = data.fullName; // Sync both name fields if they exist
      }
      const user = await tx.user.update({
        where: { id: userId },
        data: updateData,
        select: { id: true, email: true, fullName: true, role: true, tenantId: true, shopId: true },
      });
      return { user, sessionsRevoked: newHash !== null };
    },
    { timeout: 15_000 },
  ));
}
