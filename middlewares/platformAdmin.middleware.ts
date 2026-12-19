import { Request, Response, NextFunction } from "express";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import type { AuthRequest } from "@/types/auth.types";

/**
 * Platform operator (SmartGen staff) check, for endpoints that show data from every company.
 * Use after `authenticate`. A shop ADMIN is not enough: the signed-in user's current email
 * (read from the database, not the token) must be in PLATFORM_ADMIN_EMAILS (comma-separated),
 * and the account must be active. An empty or missing list lets nobody in.
 */
export function platformAdminEmails(): Set<string> {
  return new Set(
    (process.env.PLATFORM_ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export async function requirePlatformAdmin(req: Request, res: Response, next: NextFunction) {
  const authUser = (req as AuthRequest).user;
  if (!authUser) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: authUser.id },
      select: { email: true, isActive: true },
    });
    const email = user?.email?.trim().toLowerCase();
    if (!user || !user.isActive || !email || !platformAdminEmails().has(email)) {
      logger.warn({ userId: authUser.id, path: req.originalUrl }, "[PlatformAdmin] access refused");
      return res.status(403).json({ success: false, code: "PLATFORM_ADMIN_REQUIRED", message: "Insufficient permissions" });
    }
    return next();
  } catch (error: any) {
    logger.error(`[PlatformAdmin] -> ${error.message}`);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}
