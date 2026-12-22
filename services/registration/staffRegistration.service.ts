import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { RegistrationError } from "@/utils/registrationErrors";
import type { RegistrationRequestInput } from "@/validators/auth/registration.validator";
import { logAuthEvent } from "@/services/auth/authAudit.service";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { sendAdminNewRequestEmail } from "@/services/email/email.service";

const ENDPOINT = "POST /register/request";

export type SubmitResult = {
  httpStatus: 200 | 201;
  body: { request_id: string; status: "pending"; submitted_at: string };
};

export function hashInviteToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function hashRequest(input: RegistrationRequestInput): string {
  const canonical = JSON.stringify(Object.keys(input).sort().map((k) => [k, (input as any)[k]]));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/** Returns the stored response if this key was used before by this user. */
async function replayIdempotent(userId: string, key: string, requestHash: string): Promise<SubmitResult | null> {
  const stored = await prisma.idempotencyKey.findUnique({
    where: { userId_endpoint_key: { userId, endpoint: ENDPOINT, key } },
  });
  if (!stored) return null;
  if (stored.requestHash !== requestHash) throw new RegistrationError("IDEMPOTENCY_KEY_MISMATCH");
  return { httpStatus: 200, body: stored.responseBody as SubmitResult["body"] };
}

export async function submitRegistrationRequest(
  userId: string,
  idempotencyKey: string,
  input: RegistrationRequestInput,
  ctx: { ip?: string; userAgent?: string },
): Promise<SubmitResult> {
  const requestHash = hashRequest(input);

  // 1. Same key again -> same answer, nothing new is written.
  const replay = await replayIdempotent(userId, idempotencyKey, requestHash);
  if (replay) return replay;

  try {
    return await submitNewRequest(userId, idempotencyKey, input, ctx, requestHash);
  } catch (err) {
    // PR #3 review: the same request sent twice at once. The second one can fail on the unique
    // user_id / idempotency key (P2002), on the user already being PENDING (REQUEST_EXISTS), or on
    // the invitation already being used (INVITE_INVALID). If the first one committed with this key,
    // return its result instead of the error.
    const maybeDuplicate =
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") ||
      (err instanceof RegistrationError && (err.code === "REQUEST_EXISTS" || err.code === "INVITE_INVALID"));
    if (maybeDuplicate) {
      const again = await replayIdempotent(userId, idempotencyKey, requestHash);
      if (again) return again;
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new RegistrationError("REQUEST_EXISTS");
    }
    throw err;
  }
}

async function submitNewRequest(
  userId: string,
  idempotencyKey: string,
  input: RegistrationRequestInput,
  ctx: { ip?: string; userAgent?: string },
  requestHash: string,
): Promise<SubmitResult> {
  // 2. Who is asking. The id comes from the registration token; the body may not override it.
  if (input.user_id && input.user_id !== userId) throw new RegistrationError("FORBIDDEN");

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, fullName: true, tenantId: true, status: true, isEmailVerified: true },
  });
  if (!user) throw new RegistrationError("UNAUTHORIZED");
  if (user.status === "DISABLED") throw new RegistrationError("ACCOUNT_DISABLED");
  if (!user.isEmailVerified) throw new RegistrationError("EMAIL_NOT_VERIFIED");
  if (user.status === "PENDING" || user.status === "APPROVED") throw new RegistrationError("REQUEST_EXISTS");

  // 3. Branch must belong to the company, and the company must be the user's own.
  const shop =
    input.company_id === user.tenantId
      ? await prisma.shop.findFirst({
          where: { id: input.branch_id, tenantId: input.company_id, isActive: true },
          select: { id: true, name: true, acceptsStaffRegistrations: true },
        })
      : null;
  if (!shop) throw new RegistrationError("BRANCH_NOT_FOUND");
  if (!shop.acceptsStaffRegistrations) throw new RegistrationError("REGISTRATION_CLOSED");

  // 4. Approver (optional): an approved ADMIN of the company, or MANAGER of this branch.
  if (input.approver) {
    const approver = await prisma.user.findFirst({
      where: {
        id: input.approver,
        tenantId: user.tenantId,
        status: "APPROVED",
        isActive: true,
        OR: [{ role: "ADMIN" }, { role: "MANAGER", shopId: shop.id }],
      },
      select: { id: true },
    });
    if (!approver) {
      throw new RegistrationError("VALIDATION_ERROR", {
        errors: [{ field: "approver", message: "Must be an admin of this company or a manager of this branch" }],
      });
    }
  }

  // 5. ADMIN can never be self-assigned: it needs a valid, unused invitation for this company/branch.
  let invitationId: string | null = null;
  if (input.role === "ADMIN") {
    if (!input.invite_token) throw new RegistrationError("INVITE_REQUIRED");
    const invitation = await prisma.invitation.findUnique({
      where: { tokenHash: hashInviteToken(input.invite_token) },
    });
    const valid =
      invitation &&
      invitation.role === "ADMIN" &&
      invitation.tenantId === input.company_id &&
      invitation.shopId === shop.id &&
      !invitation.usedAt &&
      !invitation.acceptedAt &&
      !invitation.revokedAt && // BE-13: an admin can revoke an invitation
      invitation.expiresAt > new Date() &&
      (!invitation.email || invitation.email.toLowerCase() === (user.email ?? "").toLowerCase());
    if (!valid) throw new RegistrationError("INVITE_INVALID");
    invitationId = invitation.id;
  }

  // 6. Write everything in one transaction.
  const submittedAt = new Date();
  const details = {
    tenantId: input.company_id,
    shopId: shop.id,
    role: input.role,
    jobTitle: input.job_title,
    employeeId: input.employee_id,
    approverId: input.approver,
    noteToAdmin: input.note_to_admin,
    preferredLanguage: input.preferred_language,
    posEnabled: input.pos_enabled,
    invitationId,
    status: "PENDING" as const,
    submittedAt,
    reviewedAt: null,
    reviewedById: null,
    rejectReason: null,
  };

  const body: SubmitResult["body"] = await prisma.$transaction(async (tx) => {
    if (invitationId) {
      // Conditional update: if another request used the invitation first, this matches 0 rows.
      const used = await tx.invitation.updateMany({
        where: { id: invitationId, usedAt: null },
        data: { usedAt: submittedAt, usedByUserId: user.id },
      });
      if (used.count !== 1) throw new RegistrationError("INVITE_INVALID");
    }

    const existing = await tx.staffRegistrationRequest.findUnique({ where: { userId: user.id } });
    if (existing && existing.status !== "REJECTED") throw new RegistrationError("REQUEST_EXISTS");

    const request = existing
      ? await tx.staffRegistrationRequest.update({ where: { id: existing.id }, data: details })
      : await tx.staffRegistrationRequest.create({ data: { userId: user.id, ...details } });

    const moved = await tx.user.updateMany({
      where: { id: user.id, status: { in: ["REGISTERED", "REJECTED"] } },
      data: { status: "PENDING", isActive: false },
    });
    if (moved.count !== 1) throw new RegistrationError("REQUEST_EXISTS");

    const result = { request_id: request.id, status: "pending" as const, submitted_at: submittedAt.toISOString() };
    await tx.idempotencyKey.create({
      data: { userId: user.id, endpoint: ENDPOINT, key: idempotencyKey, requestHash, statusCode: 201, responseBody: result },
    });
    return result;
  });

  // 7. After commit: audit + notify. Neither may change the response.
  await logAuthEvent({
    event: "REGISTRATION_SUBMITTED",
    emailHash: hashEmail((user.email ?? "").toLowerCase()),
    userId: user.id,
    tenantId: user.tenantId,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    reason: `role=${input.role};request=${body.request_id}${invitationId ? `;invitation=${invitationId}` : ""}`,
  });

  setImmediate(() => {
    notifyBranchAdmins({
      tenantId: user.tenantId,
      approverId: input.approver,
      requesterName: user.fullName,
      requesterEmail: user.email ?? "",
      role: input.role,
      branchName: shop.name,
      note: input.note_to_admin,
    }).catch((e) => logger.warn({ err: e?.message }, "[StaffRegistration] admin notification failed"));
  });

  return { httpStatus: 201, body };
}

