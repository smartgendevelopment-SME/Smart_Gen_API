import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import type { PaymentMethod, Priority, RepairStatus } from "@prisma/client";

export interface IntakeAuthContext {
  user_id: string;
  tenant_id: string;
  shop_id?: string;
  role: string;
}

function initialsOf(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() || "")
      .join("") || "CU"
  );
}

function maskPhone(phone?: string | null): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  const tail = digits.slice(-3) || "000";
  return `+94 ••• ••• ${tail}`;
}

function branchPrefix(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("kandy")) return "KDY";
  if (n.includes("galle")) return "GAL";
  if (n.includes("negombo")) return "NEG";
  if (n.includes("jaffna")) return "JFN";
  return "CMB";
}

function mapPaymentMethod(raw?: string): PaymentMethod {
  const v = (raw ?? "CARD").toUpperCase();
  if (v === "CASH") return "CASH";
  if (v === "TRANSFER" || v === "BANK_TRANSFER") return "BANK_TRANSFER";
  if (v === "MOBILE" || v === "MOBILE_PAYMENT") return "MOBILE_PAYMENT";
  return "CARD";
}

function mapPriority(raw?: string): Priority {
  const v = (raw ?? "NORMAL").toUpperCase();
  if (v === "URGENT") return "URGENT";
  if (v === "HIGH") return "HIGH";
  if (v === "LOW") return "LOW";
  return "MEDIUM";
}

async function resolveShop(tenantId: string, branchName?: string, fallbackShopId?: string) {
  const shops = await prisma.shop.findMany({
    where: { tenantId, isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, shopCode: true },
  });
  if (branchName) {
    const match = shops.find((s) => s.name.toLowerCase() === branchName.trim().toLowerCase());
    if (match) return match;
  }
  if (fallbackShopId) {
    const match = shops.find((s) => s.id === fallbackShopId);
    if (match) return match;
  }
  return shops[0] ?? null;
}

// ───────────────────────── 1. META (Customers, Technicians, Branches) ─────────────────────────

export async function getIntakeMeta(auth: IntakeAuthContext, opts: { q?: string; branch?: string } = {}) {
  return runAsSystem(async () => {
    const q = (opts.q ?? "").trim().toLowerCase();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(startOfToday);
    endOfToday.setDate(endOfToday.getDate() + 1);

    const [shops, customers, technicians, activeRepairs] = await Promise.all([
      prisma.shop.findMany({
        where: { tenantId: auth.tenant_id, isActive: true },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, shopCode: true },
      }),
      prisma.customer.findMany({
        where: { tenantId: auth.tenant_id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          _count: { select: { repairs: true } },
        },
      }),
      prisma.user.findMany({
        where: {
          tenantId: auth.tenant_id,
          role: { in: ["TECHNICIAN", "MANAGER"] },
          status: "APPROVED",
          isActive: true,
        },
        orderBy: { fullName: "asc" },
        select: { id: true, fullName: true, name: true, role: true },
      }),
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: { in: ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"] },
        },
        select: { technicianId: true, estimatedCompletionDate: true },
      }),
    ]);

    const filteredCustomers = q
      ? customers.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.phone ?? "").replace(/\s+/g, "").includes(q.replace(/\s+/g, "")) ||
            (c.email ?? "").toLowerCase().includes(q),
        )
      : customers;

    const techList = technicians.map((t) => {
      const assigned = activeRepairs.filter((r) => r.technicianId === t.id);
      const dueToday = assigned.filter(
        (r) =>
          r.estimatedCompletionDate &&
          r.estimatedCompletionDate >= startOfToday &&
          r.estimatedCompletionDate < endOfToday,
      ).length;
      const fullName = t.fullName || t.name || "Technician";
      return {
        id: t.id,
        initials: initialsOf(fullName),
        name: fullName,
        openJobs: assigned.length,
        dueToday,
        leastBusy: false,
        onLeave: false,
      };
    });

    if (techList.length > 0) {
      const minOpen = Math.min(...techList.map((t) => t.openJobs));
      const least = techList.find((t) => t.openJobs === minOpen);
      if (least) least.leastBusy = true;
    }

    return {
      branches: shops.map((s) => s.name),
      customers: filteredCustomers.map((c) => ({
        id: c.id,
        name: c.name,
        initials: initialsOf(c.name),
        phone: c.phone || "",
        maskedPhone: maskPhone(c.phone),
        email: c.email || undefined,
        sendUpdatesByEmail: true,
        jobsCount: c._count.repairs,
      })),
      technicians: techList,
    };
  });
}

