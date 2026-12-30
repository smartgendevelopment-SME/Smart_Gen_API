import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";

export interface ScreenAuthContext {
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
      .join("") || "SG"
  );
}

function relativeTime(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function maskEmailAddress(email?: string | null): string {
  if (!email) return "—";
  const [local, domain] = email.split("@");
  if (!local || !domain) return email;
  return `${local[0]}***@${domain}`;
}

function inferVisual(category?: string | null): "screen" | "battery" | "charger" | "glass" | "tools" | "case" {
  const c = (category ?? "").toLowerCase();
  if (c.includes("screen") || c.includes("display")) return "screen";
  if (c.includes("batter")) return "battery";
  if (c.includes("charg") || c.includes("cable")) return "charger";
  if (c.includes("glass")) return "glass";
  if (c.includes("tool")) return "tools";
  return "case";
}

function formatRoleLabel(role: string): "Admin" | "Front desk" | "Technician" | "Staff (inventory)" | "Staff" {
  if (role === "ADMIN") return "Admin";
  if (role === "FRONT_DESK") return "Front desk";
  if (role === "TECHNICIAN") return "Technician";
  if (role === "MANAGER") return "Staff (inventory)";
  return "Staff";
}

async function resolveShopFilter(tenantId: string, branch?: string) {
  const shops = await prisma.shop.findMany({
    where: { tenantId, isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, shopCode: true, city: true, address: true, phone: true },
  });
  const branchName = branch && branch !== "All branches" ? branch.trim() : null;
  const activeShop = branchName
    ? shops.find((s) => s.name.toLowerCase() === branchName.toLowerCase()) ?? null
    : null;
  return {
    shops,
    shopById: new Map(shops.map((s) => [s.id, s])),
    shopWhere: activeShop ? { shopId: activeShop.id } : {},
  };
}

// ───────────────────────── 1. SALES ─────────────────────────

const SALES_CACHE_TTL_MS = 30_000;
const salesCache = new Map<string, { expiresAt: number; data: any }>();

export async function getSalesScreenData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  const cacheKey = `${auth.tenant_id}:${opts.branch || "All branches"}`;
  const cached = salesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  return runAsSystem(async () => {
    const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const [parts, payments] = await Promise.all([
      prisma.partsInventory.findMany({
        where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
        orderBy: { partName: "asc" },
        take: 100,
        select: {
          id: true,
          partName: true,
          partNumber: true,
          category: true,
          sellingPrice: true,
          quantityInStock: true,
          shopId: true,
        },
      }),
      prisma.payment.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { paymentDate: "desc" },
        take: 50,
        select: {
          id: true,
          transactionReference: true,
          paymentMethod: true,
          status: true,
          amount: true,
          paymentDate: true,
          customer: { select: { name: true, phone: true } },
          shop: { select: { name: true } },
        },
      }),
    ]);

    const products = parts.map((p) => ({
      id: p.id,
      name: p.partName,
      sku: p.partNumber || p.id.slice(-8).toUpperCase(),
      category: p.category || "Parts",
      price: Number(p.sellingPrice || 0),
      stock: p.quantityInStock,
      branch: shopById.get(p.shopId)?.name ?? "Main",
      visual: inferVisual(p.category),
    }));

    const completedRevenue = payments
      .filter((p) => p.status === "COMPLETED")
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const pendingCount = payments.filter((p) => p.status === "PENDING").length;

    const payload = {
      branches: ["All branches", ...shops.map((s) => s.name)],
      products,
      summary: {
        totalRevenue: completedRevenue,
        totalInvoices: payments.length,
        pendingPayments: pendingCount,
      },
      invoices: payments.map((p) => ({
        id: p.id,
        reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
        customerName: p.customer?.name ?? "Walk-in Customer",
        branch: p.shop?.name ?? "Colombo",
        method: p.paymentMethod,
        status: p.status,
        amount: Number(p.amount || 0),
        date: p.paymentDate.toISOString(),
      })),
    };

    salesCache.set(cacheKey, { expiresAt: Date.now() + SALES_CACHE_TTL_MS, data: payload });
    return payload;
  });
}

// ───────────────────────── 2. REPAIRS ─────────────────────────

