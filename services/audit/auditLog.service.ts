import type { AuthAuditEvent, Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { getRequestContext } from "@/utils/requestContext";
import { getDbContext } from "@/db/rlsContext";

/**
 * BE-10: the one place auth and registration events are written to auth_audit_logs.
 *
 * Rules:
 *  - one call per event, at the point the event is final (inside the transaction that makes the
 *    change, when there is one, so the change and its audit row commit or fail together);
 *  - never a password, token, code or email: emails are passed as `email` and stored only as an
 *    HMAC (email_hash); metadata keeps only whitelisted keys with short, email-free values;
 *  - IP and user agent come from the request (X-Forwarded-For through the trusted proxy).
 */

export const AUTH_AUDIT_ACTIONS = [
  "LOGIN_SUCCESS",
  "LOGIN_FAILED",
  "LOGIN_LOCKED",
  "PASSWORD_RESET_REQUESTED",
  "PASSWORD_RESET_COMPLETED",
  "ACCOUNT_CREATED",
  "EMAIL_VERIFIED",
  "REGISTRATION_SUBMITTED",
  "REQUEST_APPROVED",
  "REQUEST_REJECTED",
  "ROLE_CHANGED",
] as const satisfies readonly AuthAuditEvent[];

export type AuditTargetType = "user" | "registration_request" | "onboarding_request";

/** The only metadata keys that are ever stored. Anything else is dropped (and the key name logged). */
export const AUDIT_METADATA_KEYS = [
  "source", // which flow: sign_in, legacy_login, invitation, admin_users_api, ...
  "failure", // unknown_email, bad_password, ACCOUNT_PENDING, ...
  "remember_me",
  "lock_seconds",
  "role",
  "requested_role",
  "from_role",
  "to_role",
  "from_branch_id",
  "to_branch_id",
  "request_id",
  "invitation_id",
  "status",
  "sessions_revoked",
  "rate_limited",
] as const;

const ALLOWED = new Set<string>(AUDIT_METADATA_KEYS);
const MAX_STRING = 120;

export type AuditMetadata = Partial<Record<(typeof AUDIT_METADATA_KEYS)[number], string | number | boolean | null>>;

export type AuditEntry = {
  action: AuthAuditEvent;
  /**
   * Who did it. Omitted: the signed-in user of the current request (if any). null: nobody
   * (anonymous events such as a failed sign-in or a reset request).
   */
  actorId?: string | null;
  targetType?: AuditTargetType | null;
  targetId?: string | null;
  /** The account the event is about; defaults to targetId when targetType is "user". */
  userId?: string | null;
  tenantId?: string | null;
  branchId?: string | null;
  /** Plain email: hashed here, never stored. */
  email?: string | null;
  /** Already hashed with hashEmail(). */
  emailHash?: string | null;
  /** Short internal reason code, e.g. "unknown_email". */
  reason?: string | null;
  metadata?: AuditMetadata;
  /** Defaults to the current request's client IP / user agent. */
  ip?: string | null;
  userAgent?: string | null;
};

type Writer = Pick<Prisma.TransactionClient, "authAuditLog">;

/** Keeps whitelisted keys whose values are short scalars and contain no email address. */
export function sanitizeMetadata(input: Record<string, unknown> | undefined): { clean: Record<string, string | number | boolean | null>; dropped: string[] } {
  const clean: Record<string, string | number | boolean | null> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(input ?? {})) {
    if (value === undefined) continue;
    const scalar = value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string";
    if (!ALLOWED.has(key) || !scalar || (typeof value === "string" && (value.length > MAX_STRING || value.includes("@")))) {
      dropped.push(key);
      continue;
    }
    clean[key] = value as string | number | boolean | null;
  }
  return { clean, dropped };
}

function currentUserId(): string | null {
  const ctx = getDbContext();
  return ctx?.kind === "user" ? ctx.userId : null;
}

const REASON = /^[A-Za-z0-9_:.\-]{1,80}$/;

function buildRow(entry: AuditEntry): Prisma.AuthAuditLogUncheckedCreateInput {
  const ctx = getRequestContext();
  const { clean, dropped } = sanitizeMetadata(entry.metadata);
  if (dropped.length) logger.warn({ action: entry.action, dropped }, "[audit] metadata keys dropped");
  const reason = entry.reason && REASON.test(entry.reason) ? entry.reason : null;
  if (entry.reason && !reason) logger.warn({ action: entry.action }, "[audit] reason dropped (not a short code)");

  const email = entry.email?.trim().toLowerCase();
  return {
    event: entry.action,
    actorId: entry.actorId !== undefined ? entry.actorId : currentUserId(),
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    userId: entry.userId ?? (entry.targetType === "user" ? (entry.targetId ?? null) : null),
    tenantId: entry.tenantId ?? null,
    branchId: entry.branchId ?? null,
    emailHash: entry.emailHash ?? (email ? hashEmail(email) : null),
    reason,
    metadata: clean,
    ip: (ctx?.ip ?? entry.ip ?? null)?.slice(0, 64) ?? null,
    userAgent: (ctx?.userAgent ?? entry.userAgent ?? null)?.slice(0, 512) ?? null,
  };
}

/**
 * Writes one audit row.
 *  - With `tx`: part of that transaction, and a failure fails the transaction (no change without
 *    its audit entry).
 *  - Without: never throws, so a logging failure can't change the outcome (e.g. of a sign-in).
 */
export async function auditLog(entry: AuditEntry, tx?: Writer): Promise<void> {
  const data = buildRow(entry);
  if (tx) {
    await tx.authAuditLog.create({ data, select: { id: true } });
    return;
  }
  try {
    await prisma.authAuditLog.create({ data, select: { id: true } });
  } catch (err: any) {
    logger.warn({ action: entry.action, err: err?.message }, "[audit] failed to write audit log");
  }
}

/**
 * ROLE_CHANGED when an existing account's role or branch assignment changed (role x branch is
 * what the permission matrix grants). Nothing is written when neither changed.
 */
export async function auditRoleChange(
  tx: Writer,
  change: {
    userId: string;
    tenantId: string;
    email?: string | null;
    before: { role: string; shopId: string | null } | null;
    after: { role: string; shopId: string | null };
    source: string;
    actorId?: string | null;
  },
): Promise<void> {
  const { before, after } = change;
  if (!before || (before.role === after.role && before.shopId === after.shopId)) return;
  await auditLog(
    {
      action: "ROLE_CHANGED",
      ...(change.actorId !== undefined ? { actorId: change.actorId } : {}),
      targetType: "user",
      targetId: change.userId,
      tenantId: change.tenantId,
      branchId: after.shopId ?? before.shopId,
      email: change.email,
      metadata: {
        source: change.source,
        from_role: before.role,
        to_role: after.role,
        from_branch_id: before.shopId,
        to_branch_id: after.shopId,
      },
    },
    tx,
  );
}