// ───────────────────────── 2. CREATE CUSTOMER ─────────────────────────

export async function createIntakeCustomer(
  auth: IntakeAuthContext,
  input: {
    name: string;
    phone: string;
    email?: string;
    branch?: string;
    sendUpdatesByEmail?: boolean;
  },
) {
  return runAsSystem(async () => {
    const shop = await resolveShop(auth.tenant_id, input.branch, auth.shop_id);
    if (!shop) throw new Error("No active branch found.");

    const created = await prisma.customer.create({
      data: {
        tenantId: auth.tenant_id,
        shopId: shop.id,
        name: input.name.trim(),
        phone: input.phone.trim(),
        email: input.email?.trim() || null,
        preferences: {
          preferredContact: "Phone",
          notifications: {
            email: Boolean(input.sendUpdatesByEmail),
            sms: true,
            push: false,
          },
          language: "English",
        },
      },
      include: { _count: { select: { repairs: true } } },
    });

    return {
      id: created.id,
      name: created.name,
      initials: initialsOf(created.name),
      phone: created.phone || "",
      maskedPhone: maskPhone(created.phone),
      email: created.email || undefined,
      sendUpdatesByEmail: Boolean(input.sendUpdatesByEmail),
      jobsCount: created._count.repairs,
    };
  });
}

// ───────────────────────── 3. CREATE FULL REPAIR JOB ─────────────────────────

export interface CreateIntakeJobInput {
  branch?: string;
  customerId?: string;
  customer?: { name: string; phone: string; email?: string; sendUpdatesByEmail?: boolean };
  deviceType: string;
  brand: string;
  model: string;
  imei?: string;
  imei2?: string;
  noImeiFound?: boolean;
  colour?: string;
  accessories?: string[];
  screenLock?: string;
  commonFaults?: string[];
  faultDescription: string;
  condition?: Record<string, string | null>;
  photos?: Array<{ name?: string; dataUrl: string }>;
  photosDeclined?: boolean;
  customerNotes?: string;
  quotedPrice?: number;
  advancePayment?: number;
  paymentMethod?: string;
  paymentReference?: string;
  promisedDate: string;
  promisedTime?: string;
  priority?: string;
  technicianId?: string;
  internalNote?: string;
  secureNote?: string;
  signatureDataUrl?: string | null;
  typedSignature?: string;
  termsAccepted?: boolean;
  customerAbsent?: boolean;
  signedAt?: string | null;
}

