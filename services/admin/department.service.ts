import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { AdminError } from "@/utils/adminErrors";
import { diff, writeAdminAudit } from "@/services/admin/adminAudit.service";
import { syncSetupSteps } from "@/services/admin/setup.service";
import type { AdminActor } from "@/services/admin/adminAccess.service";

/** Every company starts with these (BE-13). */
export const DEFAULT_DEPARTMENTS = [
  { key: "repair", name: "Repair" },
  { key: "inventory", name: "Inventory" },
] as const;

type Db = Prisma.TransactionClient | typeof prisma;

/** Called wherever a company is created. Idempotent. */
export async function seedDefaultDepartments(db: Db, companyId: string): Promise<void> {
  await db.department.createMany({
    data: DEFAULT_DEPARTMENTS.map((d) => ({ companyId, key: d.key, name: d.name })),
    skipDuplicates: true,
  });
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "department";

type DepartmentRow = Prisma.DepartmentGetPayload<{ include: { _count: { select: { members: true } } } }>;

function departmentJson(d: DepartmentRow) {
  return { id: d.id, key: d.key, name: d.name, status: d.status, member_count: d._count.members, updated_at: d.updatedAt.toISOString() };
}

const withCount = { _count: { select: { members: true } } } as const;

export async function listDepartments(actor: AdminActor, status: "active" | "inactive" | "all") {
  const rows = await prisma.department.findMany({
    where: { companyId: actor.tenantId, ...(status === "all" ? {} : { status }) },
    include: withCount,
    orderBy: { name: "asc" },
  });
  return { items: rows.map(departmentJson) };
}

export async function createDepartment(actor: AdminActor, input: { name: string; key?: string }) {
  const key = input.key ?? slug(input.name);
  let created: DepartmentRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      const d = await tx.department.create({ data: { companyId: actor.tenantId, key, name: input.name }, include: withCount });
      await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "DEPARTMENT_CREATED", entityType: "department", entityId: d.id, changes: { key, name: input.name } });
      return d;
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AdminError("DEPARTMENT_EXISTS", { key });
    throw e;
  }
  await syncSetupSteps(actor.tenantId, actor.id);
  return departmentJson(created);
}

async function loadDepartment(tx: Prisma.TransactionClient, actor: AdminActor, id: string) {
  const d = await tx.department.findFirst({ where: { id, companyId: actor.tenantId }, include: withCount });
  if (!d) throw new AdminError("DEPARTMENT_NOT_FOUND");
  return d;
}

export async function updateDepartment(actor: AdminActor, id: string, input: { name?: string; status?: "active" | "inactive"; updated_at: string }) {
  const result = await prisma.$transaction(async (tx) => {
    const before = await loadDepartment(tx, actor, id);
    const data = { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.status !== undefined ? { status: input.status } : {}) };
    const updated = await tx.department.updateMany({ where: { id, updatedAt: new Date(input.updated_at) }, data });
    if (updated.count !== 1) throw new AdminError("STALE_UPDATE", { current_updated_at: before.updatedAt.toISOString() });
    const changes = diff(before, data);
    if (Object.keys(changes).length) {
      await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "DEPARTMENT_UPDATED", entityType: "department", entityId: id, changes });
    }
    return loadDepartment(tx, actor, id);
  });
  await syncSetupSteps(actor.tenantId, actor.id);
  return departmentJson(result);
}

export async function deleteDepartment(actor: AdminActor, id: string) {
  await prisma.$transaction(async (tx) => {
    const d = await loadDepartment(tx, actor, id);
    const openInvites = await tx.invitation.count({ where: { departmentId: id, acceptedAt: null, usedAt: null, revokedAt: null } });
    if (d._count.members > 0 || openInvites > 0) {
      throw new AdminError("DEPARTMENT_IN_USE", { member_count: d._count.members, open_invitations: openInvites });
    }
    await tx.department.delete({ where: { id } });
    await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "DEPARTMENT_DELETED", entityType: "department", entityId: id, changes: { key: d.key, name: d.name } });
  });
  await syncSetupSteps(actor.tenantId, actor.id);
}
