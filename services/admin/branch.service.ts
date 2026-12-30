import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { AdminError } from "@/utils/adminErrors";
import { diff, writeAdminAudit } from "@/services/admin/adminAudit.service";
import { syncSetupSteps } from "@/services/admin/setup.service";
import { generateUniqueShopCode } from "@/services/shop/shop.service";
import { assertBranchAdmin, type AdminActor } from "@/services/admin/adminAccess.service";
import { invoicingStarted } from "@/services/admin/company.service";
import type { CreateBranchInput, UpdateBranchInput } from "@/validators/admin/setup.validator";

/** Repair statuses that count as an open job (the device is still with the shop). */
export const OPEN_JOB_STATUSES = ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"] as const;

const BRANCH_SELECT = { id: true, tenantId: true, name: true, code: true, invoiceCode: true, address: true, phone: true, isActive: true, updatedAt: true } as const;
type BranchRow = Prisma.ShopGetPayload<{ select: typeof BRANCH_SELECT }>;

export function branchJson(b: BranchRow) {
  return {
    id: b.id,
    name: b.name,
    code: b.code,
    invoice_code: b.invoiceCode,
    address: b.address,
    phone: b.phone,
    status: b.isActive ? "active" : "inactive",
    updated_at: b.updatedAt.toISOString(),
  };
}

export async function listBranches(actor: AdminActor, status: "active" | "inactive" | "all") {
  const rows = await prisma.shop.findMany({
    where: {
      tenantId: actor.tenantId,
      ...(actor.adminOf === "all" ? {} : { id: { in: actor.adminOf } }),
      ...(status === "all" ? {} : { isActive: status === "active" }),
    },
    select: BRANCH_SELECT,
    orderBy: { name: "asc" },
  });
  return { items: rows.map(branchJson) };
}

/** Code and invoice code must be unique within the company: they end up in invoice numbers. */
async function assertCodesFree(tx: Prisma.TransactionClient, companyId: string, exceptId: string | null, code?: string, invoiceCode?: string) {
  const clash = await tx.shop.findMany({
    where: {
      tenantId: companyId,
      ...(exceptId ? { id: { not: exceptId } } : {}),
      OR: [...(code ? [{ code }] : []), ...(invoiceCode ? [{ invoiceCode }] : [])],
    },
    select: { code: true, invoiceCode: true },
  });
  if (code && clash.some((c) => c.code === code)) throw new AdminError("BRANCH_CODE_TAKEN");
  if (invoiceCode && clash.some((c) => c.invoiceCode === invoiceCode)) throw new AdminError("INVOICE_CODE_TAKEN");
}

/** A parallel insert got past the check: report which code clashed. */
async function mapUniqueViolation(e: unknown, companyId: string, exceptId: string | null, code?: string, invoiceCode?: string): Promise<never> {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    await prisma.$transaction((tx) => assertCodesFree(tx, companyId, exceptId, code, invoiceCode));
    throw new AdminError("BRANCH_CODE_TAKEN");
  }
  throw e;
}

export async function createBranch(actor: AdminActor, input: CreateBranchInput) {
  let created: BranchRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      await assertCodesFree(tx, actor.tenantId, null, input.code, input.invoice_code);
      // New branches share the company's subscription (taken from its oldest branch).
      const sibling = await tx.shop.findFirst({
        where: { tenantId: actor.tenantId },
        orderBy: { createdAt: "asc" },
        select: { subscriptionPlan: true, subscriptionStatus: true, subscriptionStartDate: true, subscriptionEndDate: true },
      });
      const shop = await tx.shop.create({
        data: {
          tenantId: actor.tenantId,
          shopCode: await generateUniqueShopCode(tx),
          name: input.name,
          code: input.code,
          invoiceCode: input.invoice_code,
          address: input.address,
          phone: input.phone,
          isActive: true,
          ...(sibling ?? {}),
        },
        select: BRANCH_SELECT,
      });
      await writeAdminAudit(tx, {
        companyId: actor.tenantId,
        actorId: actor.id,
        action: "BRANCH_CREATED",
        entityType: "branch",
        entityId: shop.id,
        branchId: shop.id,
        changes: { name: input.name, code: input.code, invoice_code: input.invoice_code, address: input.address, phone: input.phone },
      });
      return shop;
    });
  } catch (e) {
    return mapUniqueViolation(e, actor.tenantId, null, input.code, input.invoice_code);
  }
  await syncSetupSteps(actor.tenantId, actor.id);
  return branchJson(created);
}

export async function updateBranch(actor: AdminActor, branchId: string, input: UpdateBranchInput) {
  const statusChange = input.status !== undefined;
  // Opening or closing a branch is a company decision; editing its details is the branch admin's.
  if (statusChange && !actor.isSuperAdmin) throw new AdminError("NOT_COMPANY_ADMIN");
  // Before any read: an admin of another branch gets 403, not a 404 produced by RLS hiding the row.
  assertBranchAdmin(actor, branchId);

  let result: BranchRow;
  try {
    result = await prisma.$transaction(async (tx) => {
      // Row lock: a parallel deactivation or edit waits, then sees the new updated_at.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Shop" WHERE id = ${branchId} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
      if (!locked.length) throw new AdminError("BRANCH_NOT_FOUND");
      const before = await tx.shop.findUniqueOrThrow({ where: { id: branchId }, select: BRANCH_SELECT });
      if (before.updatedAt.getTime() !== new Date(input.updated_at).getTime()) {
        throw new AdminError("STALE_UPDATE", { current_updated_at: before.updatedAt.toISOString() });
      }

      const wantActive = statusChange ? input.status === "active" : before.isActive;
      if (before.isActive && !wantActive) {
        const openJobs = await tx.repair.count({ where: { shopId: branchId, status: { in: [...OPEN_JOB_STATUSES] } } });
        if (openJobs > 0) throw new AdminError("BRANCH_IN_USE", { open_jobs: openJobs });
        const otherActive = await tx.shop.count({ where: { tenantId: actor.tenantId, isActive: true, id: { not: branchId } } });
        if (otherActive === 0) throw new AdminError("LAST_ACTIVE_BRANCH");
      }

      // The invoice code is part of every invoice number of this branch (PR #8 review).
      if (input.invoice_code !== undefined && input.invoice_code !== before.invoiceCode && (await invoicingStarted(tx, actor.tenantId))) {
        throw new AdminError("INVOICE_SETTINGS_LOCKED", { fields: ["invoice_code"] });
      }

      await assertCodesFree(tx, actor.tenantId, branchId, input.code, input.invoice_code);
      const data = {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.invoice_code !== undefined ? { invoiceCode: input.invoice_code } : {}),
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(statusChange ? { isActive: wantActive } : {}),
      };
      const after = await tx.shop.update({ where: { id: branchId }, data, select: BRANCH_SELECT });

      const changes = diff(before, data);
      if (Object.keys(changes).length) {
        const action = "isActive" in changes ? (wantActive ? "BRANCH_ACTIVATED" : "BRANCH_DEACTIVATED") : "BRANCH_UPDATED";
        await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action, entityType: "branch", entityId: branchId, branchId, changes });
      }
      return after;
    });
  } catch (e) {
    return mapUniqueViolation(e, actor.tenantId, branchId, input.code, input.invoice_code);
  }
  await syncSetupSteps(actor.tenantId, actor.id);
  return branchJson(result);
}