export async function createIntakeJob(auth: IntakeAuthContext, input: CreateIntakeJobInput) {
  return runAsSystem(async () => {
    const shop = await resolveShop(auth.tenant_id, input.branch, auth.shop_id);
    if (!shop) throw new Error("No active branch found.");

    const prefix = branchPrefix(shop.name);
    const year = new Date().getFullYear();

    return prisma.$transaction(async (tx) => {
      // 1. Customer
      let customerId = input.customerId;
      if (!customerId) {
        if (!input.customer?.name || !input.customer?.phone) {
          throw new Error("Customer is required.");
        }
        const c = await tx.customer.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: shop.id,
            name: input.customer.name.trim(),
            phone: input.customer.phone.trim(),
            email: input.customer.email?.trim() || null,
          },
          select: { id: true },
        });
        customerId = c.id;
      }

      // 2. Device (reuse existing if same shop + IMEI)
      const cleanedImei = !input.noImeiFound && input.imei?.trim()
        ? input.imei.replace(/\s+/g, "")
        : null;

      let deviceId: string;
      if (cleanedImei) {
        const existingDevice = await tx.device.findUnique({
          where: { shopId_imei: { shopId: shop.id, imei: cleanedImei } },
          select: { id: true },
        });
        if (existingDevice) {
          await tx.device.update({
            where: { id: existingDevice.id },
            data: {
              customerId,
              brand: input.brand.trim(),
              model: input.model.trim(),
              type: input.deviceType,
              status: "IN_SERVICE",
            },
          });
          deviceId = existingDevice.id;
        } else {
          const createdDevice = await tx.device.create({
            data: {
              tenantId: auth.tenant_id,
              shopId: shop.id,
              customerId,
              brand: input.brand.trim(),
              model: input.model.trim(),
              type: input.deviceType,
              imei: cleanedImei,
              serialNo: input.imei2?.trim() || null,
              status: "IN_SERVICE",
            },
            select: { id: true },
          });
          deviceId = createdDevice.id;
        }
      } else {
        const createdDevice = await tx.device.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: shop.id,
            customerId,
            brand: input.brand.trim(),
            model: input.model.trim(),
            type: input.deviceType,
            serialNo: input.imei2?.trim() || null,
            status: "IN_SERVICE",
          },
          select: { id: true },
        });
        deviceId = createdDevice.id;
      }

      // 3. Unique sequential reference e.g. CMB-2026-00419
      const count = await tx.repair.count({ where: { tenantId: auth.tenant_id } });
      let reference = `${prefix}-${year}-${String(count + 1001).padStart(5, "0")}`;
      const collision = await tx.repair.findUnique({ where: { reference }, select: { id: true } });
      if (collision) {
        reference = `${prefix}-${year}-${String(Math.floor(10000 + Math.random() * 89999))}`;
      }

      // 4. Promised date + time
      const timePart = input.promisedTime && /^\d{2}:\d{2}$/.test(input.promisedTime) ? input.promisedTime : "17:00";
      const dueDate = new Date(`${input.promisedDate}T${timePart}:00`);
      const validDueDate = Number.isNaN(dueDate.getTime()) ? new Date(Date.now() + 86400000) : dueDate;

      // 5. Structured intake metadata stored in diagnosis JSON
      const metadata = {
        intakeVersion: 1,
        deviceColour: input.colour || null,
        accessories: input.accessories ?? [],
        screenLock: input.screenLock || "none",
        commonFaults: input.commonFaults ?? [],
        condition: input.condition ?? {},
        photosDeclined: Boolean(input.photosDeclined),
        termsVersion: "v3",
        termsAccepted: Boolean(input.termsAccepted),
        customerAbsent: Boolean(input.customerAbsent),
        signedAt: input.signedAt || null,
        typedSignature: input.typedSignature || null,
        hasSignatureImage: Boolean(input.signatureDataUrl),
      };

      const techId =
        input.technicianId && input.technicianId !== "later" ? input.technicianId : null;

      const repair = await tx.repair.create({
        data: {
          tenantId: auth.tenant_id,
          shopId: shop.id,
          customerId,
          deviceId,
          reference,
          status: "NOT_STARTED",
          issue: input.faultDescription.trim(),
          diagnosis: JSON.stringify(metadata),
          estimatedCost: Math.round(Number(input.quotedPrice ?? 0)),
          technicianId: techId,
          priority: mapPriority(input.priority),
          estimatedCompletionDate: validDueDate,
        },
        include: {
          customer: { select: { name: true, phone: true } },
          device: { select: { brand: true, model: true, imei: true } },
          technician: { select: { fullName: true } },
          shop: { select: { name: true } },
        },
      });

      // 6. Intake photos (plus signature image if captured)
      const photoRows: Array<{ tenantId: string; repairId: string; url: string; stage: string }> = [];
      for (const p of (input.photos ?? []).slice(0, 6)) {
        if (p.dataUrl) {
          photoRows.push({
            tenantId: auth.tenant_id,
            repairId: repair.id,
            url: p.dataUrl,
            stage: "INTAKE",
          });
        }
      }
      if (input.signatureDataUrl) {
        photoRows.push({
          tenantId: auth.tenant_id,
          repairId: repair.id,
          url: input.signatureDataUrl,
          stage: "SIGNATURE",
        });
      }
      if (photoRows.length > 0) {
        await tx.photo.createMany({ data: photoRows });
      }

      // 7. Advance payment record
      const advance = Math.max(0, Number(input.advancePayment ?? 0));
      if (advance > 0) {
        await tx.payment.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: shop.id,
            repairId: repair.id,
            customerId,
            paymentMethod: mapPaymentMethod(input.paymentMethod),
            paymentType: "ADVANCE",
            amount: advance,
            transactionReference: input.paymentReference?.trim()
              ? `ADV-${reference}-${input.paymentReference.trim()}`
              : `ADV-${reference}`,
            status: "COMPLETED",
            userId: auth.user_id,
            notes: `Advance payment recorded during intake for ${reference}`,
          },
        });
      }

      // 8. Notes (customer, internal, secure)
      const noteRows: Array<{ repairId: string; userId: string; text: string }> = [];
      if (input.customerNotes?.trim()) {
        noteRows.push({ repairId: repair.id, userId: auth.user_id, text: `[Customer Note] ${input.customerNotes.trim()}` });
      }
      if (input.internalNote?.trim()) {
        noteRows.push({ repairId: repair.id, userId: auth.user_id, text: `[Internal] ${input.internalNote.trim()}` });
      }
      if (input.secureNote?.trim()) {
        noteRows.push({ repairId: repair.id, userId: auth.user_id, text: `[Secure Passcode Note] ${input.secureNote.trim()}` });
      }
      if (noteRows.length > 0) {
        await tx.repairNote.createMany({ data: noteRows });
      }

      // 9. Timeline event
      await tx.repairTimelineEvent.create({
        data: {
          repairId: repair.id,
          type: "CREATED",
          description: `Job ${reference} created (${repair.device.brand} ${repair.device.model})`,
          userId: auth.user_id,
        },
      });

      return {
        id: repair.id,
        reference: repair.reference,
        status: repair.status,
        branch: repair.shop.name,
        customerName: repair.customer.name,
        device: `${repair.device.brand} ${repair.device.model}`,
        technicianName: repair.technician?.fullName ?? null,
        estimatedCost: repair.estimatedCost ?? 0,
        advancePayment: advance,
        createdAt: repair.createdAt.toISOString(),
      };
    });
  });
}

