import { Request, Response, NextFunction } from "express";
import { verifyAccessToken } from "@/utils/jwt.util";
import type { AuthRequest, AuthUser } from "@/types/auth.types";
import { prisma } from "@/db/prisma";
import { runAsSystem, runAsUser } from "@/db/rlsContext";

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, code: "UNAUTHORIZED", message: "Authorization header missing or malformed" });
  }

  const token = header.split(" ")[1];

  let claims;
  try {
    claims = verifyAccessToken(token);
  } catch (error) {
    return res.status(401).json({ success: false, code: "UNAUTHORIZED", message: "Invalid or expired token" });
  }

  // "Sign out everywhere": tokens issued before the user's last password reset are no longer valid.
  try {
    // System read: a route that calls authenticate twice must not be limited by the first call's context.
    const user = await runAsSystem(() =>
      prisma.user.findUnique({ where: { id: claims.sub }, select: { sessionsValidAfter: true } }),
    );
    if (!user) return res.status(401).json({ success: false, code: "UNAUTHORIZED", message: "Invalid or expired token" });
    // iat has 1-second precision: round the cutoff up so a token from the same second as the reset is rejected too.
    const cutoff = user.sessionsValidAfter ? Math.ceil(user.sessionsValidAfter.getTime() / 1000) : 0;
    if (!claims.iat || claims.iat < cutoff) {
      return res.status(401).json({ success: false, code: "SESSION_REVOKED", message: "Your session has ended. Please sign in again." });
    }
  } catch (error) {
    return next(error);
  }

  (req as AuthRequest).user = {
    id: claims.sub,
    email: claims.email,
    role: claims.role,
    tenantId: claims.tenantId,
    shopId: claims.shopId,
  };
  // BE-09: from here on, every query of this request runs under row-level security for this user.
  return runAsUser(claims.sub, () => next());
}

export function authorizeRoles(...roles: Array<AuthUser["role"]>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthRequest;
    if (!authReq.user) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    if (!roles.includes(authReq.user.role)) {
      return res.status(403).json({ success: false, message: "Insufficient permissions" });
    }

    return next();
  };
}

