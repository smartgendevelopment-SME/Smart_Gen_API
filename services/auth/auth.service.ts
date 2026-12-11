import { env } from "@/config/env";
import { seedDefaultDepartments } from "@/services/admin/department.service";
import { prisma } from "@/db/prisma";
import { auditLog } from "@/services/audit/auditLog.service";
import { randomToken, sha256Base64Url } from "@/utils/crypto.util";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "@/utils/jwt.util";
import bcrypt from "bcrypt";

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

export async function loginUser(email: string, password: string) {
  const user = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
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

  const audit = { email, actorId: null, metadata: { source: "legacy_login" } };
  if (!user) {
    await auditLog({ ...audit, action: "LOGIN_FAILED", reason: "unknown_email" });
    throw { status: 401, code: "INVALID_CREDENTIALS", message: "Invalid credentials" };
  }

  const target = { targetType: "user" as const, targetId: user.id, tenantId: user.tenantId, branchId: user.shopId };
  const ok = await verifyPassword(password, user.password);
  if (!ok) {
    await auditLog({ ...audit, ...target, action: "LOGIN_FAILED", reason: "bad_password" });
    throw { status: 401, code: "INVALID_CREDENTIALS", message: "Invalid credentials" };
  }

  // BE-05: a self-registered account must verify its email first. Only revealed with the right password.
  if (user.status === "UNVERIFIED") {
    await auditLog({ ...audit, ...target, action: "LOGIN_FAILED", reason: "EMAIL_NOT_VERIFIED" });
    throw { status: 403, code: "EMAIL_NOT_VERIFIED", message: "Please verify your email address before signing in" };
  }

  if (!user.isActive || !user.tenantId) {
    await auditLog({ ...audit, ...target, action: "LOGIN_FAILED", reason: "inactive" });
    throw { status: 401, code: "INVALID_CREDENTIALS", message: "Invalid credentials" };
  }

  const tokens = await createTokensForUser({
    id: user.id,
    email: user.email ?? email,
    role: user.role,
    tenantId: user.tenantId,
    shopId: user.shopId,
  });

  await auditLog({ ...audit, ...target, actorId: user.id, action: "LOGIN_SUCCESS" });

  return {
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName || user.name,
      role: user.role,
      tenantId: user.tenantId,
      shopId: user.shopId,
      shopCode: (user as any).shop?.shopCode ?? null,
      shopName: (user as any).shop?.name ?? null,
      shopEmail: (user as any).shop?.email ?? null,
      shopPhone: (user as any).shop?.phone ?? null,
      shopAddress: (user as any).shop?.address ?? null,
      shopCity: (user as any).shop?.city ?? null,
      shopCountry: (user as any).shop?.country ?? null,
      shopPostalCode: (user as any).shop?.postalCode ?? null,
      shopTaxNumber: (user as any).shop?.taxNumber ?? null,
      shopWebsite: (user as any).shop?.website ?? null,
    },
    tokens,
  };
}

export async function refreshSession(refreshToken: string) {
  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch {
    throw { status: 401, code: "SESSION_EXPIRED", message: "Invalid or expired refresh token" };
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
    throw { status: 401, code: "SESSION_EXPIRED", message: "Refresh token is no longer valid" };
  }

  const user = stored.user;
  if (user.status === "UNVERIFIED") {
    throw { status: 403, code: "EMAIL_NOT_VERIFIED", message: "Account is not verified or active" }; // BE-05
  }
  // Blocked/disabled users must not keep a session alive through refresh.
  if (!user.isActive || user.status !== "APPROVED" || !user.tenantId) {
    throw { status: 401, code: "SESSION_EXPIRED", message: "Refresh token is no longer valid" };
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
    throw { status: 404, code: "USER_NOT_FOUND", message: "User not found" };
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
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email,
        fullName: fallbackFullName,
        password: passwordHash,
        role: "ADMIN",
        tenantId: tenant.id,
      },
      select: { id: true, email: true, role: true, tenantId: true, shopId: true, createdAt: true },
    });
    await auditLog(
      { action: "ACCOUNT_CREATED", actorId: created.id, targetType: "user", targetId: created.id, tenantId: tenant.id, email, metadata: { source: "init_admin", role: "ADMIN" } },
      tx,
    );
    return created;
  });

  return user;
}

export async function updateCurrentUser(userId: string, data: { fullName?: string; password?: string }) {
  const updateData: any = {};
  
  if (data.fullName) {
    updateData.fullName = data.fullName;
    updateData.name = data.fullName; // Sync both name fields if they exist
  }
  
  if (data.password) {
    updateData.password = await hashPassword(data.password);
  }

  const user = await prisma.user.update({
    where: { id: userId },
    data: updateData,
    select: { id: true, email: true, fullName: true, role: true, tenantId: true, shopId: true }
  });

  return user;
}
