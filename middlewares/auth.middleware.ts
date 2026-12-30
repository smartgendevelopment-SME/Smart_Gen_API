import { Request, Response, NextFunction } from "express";
import { issuedBeforeCutoff, verifyAccessToken } from "@/utils/jwt.util";
import { AuthError } from "@/utils/authErrors";
import type { AuthRequest, AuthUser } from "@/types/auth.types";
import { prisma } from "@/db/prisma";
import { runAsSystem, runAsUser } from "@/db/rlsContext";

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, message: "Authorization header missing or malformed" });
  }

  const token = header.split(" ")[1];

  let claims;
  try {
    const claims = verifyAccessToken(token);
    if (!claims.tenantId) {
      return res.status(401).json({ success: false, message: "Invalid or expired token" });
    }
    (req as AuthRequest).user = {
      id: claims.sub,
      email: claims.email,
      role: claims.role,
      tenantId: claims.tenantId,
      shopId: claims.shopId,
    };
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }

  try {
    // System read (BE-09): a route that calls authenticate twice must not be limited by the first
    // call's context.
    const user = await runAsSystem(() =>
      prisma.user.findUnique({
        where: { id: claims.sub },
        select: { sessionsValidAfter: true, status: true, isActive: true },
      }),
    );
    if (!user) return res.status(401).json({ success: false, message: "Invalid or expired token" });
    // "Sign out everywhere": tokens issued before the user's last password reset or change are no longer valid.
    if (issuedBeforeCutoff(claims, user.sessionsValidAfter)) {
      return res.status(401).json({ success: false, code: "SESSION_REVOKED", message: "Your session has ended. Please sign in again." });
    }
    // A token stops working as soon as the account is disabled, rejected or no longer approved.
    if (user.status !== "APPROVED" || !user.isActive) {
      const err = new AuthError(user.status === "REJECTED" ? "ACCOUNT_REJECTED" : user.status === "PENDING" ? "ACCOUNT_PENDING" : "ACCOUNT_DISABLED");
      return res.status(err.status).json(err.toJSON());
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