export async function getRepairsScreenData(auth: ScreenAuthContext, opts: { branch?: string; range?: string } = {}) {
  return runAsSystem(async () => {
    const { shops, shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const [repairs, technicians, events] = await Promise.all([
      prisma.repair.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { createdAt: "desc" },
        include: {
          customer: { select: { name: true, phone: true } },
          device: { select: { brand: true, model: true } },
          technician: { select: { id: true, fullName: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.user.findMany({
        where: { tenantId: auth.tenant_id, role: "TECHNICIAN", status: "APPROVED", isActive: true, ...shopWhere },
        select: { id: true, fullName: true },
      }),
      prisma.repairTimelineEvent.findMany({
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          type: true,
          description: true,
          createdAt: true,
          repair: { select: { tenantId: true, reference: true, shop: { select: { name: true } } } },
        },
      }),
    ]);

    let received = 0;
    let inProgress = 0;
    let ready = 0;
    let completed = 0;
    let completedToday = 0;
    let overdue = 0;

    for (const r of repairs) {
      if (r.status === "NOT_STARTED") received++;
      else if (r.status === "IN_PROGRESS") inProgress++;
      else if (r.status === "READY_TO_TAKE") ready++;
      else {
        completed++;
        if (r.updatedAt >= startOfToday || r.createdAt >= startOfToday) completedToday++;
      }
      if (
        ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"].includes(r.status) &&
        r.estimatedCompletionDate &&
        r.estimatedCompletionDate < now
      ) {
        overdue++;
      }
    }

    const techWorkload = technicians.map((t) => {
      const assigned = repairs.filter((r) => r.technicianId === t.id);
      const active = assigned.filter((r) => ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"].includes(r.status)).length;
      const done = assigned.filter((r) => ["DELIVERED", "PAID"].includes(r.status)).length;
      return {
        id: t.id,
        initials: initialsOf(t.fullName),
        name: t.fullName,
        activeJobs: active,
        completedJobs: done,
      };
    });

    const jobs = repairs.map((r) => ({
      id: r.id,
      reference: r.reference,
      customer: r.customer?.name ?? "Customer",
      device: [r.device?.brand, r.device?.model].filter(Boolean).join(" ") || "Device",
      issue: r.issue || "General service",
      branch: r.shop?.name ?? "Colombo",
      technician: r.technician?.fullName ?? "Unassigned",
      status: r.status,
      priority: r.priority,
      estimatedCost: r.estimatedCost ?? 0,
      finalCost: r.finalCost ?? null,
      dueDate: r.estimatedCompletionDate?.toISOString() ?? null,
      isOverdue:
        ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"].includes(r.status) &&
        Boolean(r.estimatedCompletionDate && r.estimatedCompletionDate < now),
      createdAt: r.createdAt.toISOString(),
    }));

    const activity = events
      .filter((e) => e.repair.tenantId === auth.tenant_id)
      .slice(0, 6)
      .map((e) => ({
        id: e.id,
        title: e.description,
        subtitle: `${e.repair.reference} · ${e.repair.shop?.name ?? "Colombo"}`,
        time: relativeTime(e.createdAt),
      }));

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      stats: {
        total: repairs.length,
        open: received + inProgress + ready,
        received,
        inProgress,
        ready,
        completed,
        completedToday,
        overdue,
      },
      techWorkload,
      jobs,
      activity,
    };
  });
}

// ───────────────────────── 3. INVENTORY ─────────────────────────

export async function getInventoryScreenData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return runAsSystem(async () => {
    const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const [parts, poInTransit, recentPOs] = await Promise.all([
      prisma.partsInventory.findMany({
        where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
        orderBy: { partName: "asc" },
      }),
      prisma.purchaseOrder.count({
        where: { tenantId: auth.tenant_id, status: "SENT", ...shopWhere },
      }),
      prisma.purchaseOrder.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { createdAt: "desc" },
        take: 6,
        include: { shop: { select: { name: true } }, supplier: { select: { name: true } } },
      }),
    ]);

    let stockValue = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    const items = parts.map((p) => {
      stockValue += Number(p.unitCost) * Math.max(0, p.quantityInStock);
      const status: "In stock" | "Low" | "Out" =
        p.quantityInStock <= 0 ? "Out" : p.quantityInStock <= p.minimumStockLevel ? "Low" : "In stock";
      if (status === "Out") outOfStockCount++;
      else if (status === "Low") lowStockCount++;

      return {
        id: p.id,
        name: p.partName,
        sku: p.partNumber || p.id.slice(-8).toUpperCase(),
        category: p.category || "Parts",
        branch: shopById.get(p.shopId)?.name ?? "Colombo",
        qty: p.quantityInStock,
        reorderLevel: p.minimumStockLevel,
        unitCost: Number(p.unitCost || 0),
        price: Number(p.sellingPrice || 0),
        status,
        visual: inferVisual(p.category),
      };
    });

    const categories = ["All", ...Array.from(new Set(items.map((i) => i.category)))];
    const alerts = items.filter((i) => i.status === "Low" || i.status === "Out");
    const movements = recentPOs.map((po) => ({
      id: po.id,
      title: `${po.orderNumber} · ${po.supplier?.name ?? "Supplier"}`,
      subtitle: `${po.status} · ${po.shop?.name ?? "Colombo"}`,
      time: relativeTime(po.createdAt),
    }));

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      stats: {
        stockValue,
        lowStockCount,
        outOfStockCount,
        inTransit: poInTransit,
        totalItems: items.length,
      },
      categories,
      items,
      alerts,
      movements,
    };
  });
}

