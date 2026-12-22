import type { NextFunction, Request, Response } from "express";
import { logger } from "@/config/logger.config";
import { AuthError } from "@/utils/authErrors";

/**
 * PR #2 review: CSRF protection for endpoints that act on the refresh_token cookie (/auth/refresh,
 * /auth/logout). In production the cookie is SameSite=None (FE and API are on different sites), so
 * a browser would send it with a request from any site. Browsers always send Origin on such a
 * cross-site POST, so a cookie request whose Origin (or Referer) is not in CORS_ORIGIN is refused.
 *
 * Not checked:
 *  - requests that send the refresh token in the body (legacy/mobile clients): another site can't
 *    know that token, so there is nothing to forge;
 *  - requests without Origin and Referer: not sent by a browser for a cross-site POST.
 * When CORS_ORIGIN is empty outside production (local development), any origin is allowed.
 */
export function allowedOrigins(value = process.env.CORS_ORIGIN): string[] {
  return (value ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function originOf(req: Request): string | null {
  const origin = req.get("origin");
  if (origin && origin !== "null") return origin.replace(/\/+$/, "");
  if (origin === "null") return "null";
  const referer = req.get("referer");
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return "null";
  }
}

export function requireAllowedOriginForCookie(cookieName: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const bodyToken = (req.body as Record<string, unknown> | undefined)?.refreshToken;
    const usesCookie = !bodyToken && Boolean(req.cookies?.[cookieName]);
    if (!usesCookie) return next();

    const origin = originOf(req);
    if (origin === null) return next();

    const allowed = allowedOrigins();
    if (allowed.length === 0 && process.env.NODE_ENV !== "production") return next();
    if (allowed.includes(origin)) return next();

    logger.warn({ origin, path: req.originalUrl }, "[OriginCheck] cookie request from a disallowed origin");
    const err = new AuthError("ORIGIN_NOT_ALLOWED");
    return res.status(err.status).json(err.toJSON());
  };
}