/** Emails every approved admin of the company, plus the chosen approver. */
async function notifyBranchAdmins(args: {
  tenantId: string;
  approverId: string | null;
  requesterName: string;
  requesterEmail: string;
  role: string;
  branchName: string;
  note: string | null;
}) {
  const recipients = await prisma.user.findMany({
    where: {
      tenantId: args.tenantId,
      status: "APPROVED",
      isActive: true,
      email: { not: null },
      OR: [{ role: "ADMIN" }, ...(args.approverId ? [{ id: args.approverId }] : [])],
    },
    select: { id: true, email: true, fullName: true },
  });

  const roleLabel = args.role.replace("_", " ").toLowerCase();
  const results = await Promise.allSettled(
    recipients.map((r) =>
      sendAdminNewRequestEmail(
        { id: r.id, email: r.email!, name: r.fullName },
        { requesterName: args.requesterName, requesterEmail: args.requesterEmail, role: roleLabel, branchName: args.branchName, note: args.note },
      ),
    ),
  );
  const failed = results.filter((r) => r.status === "rejected").length;
  logger.info(`[StaffRegistration] ADMIN_NEW_REQUEST sent=${results.length - failed} failed=${failed}`);
}

export async function getRegistrationStatus(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw new RegistrationError("UNAUTHORIZED");

  const request = await prisma.staffRegistrationRequest.findUnique({ where: { userId } });
  if (!request) {
    return {
      status: "not_submitted",
      submitted_at: null,
      company: null,
      branch: null,
      role: null,
      reviewed_at: null,
      reject_reason: null,
    };
  }

  const [company, branch] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: request.tenantId }, select: { id: true, name: true } }),
    prisma.shop.findUnique({ where: { id: request.shopId }, select: { id: true, name: true } }),
  ]);

  return {
    status: request.status.toLowerCase(),
    submitted_at: request.submittedAt.toISOString(),
    company,
    branch,
    role: request.role.toLowerCase(),
    reviewed_at: request.reviewedAt?.toISOString() ?? null,
    reject_reason: request.rejectReason,
  };
}