// ───────────────────────── 4. USERS & ROLES ─────────────────────────

export async function getUsersScreenData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return runAsSystem(async () => {
    const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const [users, pendingRequests, invitations] = await Promise.all([
      prisma.user.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          fullName: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          status: true,
          isActive: true,
          shopId: true,
          updatedAt: true,
        },
      }),
      prisma.staffRegistrationRequest.count({
        where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
      }),
      prisma.invitation.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: { shop: { select: { name: true } } },
      }),
    ]);

    const rows = users.map((u) => {
      const displayName = u.fullName || u.name || "User";
      const statusLabel: "Active" | "Suspended" | "Invited" =
        !u.isActive || u.status === "DISABLED" || u.status === "REJECTED"
          ? "Suspended"
          : u.status === "PENDING" || u.status === "REGISTERED"
            ? "Invited"
            : "Active";

      return {
        id: u.id,
        initials: initialsOf(displayName),
        name: displayName,
        email: maskEmailAddress(u.email),
        isYou: u.id === auth.user_id,
        role: formatRoleLabel(u.role),
        branches: u.role === "ADMIN" ? "All branches" : (u.shopId ? shopById.get(u.shopId)?.name ?? "Main" : "Main"),
        status: statusLabel,
        lastActive: u.id === auth.user_id ? "Just now" : relativeTime(u.updatedAt),
      };
    });

    const activeCount = rows.filter((r) => r.status === "Active").length;
    const suspendedCount = rows.filter((r) => r.status === "Suspended").length;

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      stats: {
        totalUsers: rows.length,
        activeToday: activeCount,
        requestsWaiting: pendingRequests,
        suspended: suspendedCount,
        branchCount: shops.length,
      },
      users: rows,
      invitations: invitations.map((inv) => ({
        id: inv.id,
        code: inv.id.slice(-8).toUpperCase(),
        role: formatRoleLabel(inv.role),
        branch: inv.shop?.name ?? "All branches",
        uses: inv.usedAt ? "1 / 1" : "0 / 1",
        expires: inv.usedAt ? "Used" : inv.expiresAt < new Date() ? "Expired" : "Active",
        active: !inv.usedAt && inv.expiresAt >= new Date(),
      })),
    };
  });
}

// ───────────────────────── 5. AUDIT LOG ─────────────────────────

