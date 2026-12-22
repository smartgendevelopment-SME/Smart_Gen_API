import type { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";

/** BE-13 audit actions. */
export type AdminAuditAction =
  | "SETUP_STEP_COMPLETED"
  | "SETUP_STEP_REOPENED"
  | "SETUP_STEP_SKIPPED"
  | "SETUP_DISMISSED"
  | "COMPANY_UPDATED"
  | "COMPANY_LOGO_UPDATED"
  | "SETTINGS_UPDATED"
  | "BRANCH_CREATED"
  | "BRANCH_UPDATED"
  | "BRANCH_DEACTIVATED"
  | "BRANCH_ACTIVATED"
  | "DEPARTMENT_CREATED"
  | "DEPARTMENT_UPDATED"
  | "DEPARTMENT_DELETED"
  | "INVITE_CREATED"
  | "INVITE_RESENT"
  | "INVITE_REVOKED"
  | "INVITE_ACCEPTED";

export type AdminAuditEntry = {
  companyId: string;
  actorId: string | null;
  action: AdminAuditAction;
  entityType: "company" | "business_settings" | "branch" | "department" | "invitation" | "setup_step";
  entityId?: string | null;
  branchId?: string | null;
  changes?: Record<string, unknown> | null;
};

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Writes an audit row. Pass the transaction client so the audit commits (or rolls back) with
 * the change itself: no change without an audit entry.
 */
export async function writeAdminAudit(db: Db, entry: AdminAuditEntry): Promise<void> {
  await db.adminAuditLog.create({
    data: {
      companyId: entry.companyId,
      actorId: entry.actorId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      branchId: entry.branchId ?? null,
      changes: (entry.changes ?? undefined) as Prisma.InputJsonValue | undefined,
      // Explicit UTC timestamp: the invitation limit counts rows of the last 24 h in SQL.
      createdAt: new Date(),
    },
  });
}

/** { field: [before, after] } for the fields that actually changed. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const key of Object.keys(after)) {
    const a = before[key] instanceof Date ? (before[key] as Date).toISOString() : before[key];
    const b = after[key] instanceof Date ? (after[key] as Date).toISOString() : after[key];
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) out[key] = [a ?? null, b ?? null];
  }
  return out;
}