// ───────────────────────── 4. GET / UPDATE / DELETE REPAIR ─────────────────────────

export async function getIntakeJob(auth: IntakeAuthContext, idOrRef: string) {
  return runAsSystem(async () => {
    const repair = await prisma.repair.findFirst({
      where: {
        tenantId: auth.tenant_id,
        OR: [{ id: idOrRef }, { reference: idOrRef }],
      },
      include: {
        customer: true,
        device: true,
        technician: { select: { id: true, fullName: true } },
        shop: { select: { id: true, name: true } },
        photos: true,
        payments: true,
        notes: { orderBy: { createdAt: "desc" } },
      },
    });
    if (!repair) return null;

    let metadata: Record<string, unknown> = {};
    if (repair.diagnosis) {
      try {
        metadata = JSON.parse(repair.diagnosis);
      } catch {
        metadata = {};
      }
    }

    return {
      ...repair,
      metadata,
    };
  });
}

export async function updateIntakeJob(
  auth: IntakeAuthContext,
  idOrRef: string,
  patch: {
    status?: RepairStatus;
    priority?: string;
    issue?: string;
    estimatedCost?: number;
    finalCost?: number;
    technicianId?: string | null;
    estimatedCompletionDate?: string;
  },
) {
  return runAsSystem(async () => {
    const existing = await prisma.repair.findFirst({
      where: {
        tenantId: auth.tenant_id,
        OR: [{ id: idOrRef }, { reference: idOrRef }],
      },
      select: { id: true, reference: true },
    });
    if (!existing) return null;

    const updated = await prisma.repair.update({
      where: { id: existing.id },
      data: {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.priority ? { priority: mapPriority(patch.priority) } : {}),
        ...(patch.issue !== undefined ? { issue: patch.issue } : {}),
        ...(patch.estimatedCost !== undefined ? { estimatedCost: Math.round(patch.estimatedCost) } : {}),
        ...(patch.finalCost !== undefined ? { finalCost: Math.round(patch.finalCost) } : {}),
        ...(patch.technicianId !== undefined
          ? { technicianId: patch.technicianId === "later" ? null : patch.technicianId }
          : {}),
        ...(patch.estimatedCompletionDate
          ? { estimatedCompletionDate: new Date(patch.estimatedCompletionDate) }
          : {}),
      },
    });

    await prisma.repairTimelineEvent.create({
      data: {
        repairId: existing.id,
        type: "UPDATED",
        description: `Job ${existing.reference} updated${patch.status ? ` (status: ${patch.status})` : ""}`,
        userId: auth.user_id,
      },
    });

    return updated;
  });
}

export async function deleteIntakeJob(auth: IntakeAuthContext, idOrRef: string) {
  return runAsSystem(async () => {
    const existing = await prisma.repair.findFirst({
      where: {
        tenantId: auth.tenant_id,
        OR: [{ id: idOrRef }, { reference: idOrRef }],
      },
      select: { id: true, reference: true },
    });
    if (!existing) return null;

    await prisma.repair.delete({ where: { id: existing.id } });
    return { deleted: true, id: existing.id, reference: existing.reference };
  });
}
