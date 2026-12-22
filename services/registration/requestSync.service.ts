import type { Prisma, PrismaClient } from "@prisma/client";

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * PR #3 review: User.status and staff_registration_requests.status must change together.
 * The registration review (BE-08) is the only way to approve or reject a request. The older
 * user/staff screens can still switch isActive, so they go through these two checks.
 */
export const REGISTRATION_REVIEW_REQUIRED = {
  status: 409,
  code: "REGISTRATION_REVIEW_REQUIRED",
  message: "This user has a pending registration request. Approve or reject it in registration review.",
} as const;

/** Activating a user with a pending request would approve it without a role, branch or review. */
export async function assertNoPendingRequest(db: Db, userId: string): Promise<void> {
  const pending = await db.staffRegistrationRequest.findFirst({
    where: { userId, status: "PENDING" },
    select: { id: true },
  });
  if (pending) throw { ...REGISTRATION_REVIEW_REQUIRED };
}

/** Disabling a user with a pending request rejects that request too, in the same transaction. */
export async function rejectPendingRequestOnDisable(db: Db, userId: string, actorId: string | null): Promise<void> {
  await db.staffRegistrationRequest.updateMany({
    where: { userId, status: "PENDING" },
    data: {
      status: "REJECTED",
      reviewedAt: new Date(),
      reviewedById: actorId,
      rejectReason: "Account disabled by an administrator",
    },
  });
}
