/**
 * BE-13 setup progress. A step's status is ALWAYS computed from the company's real data, never
 * stored: delete the last branch and "branches" is todo again. company_setup_steps only keeps
 * a skip (team step) and the time a step was first seen complete, which drives the audit
 * (SETUP_STEP_COMPLETED / SETUP_STEP_REOPENED).
 */
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { logger } from "@/config/logger.config";
import { AdminError } from "@/utils/adminErrors";
import { writeAdminAudit } from "@/services/admin/adminAudit.service";
import { signedUrl } from "@/services/storage/storage.service";
import type { AdminActor } from "@/services/admin/adminAccess.service";

export const SETUP_STEPS = [
  { key: "company_profile", title: "Company profile" },
  { key: "branches", title: "Branches" },
  { key: "departments", title: "Departments" },
  { key: "team", title: "Invite your team" },
  { key: "business_settings", title: "Business settings" },
] as const;
export type SetupStepKey = (typeof SETUP_STEPS)[number]["key"];
const SKIPPABLE: SetupStepKey[] = ["team"];

type Derived = Record<SetupStepKey, boolean>;

/** The completion rules. Reads as system: the result must not depend on who is asking. */
async function deriveSteps(companyId: string): Promise<{ done: Derived; skipped: Set<string>; completedAt: Map<string, Date | null> }> {
  return runAsSystem(async () => {
    const [company, activeBranches, activeDepartments, openOrAcceptedInvites, approvedStaff, settings, records] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: companyId }, select: { name: true, address: true, tin: true, vatRegistered: true } }),
      prisma.shop.count({ where: { tenantId: companyId, isActive: true } }),
      prisma.department.count({ where: { companyId, status: "active" } }),
      prisma.invitation.count({ where: { tenantId: companyId, revokedAt: null } }),
      prisma.user.count({ where: { tenantId: companyId, status: "APPROVED", isActive: true, isSuperAdmin: false } }),
      prisma.businessSettings.count({ where: { companyId } }),
      prisma.companySetupStep.findMany({ where: { companyId } }),
    ]);
    if (!company) throw new AdminError("NOT_COMPANY_ADMIN");

    const skipped = new Set(records.filter((r) => r.skippedAt).map((r) => r.stepKey));
    const done: Derived = {
      company_profile: Boolean(company.name?.trim() && company.address?.trim() && (!company.vatRegistered || company.tin?.trim())),
      branches: activeBranches >= 1,
      departments: activeDepartments >= 1,
      team: openOrAcceptedInvites >= 1 || approvedStaff >= 1 || skipped.has("team"),
      business_settings: settings >= 1,
    };
    return { done, skipped, completedAt: new Map(records.map((r) => [r.stepKey, r.completedAt])) };
  });
}

/**
 * Records steps that became complete (or incomplete again) since the last check, with an audit
 * entry for each. Safe to call after any change; serialised per company.
 */
export async function syncSetupSteps(companyId: string, actorId: string | null): Promise<void> {
  try {
    await runAsSystem(async () => {
      const { done } = await deriveSteps(companyId);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"setup:" + companyId}))`;
        // Re-read under the lock: two parallel syncs must not both audit the same transition.
        const current = new Map(
          (await tx.companySetupStep.findMany({ where: { companyId } })).map((r) => [r.stepKey, r.completedAt]),
        );
        for (const { key } of SETUP_STEPS) {
          const wasDone = Boolean(current.get(key));
          if (done[key] === wasDone) continue;
          await tx.companySetupStep.upsert({
            where: { companyId_stepKey: { companyId, stepKey: key } },
            create: { companyId, stepKey: key, completedAt: done[key] ? new Date() : null },
            update: { completedAt: done[key] ? new Date() : null },
          });
          await writeAdminAudit(tx, {
            companyId,
            actorId,
            action: done[key] ? "SETUP_STEP_COMPLETED" : "SETUP_STEP_REOPENED",
            entityType: "setup_step",
            entityId: key,
          });
        }
      });
    });
  } catch (e: any) {
    // The derived status is still correct; only the audit of the transition is delayed to the next call.
    logger.warn({ err: e?.message, companyId }, "[Setup] step sync failed");
  }
}

export async function getSetupStatus(actor: AdminActor) {
  await syncSetupSteps(actor.tenantId, actor.id);
  const { done, skipped, completedAt } = await deriveSteps(actor.tenantId);
  const company = await runAsSystem(() =>
    prisma.tenant.findUnique({ where: { id: actor.tenantId }, select: { id: true, name: true, logoPath: true, setupDismissedAt: true } }),
  );

  const steps = SETUP_STEPS.map(({ key, title }) => ({
    key,
    title,
    status: done[key] ? ("done" as const) : ("todo" as const),
    skipped: skipped.has(key) && done[key],
    skippable: SKIPPABLE.includes(key),
    completed_at: done[key] ? (completedAt.get(key)?.toISOString() ?? null) : null,
  }));
  const doneCount = steps.filter((s) => s.status === "done").length;

  return {
    company: {
      id: company!.id,
      name: company!.name,
      logo_url: company!.logoPath ? signedUrl("company-assets", company!.logoPath).url : null,
    },
    admin: { id: actor.id, full_name: actor.fullName },
    steps,
    done_count: doneCount,
    total: steps.length,
    next_step_key: steps.find((s) => s.status === "todo")?.key ?? null,
    dismissed: Boolean(company!.setupDismissedAt),
  };
}

export async function dismissSetup(actor: AdminActor) {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.tenant.updateMany({ where: { id: actor.tenantId, setupDismissedAt: null }, data: { setupDismissedAt: now } });
    if (changed.count === 1) {
      await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "SETUP_DISMISSED", entityType: "company", entityId: actor.tenantId });
    }
  });
  return getSetupStatus(actor);
}

export async function skipStep(actor: AdminActor, key: string) {
  if (!SKIPPABLE.includes(key as SetupStepKey)) throw new AdminError("STEP_NOT_SKIPPABLE");
  await prisma.$transaction(async (tx) => {
    const existing = await tx.companySetupStep.findUnique({ where: { companyId_stepKey: { companyId: actor.tenantId, stepKey: key } } });
    if (existing?.skippedAt) return;
    await tx.companySetupStep.upsert({
      where: { companyId_stepKey: { companyId: actor.tenantId, stepKey: key } },
      create: { companyId: actor.tenantId, stepKey: key, skippedAt: new Date() },
      update: { skippedAt: new Date() },
    });
    await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "SETUP_STEP_SKIPPED", entityType: "setup_step", entityId: key });
  });
  return getSetupStatus(actor);
}