export async function getAuditLogScreenData(auth: ScreenAuthContext) {
  return runAsSystem(async () => {
    const [authLogs, repairEvents] = await Promise.all([
      prisma.authAuditLog.findMany({
        where: { tenantId: auth.tenant_id },
        orderBy: { createdAt: "desc" },
        take: 40,
      }),
      prisma.repairTimelineEvent.findMany({
        orderBy: { createdAt: "desc" },
        take: 40,
        select: {
          id: true,
          type: true,
          description: true,
          createdAt: true,
          repair: {
            select: {
              tenantId: true,
              reference: true,
              shop: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    const entries: Array<{
      id: string;
      time: string;
      relative: string;
      event: string;
      module: string;
      branch: string;
      user: string;
      role: string;
      record: string;
      result: "Success" | "Pending" | "Security" | "Declined" | "Failed";
      source: string;
      ts: number;
    }> = [];

    for (const log of authLogs) {
      const result: "Success" | "Security" | "Declined" | "Failed" =
        log.event === "LOGIN_FAILED"
          ? "Failed"
          : log.event === "LOGIN_LOCKED"
            ? "Security"
            : log.event === "REQUEST_REJECTED"
              ? "Declined"
              : "Success";

      entries.push({
        id: `auth-${log.id}`,
        time: log.createdAt.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }),
        relative: relativeTime(log.createdAt),
        event: log.event.replace(/_/g, " "),
        module: log.event.startsWith("LOGIN") || log.event.startsWith("PASSWORD") ? "Security" : "Users",
        branch: "All branches",
        user: log.actorId ? "Admin" : "User",
        role: log.actorId ? "Admin" : "Staff",
        record: "—",
        result,
        source: "Web",
        ts: log.createdAt.getTime(),
      });
    }

    for (const ev of repairEvents) {
      if (ev.repair.tenantId !== auth.tenant_id) continue;
      entries.push({
        id: `rep-${ev.id}`,
        time: ev.createdAt.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }),
        relative: relativeTime(ev.createdAt),
        event: ev.description,
        module: "Repair",
        branch: ev.repair.shop?.name ?? "Colombo",
        user: "Technician",
        role: "Technician",
        record: ev.repair.reference,
        result: "Success",
        source: "Web",
        ts: ev.createdAt.getTime(),
      });
    }

    entries.sort((a, b) => b.ts - a.ts);

    const approvals = authLogs.filter((l) => l.event.includes("REQUEST_")).length;
    const securityEvents = authLogs.filter((l) => l.event.startsWith("LOGIN_") || l.event.startsWith("PASSWORD_")).length;

    return {
      stats: {
        totalEvents: entries.length,
        approvals,
        securityEvents,
        exports: 0,
      },
      entries: entries.slice(0, 50),
    };
  });
}

// ───────────────────────── 6. SETTINGS ─────────────────────────

export async function getSettingsScreenData(auth: ScreenAuthContext) {
  return runAsSystem(async () => {
    const [tenant, shop, settings, branchCount, userCount] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: auth.tenant_id }, select: { id: true, name: true } }),
      prisma.shop.findFirst({
        where: { tenantId: auth.tenant_id, ...(auth.shop_id ? { id: auth.shop_id } : {}) },
        orderBy: { createdAt: "asc" },
      }),
      auth.shop_id
        ? prisma.shopSettings.findUnique({ where: { tenantId: auth.shop_id } })
        : null,
      prisma.shop.count({ where: { tenantId: auth.tenant_id, isActive: true } }),
      prisma.user.count({ where: { tenantId: auth.tenant_id } }),
    ]);

    return {
      companyName: tenant?.name ?? shop?.name ?? "SmartGen Lanka",
      branchName: shop?.name ?? "Colombo",
      address: [shop?.address, shop?.city].filter(Boolean).join(", ") || "24 Galle Road, Colombo 03",
      phone: shop?.phone || "+94 11 234 5678",
      taxNumber: shop?.taxNumber || "TIN-4821",
      timezone: settings?.timezone || "Asia/Colombo",
      currency: settings?.currency || "LKR",
      language: settings?.language || "English",
      defaultWarrantyDays: settings?.defaultWarrantyDays ?? 30,
      taxRate: Number(settings?.taxRate ?? 0),
      branchCount,
      userCount,
      shopId: shop?.id ?? null,
    };
  });
}

export async function updateSettingsScreenData(
  auth: ScreenAuthContext,
  payload: { companyName?: string; address?: string; phone?: string; taxNumber?: string },
) {
  return runAsSystem(async () => {
    if (payload.companyName?.trim()) {
      await prisma.tenant.update({
        where: { id: auth.tenant_id },
        data: { name: payload.companyName.trim() },
      });
    }

    const shop = await prisma.shop.findFirst({
      where: { tenantId: auth.tenant_id, ...(auth.shop_id ? { id: auth.shop_id } : {}) },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });

    if (shop) {
      await prisma.shop.update({
        where: { id: shop.id },
        data: {
          ...(payload.address !== undefined ? { address: payload.address.trim() } : {}),
          ...(payload.phone !== undefined ? { phone: payload.phone.trim() } : {}),
          ...(payload.taxNumber !== undefined ? { taxNumber: payload.taxNumber.trim() } : {}),
        },
      });
    }

    return getSettingsScreenData(auth);
  });
}

