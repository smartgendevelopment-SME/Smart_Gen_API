import { env } from "@/config/env";
import crypto from "crypto";
import jwt, { type JwtPayload, type SignOptions } from "jsonwebtoken";

export type JwtRole = "ADMIN" | "MANAGER" | "TECHNICIAN" | "CUSTOMER" | "FRONT_DESK";

export type AccessTokenClaims = {
  sub: string;
  email: string;
  role: JwtRole;
  tenantId: string;
  shopId: string | null;
  /** Issued-at, seconds since epoch (set by jsonwebtoken). */
  iat?: number;
  /** Issued-at in milliseconds (set by signAccessToken), for an exact "sign out everywhere" cutoff. */
  iat_ms?: number;
};

/**
 * True when a token was issued before the user's "sign out everywhere" cutoff (password reset or
 * change). Compared in milliseconds, so a sign-in right after a reset (same second) is accepted.
 * Tokens from before this change have only `iat` (seconds): the cutoff is rounded up for them.
 */
export function issuedBeforeCutoff(claims: { iat?: number; iat_ms?: number }, cutoff: Date | null | undefined): boolean {
  if (!cutoff) return false;
  if (typeof claims.iat_ms === "number") return claims.iat_ms < cutoff.getTime();
  if (typeof claims.iat !== "number") return true;
  return claims.iat < Math.ceil(cutoff.getTime() / 1000);
}

export type RefreshTokenClaims = {
  sub: string;
  jti: string;
};

export function signAccessToken(
  claims: AccessTokenClaims,
  expiresIn: SignOptions["expiresIn"] = env.ACCESS_TOKEN_EXPIRY as SignOptions["expiresIn"],
): string {
  const options: SignOptions = {
    issuer: env.JWT_ISSUER,
    expiresIn,
  };

  const { iat: _iat, iat_ms: _iatMs, ...payload } = claims;
  return jwt.sign({ ...payload, iat_ms: Date.now() }, env.ACCESS_TOKEN_SECRET, options);
}

export function signRefreshToken(
  claims: RefreshTokenClaims,
  expiresIn: SignOptions["expiresIn"] = env.REFRESH_TOKEN_EXPIRY as SignOptions["expiresIn"],
): string {
  const options: SignOptions = {
    issuer: env.JWT_ISSUER,
    expiresIn,
  };

  return jwt.sign(claims, env.REFRESH_TOKEN_SECRET, options);
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  const decoded = jwt.verify(token, env.ACCESS_TOKEN_SECRET, { issuer: env.JWT_ISSUER }) as JwtPayload;

  return {
    sub: String(decoded.sub),
    email: String(decoded.email),
    role: decoded.role as JwtRole,
    tenantId: String(decoded.tenantId),
    shopId: decoded.shopId === null || decoded.shopId === undefined ? null : String(decoded.shopId),
    iat: typeof decoded.iat === "number" ? decoded.iat : undefined,
    iat_ms: typeof decoded.iat_ms === "number" ? decoded.iat_ms : undefined,
  };
}

export function verifyRefreshToken(token: string): RefreshTokenClaims {
  const decoded = jwt.verify(token, env.REFRESH_TOKEN_SECRET, { issuer: env.JWT_ISSUER }) as JwtPayload;

  return {
    sub: String(decoded.sub),
    jti: String(decoded.jti),
  };
}

// ── Registration token (BE-07) ─────────────────────────────────────────────
// Given to signed-up users who are not approved yet. Accepted ONLY by /register/* routes.
// Signed with a key derived from ACCESS_TOKEN_SECRET, so verifyAccessToken can never accept it.

export const REGISTRATION_TOKEN_TTL_SECONDS = 60 * 60; // 1 h
const REGISTRATION_AUDIENCE = "registration";

function registrationSecret(): string {
  return crypto.createHmac("sha256", env.ACCESS_TOKEN_SECRET).update("registration-token").digest("hex");
}

export function signRegistrationToken(userId: string): string {
  return jwt.sign({ sub: userId, iat_ms: Date.now() }, registrationSecret(), {
    issuer: env.JWT_ISSUER,
    audience: REGISTRATION_AUDIENCE,
    expiresIn: REGISTRATION_TOKEN_TTL_SECONDS,
  });
}

export function verifyRegistrationToken(token: string): { sub: string; iat?: number; iat_ms?: number } {
  const decoded = jwt.verify(token, registrationSecret(), {
    issuer: env.JWT_ISSUER,
    audience: REGISTRATION_AUDIENCE,
  }) as JwtPayload;
  return {
    sub: String(decoded.sub),
    iat: typeof decoded.iat === "number" ? decoded.iat : undefined,
    iat_ms: typeof decoded.iat_ms === "number" ? decoded.iat_ms : undefined,
  };
}
