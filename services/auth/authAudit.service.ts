import type { AuthAuditEvent } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";

export type AuthAuditEntry = {
  event: AuthAuditEvent;
  emailHash: string;
  userId?: string | null;
  tenantId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** Internal reason only (e.g. unknown_email, bad_password, ACCOUNT_PENDING). Never a password. */
  reason?: string | null;
  /** Who performed the action when it is not the user themselves (e.g. the approving admin). */
  actorId?: string | null;
};

/** Writes a sign-in audit row. Never throws: a logging failure must not change the sign-in outcome. */
export async function logAuthEvent(entry: AuthAuditEntry): Promise<void> {
  try {
    await prisma.authAuditLog.create({
      data: {
        event: entry.event,
        emailHash: entry.emailHash,
        userId: entry.userId ?? null,
        tenantId: entry.tenantId ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent?.slice(0, 512) ?? null,
        reason: entry.reason ?? null,
        actorId: entry.actorId ?? null,
      },
    });
  } catch (err: any) {
    logger.warn({ event: entry.event, err: err?.message }, "[AuthAudit] failed to write audit log");
  }
}