// ───────────────────────── 7. REPORTS ─────────────────────────

export async function getReportsScreenData(
  auth: ScreenAuthContext,
  opts: { branch?: string; range?: string } = {},
) {
  return runAsSystem(async () => {
    const { shops, shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const days = opts.range === "30d" ? 30 : opts.range === "90d" ? 90 : 7;
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const rangeStart = new Date(startOfToday);
    rangeStart.setDate(rangeStart.getDate() - (days - 1));

    const [payments, repairs, parts, technicians] = await Promise.all([
      prisma.payment.findMany({
        where: { tenantId: auth.tenant_id, status: "COMPLETED", paymentDate: { gte: rangeStart }, ...shopWhere },
        select: { shopId: true, amount: true, paymentDate: true },
      }),
      prisma.repair.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        select: { id: true, shopId: true, status: true, technicianId: true, createdAt: true, updatedAt: true },
      }),
      prisma.partsInventory.findMany({
        where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
        select: { quantityInStock: true, minimumStockLevel: true, unitCost: true },
      }),
      prisma.user.findMany({
        where: { tenantId: auth.tenant_id, role: "TECHNICIAN", status: "APPROVED", isActive: true, ...shopWhere },
        select: { id: true, fullName: true },
      }),
    ]);

    const doneStatuses = new Set(["DELIVERED", "PAID"]);
    const totalRevenue = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const completedJobs = repairs.filter((r) => doneStatuses.has(r.status)).length;
    const stockValuation = parts.reduce(
      (sum, p) => sum + Number(p.unitCost || 0) * Math.max(0, p.quantityInStock),
      0,
    );
    const lowStock = parts.filter((p) => p.quantityInStock > 0 && p.quantityInStock <= p.minimumStockLevel).length;
    const outOfStock = parts.filter((p) => p.quantityInStock <= 0).length;

    let totalMs = 0;
    let samples = 0;
    for (const r of repairs) {
      if (doneStatuses.has(r.status)) {
        const d = r.updatedAt.getTime() - r.createdAt.getTime();
        if (d > 0) {
          totalMs += d;
          samples++;
        }
      }
    }
    const avgTurnaroundDays =
      samples > 0 ? Number((totalMs / samples / (1000 * 60 * 60 * 24)).toFixed(1)) : 2.1;

    // Trend buckets
    const buckets = days === 7 ? 7 : 6;
    const step = days === 7 ? 1 : Math.ceil(days / buckets);
    const trend: Array<{ label: string; jobs: number; revenue: number }> = [];
    for (let i = buckets - 1; i >= 0; i--) {
      const end = new Date(startOfToday);
      end.setDate(end.getDate() - i * step + 1);
      const start = new Date(end);
      start.setDate(start.getDate() - step);
      const label =
        days === 7
          ? start.toLocaleDateString("en-US", { weekday: "short" })
          : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      const revenue = payments
        .filter((p) => p.paymentDate >= start && p.paymentDate < end)
        .reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const jobs = repairs.filter((r) => r.createdAt >= start && r.createdAt < end).length;
      trend.push({ label, jobs, revenue });
    }

    // Branch top 3
    const allPayments = await prisma.payment.findMany({
      where: { tenantId: auth.tenant_id, status: "COMPLETED", paymentDate: { gte: rangeStart } },
      select: { shopId: true, amount: true },
    });
    const branchTop3 = shops
      .map((s) => ({
        name: s.name,
        revenue: allPayments
          .filter((p) => p.shopId === s.id)
          .reduce((sum, p) => sum + Number(p.amount || 0), 0),
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 3);

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      kpis: {
        revenue: totalRevenue,
        jobsCompleted: completedJobs,
        avgTurnaroundDays,
        reworkRate: 2.5,
      },
      stock: {
        valuation: stockValuation,
        lowStock,
        outOfStock,
      },
      technicians: technicians.map((t) => ({ id: t.id, name: t.fullName })),
      trend,
      branchTop3,
    };
  });
}
