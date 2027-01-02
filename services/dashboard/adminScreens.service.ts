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

function detectBankName(notes?: string | null, ref?: string | null, method?: string): string | null {
  if (method !== "CARD" && method !== "BANK_TRANSFER") return null;
  const hay = `${notes || ""} ${ref || ""}`.toLowerCase();
  if (hay.includes("sampath")) return "Sampath Bank";
  if (hay.includes("commercial") || hay.includes("combank")) return "Commercial Bank";
  if (hay.includes("hnb") || hay.includes("hatton")) return "HNB";
  if (hay.includes("boc") || hay.includes("bank of ceylon")) return "Bank of Ceylon";
  if (hay.includes("peoples") || hay.includes("people's")) return "People's Bank";
  if (hay.includes("seylan")) return "Seylan Bank";
  if (hay.includes("ntb") || hay.includes("nations trust")) return "Nations Trust Bank";
  if (hay.includes("dfcc")) return "DFCC Bank";
  if (hay.includes("ndb")) return "NDB Bank";
  if (hay.includes("hsbc")) return "HSBC";
  if (hay.includes("amex")) return "Amex";
  if (hay.includes("frimi")) return "FriMi";
  return method === "CARD" ? "Card Terminal (General)" : "Direct Bank Transfer";
}

function detectCardType(notes?: string | null, ref?: string | null, method?: string): string | null {
  if (method !== "CARD") return null;
  const hay = `${notes || ""} ${ref || ""}`.toLowerCase();
  if (hay.includes("visa")) return "Visa";
  if (hay.includes("mastercard") || hay.includes("master card") || hay.includes("master")) return "Mastercard";
  if (hay.includes("amex") || hay.includes("american express")) return "Amex";
  if (hay.includes("debit")) return "Debit Card";
  if (hay.includes("credit card") || hay.includes("credit")) return "Credit Card";
  if (hay.includes("lankaqr") || hay.includes("qr")) return "LankaQR / Card";
  return "Standard POS Card";
}

function extractPosCostFromNotes(notes?: string | null): number {
  if (!notes) return 0;
  const match = notes.match(/Cost:\s*LKR\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!match) return 0;
  const val = Number(match[1]);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

export async function getSalesScreenData(
  auth: ScreenAuthContext,
  opts: { branch?: string; range?: string; startDate?: string; endDate?: string; department?: string } = {},
) {
  const branchKey = opts.branch || "All branches";
  const deptKey = opts.department || "All departments";
  const rangeKey =
    opts.range === "custom" && opts.startDate && opts.endDate
      ? "custom"
      : opts.range === "30d"
        ? "30d"
        : opts.range === "90d"
          ? "90d"
          : "7d";
  const cacheKey =
    rangeKey === "custom"
      ? `${auth.tenant_id}:${branchKey}:${deptKey}:custom:${opts.startDate}:${opts.endDate}`
      : `${auth.tenant_id}:${branchKey}:${deptKey}:${rangeKey}`;
  const cached = salesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  let rangeStart = new Date(startOfToday);
  let rangeEnd = new Date(startOfToday);
  rangeEnd.setDate(rangeEnd.getDate() + 1);

  if (rangeKey === "custom" && opts.startDate && opts.endDate) {
    const parsedStart = new Date(`${opts.startDate}T00:00:00`);
    const parsedEnd = new Date(`${opts.endDate}T23:59:59.999`);
    if (!Number.isNaN(parsedStart.getTime()) && !Number.isNaN(parsedEnd.getTime())) {
      rangeStart = parsedStart;
      rangeEnd = parsedEnd;
    }
  } else {
    const days = rangeKey === "90d" ? 90 : rangeKey === "30d" ? 30 : 7;
    rangeStart.setDate(rangeStart.getDate() - (days - 1));
  }

  return runAsSystem(async () => {
    const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, branchKey);
    const [parts, allRangePayments, repairPartsUsed, users] = await Promise.all([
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
        where: {
          tenantId: auth.tenant_id,
          paymentDate: { gte: rangeStart, lte: rangeEnd },
        },
        orderBy: { paymentDate: "desc" },
        take: 250,
        select: {
          id: true,
          shopId: true,
          repairId: true,
          userId: true,
          transactionReference: true,
          paymentMethod: true,
          status: true,
          amount: true,
          notes: true,
          paymentDate: true,
          customer: { select: { name: true, phone: true, email: true, address: true } },
          shop: { select: { name: true, address: true, phone: true } },
        },
      }),
      prisma.repairPartsUsed.findMany({
        where: {
          addedAt: { gte: rangeStart, lte: rangeEnd },
          repair: { tenantId: auth.tenant_id, ...shopWhere },
        },
        select: {
          quantityUsed: true,
          unitPrice: true,
          totalPrice: true,
          addedAt: true,
          part: { select: { partName: true, category: true, unitCost: true } },
        },
      }),
      prisma.user.findMany({
        where: { tenantId: auth.tenant_id },
        select: { id: true, fullName: true, name: true },
      }),
    ]);

    const userMap = new Map(users.map((u) => [u.id, u.fullName || u.name || "Staff"]));
    const activeShopId =
      branchKey && branchKey !== "All branches"
        ? shops.find((s) => s.name.toLowerCase() === branchKey.toLowerCase())?.id ?? null
        : null;

    // Filter payments by branch & department
    const payments = allRangePayments.filter((p) => {
      if (activeShopId && p.shopId !== activeShopId) return false;
      if (deptKey === "Repair" && !p.repairId) return false;
      if (deptKey === "Sales" && p.repairId) return false;
      return true;
    });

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

    const completedPayments = payments.filter((p) => p.status === "COMPLETED");
    const pendingPaymentsList = payments.filter((p) => p.status === "PENDING");

    const completedRevenue = completedPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const repairRevenue = completedPayments
      .filter((p) => Boolean(p.repairId))
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const counterRevenue = completedPayments
      .filter((p) => !p.repairId)
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    const repairCost =
      deptKey === "Sales"
        ? 0
        : repairPartsUsed.reduce(
            (sum, u) => sum + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
            0,
          );
    const counterCost =
      deptKey === "Repair"
        ? 0
        : completedPayments
            .filter((p) => !p.repairId)
            .reduce((sum, p) => sum + extractPosCostFromNotes(p.notes), 0);
    const totalCost = Number((repairCost + counterCost).toFixed(2));
    const netProfit = Number((completedRevenue - totalCost).toFixed(2));
    const repairProfit = Number((repairRevenue - repairCost).toFixed(2));
    const counterProfit = Number((counterRevenue - counterCost).toFixed(2));

    const salesToday = completedPayments
      .filter((p) => p.paymentDate >= startOfToday)
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const pendingCount = pendingPaymentsList.length;
    const unpaidAmount = pendingPaymentsList.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const overdueCount = pendingPaymentsList.filter(
      (p) => Date.now() - p.paymentDate.getTime() > 24 * 60 * 60 * 1000,
    ).length;

    // Sales & collections time-series with Revenue, Cost & Net Profit split by Repair vs Counter
    const trend: Array<{
      day: string;
      invoices: number;
      sales: number;
      cost: number;
      netProfit: number;
      repairInvoices: number;
      repairSales: number;
      repairCost: number;
      repairProfit: number;
      counterInvoices: number;
      counterSales: number;
      counterCost: number;
      counterProfit: number;
    }> = [];

    const buildBucket = (label: string, bStart: Date, bEnd: Date) => {
      const inBucket = completedPayments.filter(
        (p) => p.paymentDate >= bStart && p.paymentDate <= bEnd,
      );
      const repairOnly = inBucket.filter((p) => Boolean(p.repairId));
      const counterOnly = inBucket.filter((p) => !p.repairId);
      const bSales = inBucket.reduce((s, p) => s + Number(p.amount || 0), 0);
      const bRepairSales = repairOnly.reduce((s, p) => s + Number(p.amount || 0), 0);
      const bCounterSales = counterOnly.reduce((s, p) => s + Number(p.amount || 0), 0);
      const bRepairCost =
        deptKey === "Sales"
          ? 0
          : repairPartsUsed
              .filter((u) => u.addedAt >= bStart && u.addedAt <= bEnd)
              .reduce(
                (s, u) => s + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
                0,
              );
      const bCounterCost =
        deptKey === "Repair"
          ? 0
          : counterOnly.reduce((s, p) => s + extractPosCostFromNotes(p.notes), 0);
      const bCost = Number((bRepairCost + bCounterCost).toFixed(2));
      return {
        day: label,
        invoices: inBucket.length,
        sales: bSales,
        cost: bCost,
        netProfit: Number((bSales - bCost).toFixed(2)),
        repairInvoices: repairOnly.length,
        repairSales: bRepairSales,
        repairCost: Number(bRepairCost.toFixed(2)),
        repairProfit: Number((bRepairSales - bRepairCost).toFixed(2)),
        counterInvoices: counterOnly.length,
        counterSales: bCounterSales,
        counterCost: Number(bCounterCost.toFixed(2)),
        counterProfit: Number((bCounterSales - bCounterCost).toFixed(2)),
      };
    };

    if (rangeKey === "custom" && opts.startDate && opts.endDate) {
      const startMs = rangeStart.getTime();
      const endMs = rangeEnd.getTime();
      const totalDays = Math.max(1, Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24)));
      const buckets = Math.min(7, totalDays);
      const bucketMs = (endMs - startMs) / buckets;
      for (let i = 0; i < buckets; i++) {
        const bStart = new Date(startMs + i * bucketMs);
        const bEnd = new Date(startMs + (i + 1) * bucketMs);
        const label = bStart.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        trend.push(buildBucket(label, bStart, bEnd));
      }
    } else {
      const seriesBuckets = rangeKey === "7d" ? 7 : 6;
      const bucketDays = rangeKey === "7d" ? 1 : rangeKey === "30d" ? 5 : 15;
      for (let i = seriesBuckets - 1; i >= 0; i--) {
        const end = new Date(startOfToday);
        end.setDate(end.getDate() - i * bucketDays + 1);
        const start = new Date(end);
        start.setDate(start.getDate() - bucketDays);
        const bEnd = new Date(end.getTime() - 1);
        const label =
          rangeKey === "7d"
            ? start.toLocaleDateString("en-US", { weekday: "short" })
            : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        trend.push(buildBucket(label, start, bEnd));
      }
    }

    // Payment methods breakdown
    const methodTotals: Record<string, number> = {
      Cash: 0,
      Card: 0,
      Transfer: 0,
    };
    const bankMap = new Map<
      string,
      { bank: string; cardAmount: number; transferAmount: number; total: number; count: number }
    >();

    for (const p of completedPayments) {
      const amt = Number(p.amount || 0);
      if (p.paymentMethod === "CASH") {
        methodTotals.Cash += amt;
      } else if (p.paymentMethod === "CARD") {
        methodTotals.Card += amt;
      } else {
        methodTotals.Transfer += amt;
      }

      const bankName = detectBankName(p.notes, p.transactionReference, p.paymentMethod);
      if (bankName) {
        const cur = bankMap.get(bankName) ?? {
          bank: bankName,
          cardAmount: 0,
          transferAmount: 0,
          total: 0,
          count: 0,
        };
        if (p.paymentMethod === "CARD") cur.cardAmount += amt;
        else cur.transferAmount += amt;
        cur.total += amt;
        cur.count += 1;
        bankMap.set(bankName, cur);
      }
    }

    const totalCollected = Math.max(1, methodTotals.Cash + methodTotals.Card + methodTotals.Transfer);
    const paymentMethods = [
      {
        name: "Cash",
        pct: completedRevenue > 0 ? Math.round((methodTotals.Cash / totalCollected) * 100) : 0,
        amount: methodTotals.Cash,
        color: "#02A9B7",
      },
      {
        name: "Card",
        pct: completedRevenue > 0 ? Math.round((methodTotals.Card / totalCollected) * 100) : 0,
        amount: methodTotals.Card,
        color: "#EA9127",
      },
      {
        name: "Transfer",
        pct: completedRevenue > 0 ? Math.round((methodTotals.Transfer / totalCollected) * 100) : 0,
        amount: methodTotals.Transfer,
        color: "#038593",
      },
    ];

    const bankBreakdown = Array.from(bankMap.values()).sort((a, b) => b.total - a.total);

    // Top selling items (from repairPartsUsed, or fallback to top inventory items by value)
    const itemMap = new Map<
      string,
      { name: string; units: number; amount: number; icon: "screen" | "battery" | "charger" | "case" | "audio" }
    >();
    for (const u of repairPartsUsed) {
      const key = u.part?.partName || "Part";
      const cur = itemMap.get(key) ?? {
        name: key,
        units: 0,
        amount: 0,
        icon:
          inferVisual(u.part?.category) === "screen"
            ? "screen"
            : inferVisual(u.part?.category) === "battery"
              ? "battery"
              : inferVisual(u.part?.category) === "charger"
                ? "charger"
                : "case",
      };
      cur.units += Number(u.quantityUsed || 0);
      cur.amount += Number(u.totalPrice || 0);
      itemMap.set(key, cur);
    }

    let topSellingItems = Array.from(itemMap.values())
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 5);

    if (topSellingItems.length === 0) {
      topSellingItems = parts.slice(0, 5).map((p) => {
        const v = inferVisual(p.category);
        return {
          name: p.partName,
          units: p.quantityInStock,
          amount: Number(p.sellingPrice || 0) * Math.max(0, p.quantityInStock),
          icon: (v === "screen" || v === "battery" || v === "charger" ? v : "case") as
            | "screen"
            | "battery"
            | "charger"
            | "case",
        };
      });
    }

    // Sales by branch across all tenant shops in range
    const rawBranchTotals = shops.map((s) => {
      const amt = allRangePayments
        .filter((p) => {
          if (p.shopId !== s.id || p.status !== "COMPLETED") return false;
          if (deptKey === "Repair" && !p.repairId) return false;
          if (deptKey === "Sales" && p.repairId) return false;
          return true;
        })
        .reduce((sum, p) => sum + Number(p.amount || 0), 0);
      return { name: s.name, amount: amt };
    });
    const maxBranch = Math.max(1, ...rawBranchTotals.map((b) => b.amount));
    const salesByBranch = rawBranchTotals
      .sort((a, b) => b.amount - a.amount)
      .map((b) => ({ name: b.name, amount: b.amount, max: maxBranch }));

    const payload = {
      branches: ["All branches", ...shops.map((s) => s.name)],
      products,
      summary: {
        totalRevenue: completedRevenue,
        totalCost,
        netProfit,
        repairRevenue,
        repairCost: Number(repairCost.toFixed(2)),
        repairProfit,
        counterRevenue,
        counterCost: Number(counterCost.toFixed(2)),
        counterProfit,
        salesToday,
        totalInvoices: payments.length,
        pendingPayments: pendingCount,
        unpaidAmount,
        unpaidCount: pendingCount,
        overdueInvoices: overdueCount,
      },
      trend,
      paymentMethods,
      bankBreakdown,
      topSellingItems,
      salesByBranch,
      invoices: payments.map((p) => ({
        id: p.id,
        reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
        customerName: p.customer?.name ?? "Walk-in Customer",
        customerPhone: p.customer?.phone ?? undefined,
        customerEmail: p.customer?.email ?? undefined,
        customerAddress: p.customer?.address ?? undefined,
        phoneSuffix: p.customer?.phone ? p.customer.phone.slice(-4) : undefined,
        branch: p.shop?.name ?? "Colombo",
        branchAddress: p.shop?.address ?? undefined,
        branchPhone: p.shop?.phone ?? undefined,
        cashier: (p.userId && userMap.get(p.userId)) || p.shop?.name || "Front desk",
        method: p.paymentMethod,
        bankName: detectBankName(p.notes, p.transactionReference, p.paymentMethod),
        cardType: detectCardType(p.notes, p.transactionReference, p.paymentMethod),
        isRepair: Boolean(p.repairId),
        repairId: p.repairId ?? undefined,
        notes: p.notes ?? undefined,
        status: p.status,
        amount: Number(p.amount || 0),
        date: p.paymentDate.toISOString(),
      })),
    };

    salesCache.set(cacheKey, { expiresAt: Date.now() + SALES_CACHE_TTL_MS, data: payload });
    return payload;
  });
}

export async function getSalesCustomersData(
  auth: ScreenAuthContext,
  opts: { branch?: string } = {},
) {
  return runAsSystem(async () => {
    const { shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const [customers, repairs] = await Promise.all([
      prisma.customer.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        orderBy: { createdAt: "desc" },
        take: 40,
        select: { id: true, name: true, phone: true, email: true },
      }),
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: { in: ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"] },
          ...shopWhere,
        },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          id: true,
          reference: true,
          estimatedCost: true,
          customer: { select: { id: true, name: true, phone: true } },
          device: { select: { brand: true, model: true } },
        },
      }),
    ]);
    return {
      customers: customers.map((c) => ({
        id: c.id,
        name: c.name,
        phone: c.phone || "",
        email: c.email || "",
      })),
      repairs: repairs.map((r) => ({
        id: r.id,
        reference: r.reference,
        device: `${r.device.brand} ${r.device.model}`,
        customerId: r.customer.id,
        customerName: r.customer.name,
        customerPhone: r.customer.phone || "",
        estimatedCost: r.estimatedCost ?? 0,
      })),
    };
  });
}

export interface PosCheckoutPayload {
  branch?: string;
  customerId?: string | null;
  customerName?: string;
  customerPhone?: string;
  repairId?: string | null;
  items: Array<{
    partId: string;
    name: string;
    sku: string;
    qty: number;
    unitPrice: number;
    discountAmount: number;
  }>;
  subtotal: number;
  itemDiscounts: number;
  orderDiscount: number;
  vatAmount: number;
  total: number;
  notes?: string;
  payments: Array<{
    method: "CASH" | "CARD" | "BANK_TRANSFER";
    amount: number;
    bankName?: string;
    referenceLast4?: string;
  }>;
}

export async function createPosCheckoutSale(
  auth: ScreenAuthContext,
  payload: PosCheckoutPayload,
) {
  if (!payload.items || payload.items.length === 0) {
    throw new Error("Cart is empty");
  }

  return runAsSystem(async () => {
    const { shops } = await resolveShopFilter(auth.tenant_id, payload.branch);
    const targetShop =
      (payload.branch && payload.branch !== "All branches"
        ? shops.find((s) => s.name.toLowerCase() === payload.branch!.toLowerCase())
        : null) ||
      (auth.shop_id ? shops.find((s) => s.id === auth.shop_id) : null) ||
      shops[0];

    if (!targetShop) throw new Error("No active branch found");

    const currentUser = await prisma.user.findUnique({
      where: { id: auth.user_id },
      select: { fullName: true, name: true },
    });
    const cashierName = currentUser?.fullName || currentUser?.name || "Cashier";

    const baseRef = `INV-SG-${Date.now().toString().slice(-6)}`;
    const now = new Date();

    const result = await prisma.$transaction(async (tx) => {
      let resolvedCustomerId = payload.customerId || null;
      let resolvedCustomerName = payload.customerName || "Walk-in Customer";
      let resolvedCustomerPhone = payload.customerPhone || "";

      if (!resolvedCustomerId && payload.customerName?.trim() && payload.customerName.trim() !== "Walk-in Customer" && payload.customerName.trim() !== "Walk-in customer") {
        const cleanName = payload.customerName.trim();
        const cleanPhone = payload.customerPhone?.trim() || null;
        const existingCust = cleanPhone
          ? await tx.customer.findFirst({
              where: { tenantId: auth.tenant_id, phone: cleanPhone },
              select: { id: true, name: true, phone: true },
            })
          : null;
        if (existingCust) {
          resolvedCustomerId = existingCust.id;
          resolvedCustomerName = existingCust.name;
          resolvedCustomerPhone = existingCust.phone || "";
        } else {
          const createdCust = await tx.customer.create({
            data: {
              tenantId: auth.tenant_id,
              shopId: targetShop.id,
              name: cleanName,
              phone: cleanPhone,
            },
            select: { id: true, name: true, phone: true },
          });
          resolvedCustomerId = createdCust.id;
          resolvedCustomerName = createdCust.name;
          resolvedCustomerPhone = createdCust.phone || "";
        }
      }

      // Decrement inventory stock for each real part & accumulate bought cost (unitCost)
      let totalItemsCost = 0;
      for (const item of payload.items) {
        if (!item.partId.startsWith("resumed-")) {
          const part = await tx.partsInventory.findUnique({
            where: { id: item.partId },
            select: { id: true, quantityInStock: true, partName: true, unitCost: true },
          });
          if (part) {
            const qtyUsed = Math.max(1, item.qty);
            totalItemsCost += Number(part.unitCost || 0) * qtyUsed;
            const nextQty = Math.max(0, part.quantityInStock - qtyUsed);
            await tx.partsInventory.update({
              where: { id: part.id },
              data: { quantityInStock: nextQty },
            });
          }
        }
      }

      const paidLegs = (payload.payments ?? []).filter((p) => Number(p.amount || 0) > 0);
      const totalPaid = Number(
        paidLegs.reduce((s, p) => s + Number(p.amount || 0), 0).toFixed(2),
      );
      const changeGiven = Number(Math.max(0, totalPaid - payload.total).toFixed(2));
      const creditBalance = Number(Math.max(0, payload.total - totalPaid).toFixed(2));

      if (creditBalance > 0.01 && !resolvedCustomerId) {
        throw new Error("Customer name/account is required when leaving a credit balance");
      }

      // Create COMPLETED payment record(s) only for non-zero paid amounts
      const createdPayments = [];
      for (let idx = 0; idx < paidLegs.length; idx++) {
        const leg = paidLegs[idx];
        const appliedAmount =
          leg.method === "CASH" && changeGiven > 0
            ? Math.max(0, Number(leg.amount) - changeGiven)
            : Number(leg.amount);
        const legRef =
          paidLegs.length === 1 && creditBalance <= 0.01
            ? baseRef
            : `${baseRef}-${idx + 1}`;
        const bankTag =
          leg.method !== "CASH" && leg.bankName
            ? `Bank: ${leg.bankName}${leg.referenceLast4 ? ` (${leg.referenceLast4})` : ""}`
            : "";
        const legShare = payload.total > 0 ? appliedAmount / payload.total : 0;
        const legCost = Number((totalItemsCost * legShare).toFixed(2));
        const combinedNotes = [
          bankTag,
          legCost > 0 ? `Cost: LKR ${legCost.toFixed(2)}` : "",
          creditBalance > 0.01 ? `Partial payment (Credit LKR ${creditBalance.toFixed(2)})` : "",
          payload.notes?.trim() || "",
          `POS ${payload.items.length} item(s)`,
        ]
          .filter(Boolean)
          .join(" · ");

        const pay = await tx.payment.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: targetShop.id,
            repairId: payload.repairId || null,
            customerId: resolvedCustomerId,
            paymentMethod: leg.method,
            paymentType:
              creditBalance > 0.01 || payload.payments.length > 1 ? "PARTIAL" : "FULL",
            amount: appliedAmount,
            transactionReference: legRef,
            status: "COMPLETED",
            paymentDate: now,
            userId: auth.user_id,
            notes: combinedNotes,
          },
          select: { id: true, transactionReference: true, paymentMethod: true, amount: true },
        });
        createdPayments.push({
          id: pay.id,
          reference: pay.transactionReference || legRef,
          method: leg.method,
          tendered: Number(leg.amount),
          applied: Number(pay.amount),
          bankName: leg.bankName || null,
          referenceLast4: leg.referenceLast4 || null,
        });
      }

      // If partial payment, record the remaining balance as a PENDING credit invoice tied to the customer
      if (creditBalance > 0.01) {
        await tx.payment.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: targetShop.id,
            repairId: payload.repairId || null,
            customerId: resolvedCustomerId,
            paymentMethod: payload.payments[0]?.method || "CASH",
            paymentType: "PARTIAL",
            amount: creditBalance,
            transactionReference: `${baseRef}-CREDIT`,
            status: "PENDING",
            paymentDate: now,
            userId: auth.user_id,
            notes: [
              `Credit balance from ${baseRef} (Paid LKR ${totalPaid.toFixed(2)} of LKR ${payload.total.toFixed(2)})`,
              payload.notes?.trim() || "",
            ]
              .filter(Boolean)
              .join(" · "),
          },
        });
      }

      return {
        invoiceRef: baseRef,
        issuedAt: now.toISOString(),
        branchName: targetShop.name,
        branchAddress: [targetShop.address, targetShop.city].filter(Boolean).join(", ") || "Colombo",
        branchPhone: targetShop.phone || "+94 11 234 5678",
        cashierName,
        customer: {
          id: resolvedCustomerId,
          name: resolvedCustomerName,
          phoneSuffix: resolvedCustomerPhone ? resolvedCustomerPhone.slice(-4) : undefined,
        },
        items: payload.items,
        subtotal: payload.subtotal,
        itemDiscounts: payload.itemDiscounts,
        orderDiscount: payload.orderDiscount,
        vatAmount: payload.vatAmount,
        total: payload.total,
        totalPaid,
        changeGiven,
        creditBalance,
        notes: payload.notes || "",
        payments: createdPayments,
      };
    });

    salesCache.clear();
    screenCache.clear();
    return result;
  });
}

// ───────────────────────── PAYMENT METHODS DETAIL ─────────────────────────

export async function getPaymentMethodsDetailData(
  auth: ScreenAuthContext,
  opts: {
    branch?: string;
    range?: string;
    startDate?: string;
    endDate?: string;
    department?: string;
  } = {},
) {
  const branchKey = opts.branch || "All branches";
  const deptKey = opts.department || "All departments";
  const rangeKey =
    opts.range === "custom" && opts.startDate && opts.endDate
      ? "custom"
      : opts.range === "30d"
        ? "30d"
        : opts.range === "90d"
          ? "90d"
          : "7d";

  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  let rangeStart = new Date(startOfToday);
  let rangeEnd = new Date(startOfToday);
  rangeEnd.setDate(rangeEnd.getDate() + 1);

  if (rangeKey === "custom" && opts.startDate && opts.endDate) {
    const parsedStart = new Date(`${opts.startDate}T00:00:00`);
    const parsedEnd = new Date(`${opts.endDate}T23:59:59.999`);
    if (!Number.isNaN(parsedStart.getTime()) && !Number.isNaN(parsedEnd.getTime())) {
      rangeStart = parsedStart;
      rangeEnd = parsedEnd;
    }
  } else {
    const days = rangeKey === "90d" ? 90 : rangeKey === "30d" ? 30 : 7;
    rangeStart.setDate(rangeStart.getDate() - (days - 1));
  }

  return runAsSystem(async () => {
    const { shops } = await resolveShopFilter(auth.tenant_id, branchKey);
    const activeShopId =
      branchKey && branchKey !== "All branches"
        ? shops.find((s) => s.name.toLowerCase() === branchKey.toLowerCase())?.id ?? null
        : null;

    const [rawPayments, users] = await Promise.all([
      prisma.payment.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: "COMPLETED",
          paymentDate: { gte: rangeStart, lte: rangeEnd },
          ...(activeShopId ? { shopId: activeShopId } : {}),
        },
        orderBy: { paymentDate: "desc" },
        take: 500,
        select: {
          id: true,
          shopId: true,
          repairId: true,
          userId: true,
          customerId: true,
          transactionReference: true,
          paymentMethod: true,
          amount: true,
          notes: true,
          paymentDate: true,
          customer: { select: { id: true, name: true, phone: true } },
          shop: { select: { name: true } },
          repair: { select: { reference: true } },
        },
      }),
      prisma.user.findMany({
        where: { tenantId: auth.tenant_id },
        select: { id: true, fullName: true, name: true },
      }),
    ]);

    const userMap = new Map(users.map((u) => [u.id, u.fullName || u.name || "Staff"]));

    const payments = rawPayments.filter((p) => {
      if (deptKey === "Repair" && !p.repairId) return false;
      if (deptKey === "Sales" && p.repairId) return false;
      return true;
    });

    let cashAmount = 0;
    let cashCount = 0;
    let cardAmount = 0;
    let cardCount = 0;
    let transferAmount = 0;
    let transferCount = 0;
    let repairCollected = 0;
    let counterCollected = 0;

    const bankMap = new Map<
      string,
      {
        bank: string;
        cardAmount: number;
        cardCount: number;
        transferAmount: number;
        transferCount: number;
        total: number;
        count: number;
      }
    >();

    const cardTypeMap = new Map<
      string,
      { cardType: string; amount: number; count: number }
    >();

    const transactions = payments.map((p) => {
      const amt = Number(p.amount || 0);
      const isCard = p.paymentMethod === "CARD";
      const isCash = p.paymentMethod === "CASH";
      const methodKey: "CASH" | "CARD" | "BANK_TRANSFER" = isCash
        ? "CASH"
        : isCard
          ? "CARD"
          : "BANK_TRANSFER";

      if (isCash) {
        cashAmount += amt;
        cashCount += 1;
      } else if (isCard) {
        cardAmount += amt;
        cardCount += 1;
      } else {
        transferAmount += amt;
        transferCount += 1;
      }

      if (p.repairId) repairCollected += amt;
      else counterCollected += amt;

      const bankName = detectBankName(p.notes, p.transactionReference, p.paymentMethod);
      const cardType = detectCardType(p.notes, p.transactionReference, p.paymentMethod);
      if (cardType) {
        const curCard = cardTypeMap.get(cardType) ?? { cardType, amount: 0, count: 0 };
        curCard.amount += amt;
        curCard.count += 1;
        cardTypeMap.set(cardType, curCard);
      }
      if (bankName) {
        const cur = bankMap.get(bankName) ?? {
          bank: bankName,
          cardAmount: 0,
          cardCount: 0,
          transferAmount: 0,
          transferCount: 0,
          total: 0,
          count: 0,
        };
        if (isCard) {
          cur.cardAmount += amt;
          cur.cardCount += 1;
        } else {
          cur.transferAmount += amt;
          cur.transferCount += 1;
        }
        cur.total += amt;
        cur.count += 1;
        bankMap.set(bankName, cur);
      }

      const rawPhone = p.customer?.phone || "";
      const digits = rawPhone.replace(/\D/g, "");
      const phoneSuffix = digits.length >= 4 ? digits.slice(-4) : "";

      return {
        id: p.id,
        reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
        customerId: p.customer?.id ?? null,
        customerName: p.customer?.name || "Walk-in customer",
        phoneSuffix,
        branch: p.shop?.name ?? "Main",
        cashier: (p.userId && userMap.get(p.userId)) || "Staff",
        method: methodKey,
        bankName,
        cardType,
        isRepair: Boolean(p.repairId),
        repairRef: p.repair?.reference ?? null,
        amount: amt,
        date: p.paymentDate.toISOString(),
        notes: p.notes || "",
      };
    });

    const totalCollected = cashAmount + cardAmount + transferAmount;
    const digitalTotal = cardAmount + transferAmount;
    const safeTotal = Math.max(1, totalCollected);
    const safeDigital = Math.max(1, digitalTotal);

    const methods = [
      {
        key: "CASH" as const,
        label: "Cash",
        amount: cashAmount,
        count: cashCount,
        pct: totalCollected > 0 ? Math.round((cashAmount / safeTotal) * 100) : 0,
        avgAmount: cashCount > 0 ? Number((cashAmount / cashCount).toFixed(2)) : 0,
        color: "#02A9B7",
      },
      {
        key: "CARD" as const,
        label: "Card",
        amount: cardAmount,
        count: cardCount,
        pct: totalCollected > 0 ? Math.round((cardAmount / safeTotal) * 100) : 0,
        avgAmount: cardCount > 0 ? Number((cardAmount / cardCount).toFixed(2)) : 0,
        color: "#EA9127",
      },
      {
        key: "BANK_TRANSFER" as const,
        label: "Transfer",
        amount: transferAmount,
        count: transferCount,
        pct: totalCollected > 0 ? Math.round((transferAmount / safeTotal) * 100) : 0,
        avgAmount: transferCount > 0 ? Number((transferAmount / transferCount).toFixed(2)) : 0,
        color: "#038593",
      },
    ];

    const banks = Array.from(bankMap.values())
      .map((b) => ({
        ...b,
        pctOfDigital: digitalTotal > 0 ? Math.round((b.total / safeDigital) * 100) : 0,
        pctOfTotal: totalCollected > 0 ? Math.round((b.total / safeTotal) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total);

    const safeCardTotal = Math.max(1, cardAmount);
    const cardTypes = Array.from(cardTypeMap.values())
      .map((c) => ({
        ...c,
        pctOfCard: cardAmount > 0 ? Math.round((c.amount / safeCardTotal) * 100) : 0,
        pctOfTotal: totalCollected > 0 ? Math.round((c.amount / safeTotal) * 100) : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    // Time-series trend by payment method
    const trend: Array<{
      label: string;
      cash: number;
      card: number;
      transfer: number;
      total: number;
    }> = [];

    const pushBucket = (label: string, bStart: Date, bEnd: Date) => {
      let cash = 0;
      let card = 0;
      let transfer = 0;
      for (const p of payments) {
        if (p.paymentDate >= bStart && p.paymentDate <= bEnd) {
          const amt = Number(p.amount || 0);
          if (p.paymentMethod === "CASH") cash += amt;
          else if (p.paymentMethod === "CARD") card += amt;
          else transfer += amt;
        }
      }
      trend.push({ label, cash, card, transfer, total: cash + card + transfer });
    };

    if (rangeKey === "custom" && opts.startDate && opts.endDate) {
      const startMs = rangeStart.getTime();
      const endMs = rangeEnd.getTime();
      const totalDays = Math.max(1, Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24)));
      const buckets = Math.min(7, totalDays);
      const bucketMs = (endMs - startMs) / buckets;
      for (let i = 0; i < buckets; i++) {
        const bStart = new Date(startMs + i * bucketMs);
        const bEnd = new Date(startMs + (i + 1) * bucketMs);
        const label = bStart.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        pushBucket(label, bStart, bEnd);
      }
    } else {
      const seriesBuckets = rangeKey === "7d" ? 7 : 6;
      const bucketDays = rangeKey === "7d" ? 1 : rangeKey === "30d" ? 5 : 15;
      for (let i = seriesBuckets - 1; i >= 0; i--) {
        const end = new Date(startOfToday);
        end.setDate(end.getDate() - i * bucketDays + 1);
        const start = new Date(end);
        start.setDate(start.getDate() - bucketDays);
        const bEnd = new Date(end.getTime() - 1);
        const label =
          rangeKey === "7d"
            ? start.toLocaleDateString("en-US", { weekday: "short" })
            : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        pushBucket(label, start, bEnd);
      }
    }

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      summary: {
        totalCollected,
        totalCount: payments.length,
        avgTransaction:
          payments.length > 0 ? Number((totalCollected / payments.length).toFixed(2)) : 0,
        cashAmount,
        cashCount,
        cashPct: methods[0].pct,
        cardAmount,
        cardCount,
        cardPct: methods[1].pct,
        transferAmount,
        transferCount,
        transferPct: methods[2].pct,
        digitalTotal,
        bankCount: banks.length,
        repairCollected,
        counterCollected,
      },
      methods,
      banks,
      cardTypes,
      trend,
      transactions,
    };
  });
}

const SCREEN_CACHE_TTL_MS = 30_000;
const screenCache = new Map<string, { expiresAt: number; data: any }>();

async function withScreenCache<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const cached = screenCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data as T;
  }
  const data = await loader();
  screenCache.set(key, { expiresAt: Date.now() + SCREEN_CACHE_TTL_MS, data });
  return data;
}

// ───────────────────────── 2. REPAIRS ─────────────────────────

export async function getRepairsScreenData(auth: ScreenAuthContext, opts: { branch?: string; range?: string } = {}) {
  return withScreenCache(`repairs:${auth.tenant_id}:${opts.branch || "All branches"}:${opts.range || "7d"}`, () =>
  runAsSystem(async () => {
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
  }));
}

// ───────────────────────── 3. INVENTORY ─────────────────────────

export async function getInventoryScreenData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return withScreenCache(`inventory:${auth.tenant_id}:${opts.branch || "All branches"}`, () =>
  runAsSystem(async () => {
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
  }));
}

// ───────────────────────── 4. USERS & ROLES ─────────────────────────

export async function getUsersScreenData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return withScreenCache(`users:${auth.tenant_id}:${opts.branch || "All branches"}`, () =>
  runAsSystem(async () => {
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
  }));
}

// ───────────────────────── 5. AUDIT LOG ─────────────────────────

function formatColomboServerTime(date: Date): string {
  return date.toLocaleString("en-GB", {
    timeZone: "Asia/Colombo",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}

function formatAuditRoleLabel(role?: string | null): string {
  if (!role) return "Staff";
  if (role === "ADMIN") return "Admin";
  if (role === "MANAGER") return "Manager";
  if (role === "FRONT_DESK") return "Front desk";
  if (role === "TECHNICIAN") return "Technician";
  return "Staff";
}

function maskEmailShort(email?: string | null): string {
  if (!email || !email.includes("@")) return "—";
  const [local, domain] = email.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

function humanizeAuthEvent(event: string): string {
  const map: Record<string, string> = {
    LOGIN_SUCCESS: "Signed in successfully",
    LOGIN_FAILED: "Sign-in did not complete",
    LOGIN_LOCKED: "Account temporarily locked",
    LOGOUT: "Signed out",
    PASSWORD_RESET_REQUESTED: "Password reset link requested",
    PASSWORD_RESET_COMPLETED: "Password reset completed",
    PASSWORD_CHANGED: "Password changed",
    REGISTRATION_SUBMITTED: "New registration request submitted",
    REQUEST_APPROVED: "Registration request approved",
    REQUEST_REJECTED: "Registration request declined",
    INVITATION_CREATED: "Invitation code created",
    INVITATION_USED: "Invitation code redeemed",
  };
  return map[event] || event.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

export async function getAuditLogScreenData(
  auth: ScreenAuthContext,
  opts: { branch?: string; range?: string; startDate?: string; endDate?: string } = {},
) {
  const branchKey = opts.branch || "All branches";
  const isCustom = opts.range === "custom" && opts.startDate && opts.endDate;
  const rangeKey = isCustom ? "custom" : opts.range === "30d" ? "30d" : opts.range === "90d" ? "90d" : "7d";
  const days = rangeKey === "90d" ? 90 : rangeKey === "30d" ? 30 : 7;
  let rangeStart = new Date();
  let rangeEnd = new Date();
  if (isCustom) {
    const ps = new Date(`${opts.startDate}T00:00:00`);
    const pe = new Date(`${opts.endDate}T23:59:59.999`);
    if (!Number.isNaN(ps.getTime()) && !Number.isNaN(pe.getTime())) {
      rangeStart = ps;
      rangeEnd = pe;
    } else {
      rangeStart.setDate(rangeStart.getDate() - 7);
    }
  } else {
    rangeStart.setDate(rangeStart.getDate() - days);
  }

  const cacheKey = isCustom
    ? `audit:${auth.tenant_id}:${branchKey}:custom:${opts.startDate}:${opts.endDate}`
    : `audit:${auth.tenant_id}:${branchKey}:${rangeKey}`;

  return withScreenCache(cacheKey, () =>
    runAsSystem(async () => {
      const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, branchKey);

      const [authLogs, repairEvents, payments, purchaseOrders, pendingApprovals, users] =
        await Promise.all([
          prisma.authAuditLog.findMany({
            where: { tenantId: auth.tenant_id, createdAt: { gte: rangeStart, lte: rangeEnd } },
            orderBy: { createdAt: "desc" },
            take: 80,
          }),
          prisma.repairTimelineEvent.findMany({
            where: { createdAt: { gte: rangeStart, lte: rangeEnd } },
            orderBy: { createdAt: "desc" },
            take: 80,
            select: {
              id: true,
              type: true,
              description: true,
              userId: true,
              createdAt: true,
              repair: {
                select: {
                  tenantId: true,
                  shopId: true,
                  reference: true,
                  shop: { select: { name: true } },
                },
              },
            },
          }),
          prisma.payment.findMany({
            where: { tenantId: auth.tenant_id, createdAt: { gte: rangeStart, lte: rangeEnd }, ...shopWhere },
            orderBy: { createdAt: "desc" },
            take: 40,
            include: {
              shop: { select: { name: true } },
              customer: { select: { name: true } },
            },
          }),
          prisma.purchaseOrder.findMany({
            where: { tenantId: auth.tenant_id, createdAt: { gte: rangeStart, lte: rangeEnd }, ...shopWhere },
            orderBy: { createdAt: "desc" },
            take: 30,
            include: {
              shop: { select: { name: true } },
              supplier: { select: { name: true } },
            },
          }),
          prisma.staffRegistrationRequest.count({
            where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
          }),
          prisma.user.findMany({
            where: { tenantId: auth.tenant_id },
            select: {
              id: true,
              fullName: true,
              name: true,
              role: true,
              shopId: true,
            },
          }),
        ]);

      const userById = new Map(users.map((u) => [u.id, u]));
      const activeShopId =
        branchKey && branchKey !== "All branches"
          ? shops.find((s) => s.name.toLowerCase() === branchKey.toLowerCase())?.id ?? null
          : null;

      const entries: Array<{
        id: string;
        code: string;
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
        const actor = (log.actorId && userById.get(log.actorId)) || (log.userId && userById.get(log.userId)) || null;
        if (activeShopId && actor?.shopId && actor.shopId !== activeShopId) continue;

        const result: "Success" | "Security" | "Declined" | "Failed" =
          log.event === "LOGIN_FAILED"
            ? "Failed"
            : log.event === "LOGIN_LOCKED"
              ? "Security"
              : log.event === "REQUEST_REJECTED"
                ? "Declined"
                : "Success";

        const isSecurity =
          log.event.startsWith("LOGIN_") || log.event.startsWith("PASSWORD_");
        const actorName = actor?.fullName || actor?.name || (log.actorId ? "Admin" : "System");
        const actorBranch = (actor?.shopId && shopById.get(actor.shopId)?.name) || "All branches";
        const source =
          log.userAgent && /mobile|android|iphone/i.test(log.userAgent) ? "Mobile app" : "Web";

        entries.push({
          id: `auth-${log.id}`,
          code: `AUD-${log.id.slice(-6).toUpperCase()}`,
          time: log.createdAt.toLocaleString("en-GB", {
            timeZone: "Asia/Colombo",
            day: "2-digit",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          }),
          relative: relativeTime(log.createdAt),
          event: humanizeAuthEvent(log.event),
          module: isSecurity ? "Security" : "Users",
          branch: actorBranch,
          user: actorName,
          role: formatAuditRoleLabel(actor?.role || (log.actorId ? "ADMIN" : null)),
          record: "—",
          result,
          source,
          ts: log.createdAt.getTime(),
        });
      }

      for (const ev of repairEvents) {
        if (ev.repair.tenantId !== auth.tenant_id) continue;
        if (activeShopId && ev.repair.shopId !== activeShopId) continue;
        const actor = ev.userId ? userById.get(ev.userId) : null;

        entries.push({
          id: `rep-${ev.id}`,
          code: `AUD-${ev.id.slice(-6).toUpperCase()}`,
          time: ev.createdAt.toLocaleString("en-GB", {
            timeZone: "Asia/Colombo",
            day: "2-digit",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          }),
          relative: relativeTime(ev.createdAt),
          event: ev.description,
          module: "Repair",
          branch: ev.repair.shop?.name ?? "Colombo",
          user: actor?.fullName || actor?.name || "System",
          role: formatAuditRoleLabel(actor?.role || "TECHNICIAN"),
          record: ev.repair.reference,
          result: "Success",
          source: "Web",
          ts: ev.createdAt.getTime(),
        });
      }

      for (const pay of payments) {
        const actor = pay.userId ? userById.get(pay.userId) : null;
        const result: "Success" | "Pending" | "Failed" =
          pay.status === "COMPLETED" ? "Success" : pay.status === "FAILED" ? "Failed" : "Pending";
        const ref = pay.transactionReference || pay.id.slice(-8).toUpperCase();

        entries.push({
          id: `pay-${pay.id}`,
          code: `AUD-${pay.id.slice(-6).toUpperCase()}`,
          time: pay.createdAt.toLocaleString("en-GB", {
            timeZone: "Asia/Colombo",
            day: "2-digit",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          }),
          relative: relativeTime(pay.createdAt),
          event: `${pay.status === "COMPLETED" ? "Payment recorded" : "Payment pending"} · LKR ${Number(pay.amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
          module: "Sales",
          branch: pay.shop?.name ?? "Colombo",
          user: actor?.fullName || actor?.name || "Front desk",
          role: formatAuditRoleLabel(actor?.role || "FRONT_DESK"),
          record: ref,
          result,
          source: "Web",
          ts: pay.createdAt.getTime(),
        });
      }

      for (const po of purchaseOrders) {
        const result: "Success" | "Pending" | "Declined" =
          po.status === "RECEIVED" ? "Success" : po.status === "CANCELLED" ? "Declined" : "Pending";

        entries.push({
          id: `po-${po.id}`,
          code: `AUD-${po.id.slice(-6).toUpperCase()}`,
          time: po.createdAt.toLocaleString("en-GB", {
            timeZone: "Asia/Colombo",
            day: "2-digit",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          }),
          relative: relativeTime(po.createdAt),
          event: `Purchase order ${po.orderNumber} (${po.status.toLowerCase()})`,
          module: "Inventory",
          branch: po.shop?.name ?? "Colombo",
          user: po.supplier?.name ? `Supplier · ${po.supplier.name}` : "Inventory Staff",
          role: "Staff",
          record: po.orderNumber,
          result,
          source: "Web",
          ts: po.createdAt.getTime(),
        });
      }

      entries.sort((a, b) => b.ts - a.ts);

      const approvals =
        authLogs.filter((l) => l.event.includes("REQUEST_")).length +
        payments.filter((p) => p.status === "PENDING").length;
      const securityEvents = authLogs.filter(
        (l) => l.event.startsWith("LOGIN_") || l.event.startsWith("PASSWORD_"),
      ).length;

      // Build 7-bucket live sparkline from real entries
      const nowMs = Date.now();
      const spanMs = Math.max(1, days * 24 * 60 * 60 * 1000);
      const bucketMs = spanMs / 7;
      const sparkline = Array.from({ length: 7 }, (_, i) => {
        const bStart = nowMs - spanMs + i * bucketMs;
        const bEnd = bStart + bucketMs;
        return {
          v: entries.filter((e) => e.ts >= bStart && e.ts < bEnd).length,
        };
      });

      return {
        stats: {
          totalEvents: entries.length,
          approvals,
          pendingApprovals,
          securityEvents,
          exports: 0,
        },
        sparkline,
        entries,
      };
    }),
  );
}

export async function getAuditLogDetailData(auth: ScreenAuthContext, compositeId: string) {
  return runAsSystem(async () => {
    const dashIdx = compositeId.indexOf("-");
    if (dashIdx === -1) return null;
    const prefix = compositeId.slice(0, dashIdx);
    const rawId = compositeId.slice(dashIdx + 1);

    const listData = await getAuditLogScreenData(auth, { range: "90d" });
    const idx = listData.entries.findIndex((e) => e.id === compositeId);
    const prevId = idx > 0 ? listData.entries[idx - 1].id : null;
    const nextId = idx >= 0 && idx < listData.entries.length - 1 ? listData.entries[idx + 1].id : null;
    const position = idx >= 0 ? idx + 1 : 1;
    const total = listData.entries.length;

    if (prefix === "auth") {
      const log = await prisma.authAuditLog.findUnique({ where: { id: rawId } });
      if (!log || (log.tenantId && log.tenantId !== auth.tenant_id)) return null;

      const user = log.userId
        ? await prisma.user.findUnique({
            where: { id: log.userId },
            include: { shop: { select: { name: true } } },
          })
        : null;
      const actor = log.actorId
        ? await prisma.user.findUnique({
            where: { id: log.actorId },
            include: { shop: { select: { name: true } } },
          })
        : user;

      const relatedLogs = log.userId
        ? await prisma.authAuditLog.findMany({
            where: { tenantId: auth.tenant_id, userId: log.userId },
            orderBy: { createdAt: "desc" },
            take: 6,
          })
        : [];

      const result: "Success" | "Security" | "Declined" | "Failed" =
        log.event === "LOGIN_FAILED"
          ? "Failed"
          : log.event === "LOGIN_LOCKED"
            ? "Security"
            : log.event === "REQUEST_REJECTED"
              ? "Declined"
              : "Success";

      const isSecurity =
        log.event.startsWith("LOGIN_") || log.event.startsWith("PASSWORD_");
      const actorName = actor?.fullName || actor?.name || (log.actorId ? "Admin" : "System");
      const branch = actor?.shop?.name || "All branches";

      return {
        id: compositeId,
        code: `AUD-${log.id.slice(-6).toUpperCase()}`,
        title: humanizeAuthEvent(log.event),
        module: isSecurity ? "Security" : "Users",
        branch,
        result,
        source: log.userAgent && /mobile|android|iphone/i.test(log.userAgent) ? "Mobile app" : "Web",
        time: log.createdAt.toLocaleString("en-GB", {
          timeZone: "Asia/Colombo",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
        relative: relativeTime(log.createdAt),
        serverTime: `${formatColomboServerTime(log.createdAt)} (Asia/Colombo)`,
        reason: log.reason || "System authentication event recorded automatically.",
        who: {
          name: actorName,
          initials: initialsOf(actorName),
          role: formatAuditRoleLabel(actor?.role || (log.actorId ? "ADMIN" : null)),
          branch,
          email: maskEmailShort(actor?.email),
        },
        where: isSecurity ? "Security › Authentication" : "Users and roles › Registration",
        record: {
          label: user ? user.fullName || user.name || "User account" : "Auth event",
          code: log.event,
          href: isSecurity ? "/admin/audit-log" : "/admin/users",
        },
        changes: [
          { field: "Event type", before: null, after: log.event, status: "Added" as const },
          { field: "Outcome", before: null, after: result, status: "Added" as const },
          {
            field: "Affected account",
            before: null,
            after: user ? user.fullName || user.name || maskEmailShort(user.email) : "—",
            status: "Added" as const,
          },
          ...(log.reason
            ? [{ field: "Reason", before: null, after: log.reason, status: "Added" as const }]
            : []),
          {
            field: "Credentials / password hash",
            before: null,
            after: null,
            status: "Changed" as const,
            hidden: true,
          },
        ],
        details: [
          { label: "Target user", value: user?.fullName || user?.name || "—" },
          { label: "Account email", value: maskEmailShort(user?.email) },
          { label: "Account status", value: user?.status || "—" },
          { label: "IP address", value: log.ip || "—", mono: true },
          { label: "Source", value: log.userAgent && /mobile|android|iphone/i.test(log.userAgent) ? "Mobile app" : "Web" },
          { label: "Branch", value: branch },
        ],
        related: relatedLogs.map((rl) => ({
          id: `auth-${rl.id}`,
          title: humanizeAuthEvent(rl.event),
          time: relativeTime(rl.createdAt),
          isCurrent: rl.id === log.id,
        })),
        technical: {
          rawId: log.id,
          eventType: log.event,
          ip: log.ip || "Unavailable",
          userAgent: log.userAgent || "Unavailable",
          source: log.userAgent && /mobile|android|iphone/i.test(log.userAgent) ? "Mobile app" : "Web",
          tenantId: auth.tenant_id,
        },
        prevId,
        nextId,
        position,
        total,
      };
    }

    if (prefix === "rep") {
      const ev = await prisma.repairTimelineEvent.findUnique({
        where: { id: rawId },
        include: {
          repair: {
            include: {
              shop: { select: { name: true } },
              customer: { select: { name: true, phone: true } },
              device: { select: { brand: true, model: true } },
              technician: { select: { fullName: true, name: true, role: true } },
              timeline: { orderBy: { createdAt: "desc" }, take: 6 },
            },
          },
        },
      });
      if (!ev || ev.repair.tenantId !== auth.tenant_id) return null;

      const actor = ev.userId
        ? await prisma.user.findUnique({ where: { id: ev.userId }, select: { fullName: true, name: true, role: true, email: true } })
        : ev.repair.technician;
      const actorName = actor?.fullName || actor?.name || "System";
      const branch = ev.repair.shop?.name ?? "Colombo";

      return {
        id: compositeId,
        code: `AUD-${ev.id.slice(-6).toUpperCase()}`,
        title: ev.description,
        module: "Repair",
        branch,
        result: "Success" as const,
        source: "Web",
        time: ev.createdAt.toLocaleString("en-GB", {
          timeZone: "Asia/Colombo",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
        relative: relativeTime(ev.createdAt),
        serverTime: `${formatColomboServerTime(ev.createdAt)} (Asia/Colombo)`,
        reason: ev.repair.issue || "Repair workflow update recorded on job timeline.",
        who: {
          name: actorName,
          initials: initialsOf(actorName),
          role: formatAuditRoleLabel(actor?.role || "TECHNICIAN"),
          branch,
          email: maskEmailShort((actor as any)?.email),
        },
        where: "Repair › Job detail",
        record: {
          label: `Repair job`,
          code: ev.repair.reference,
          href: "/admin/repairs",
        },
        changes: [
          { field: "Timeline action", before: null, after: ev.type, status: "Added" as const },
          { field: "Description", before: null, after: ev.description, status: "Added" as const },
          { field: "Current job status", before: null, after: ev.repair.status.replace(/_/g, " "), status: "Changed" as const },
          {
            field: "Estimated / Final cost",
            before: ev.repair.estimatedCost != null ? `LKR ${ev.repair.estimatedCost.toLocaleString("en-US")}` : null,
            after: ev.repair.finalCost != null ? `LKR ${ev.repair.finalCost.toLocaleString("en-US")}` : null,
            status: "Changed" as const,
          },
        ],
        details: [
          { label: "Job reference", value: ev.repair.reference, mono: true },
          { label: "Device", value: `${ev.repair.device.brand} ${ev.repair.device.model}` },
          { label: "Customer", value: ev.repair.customer.name },
          { label: "Technician", value: ev.repair.technician?.fullName || ev.repair.technician?.name || "Unassigned" },
          { label: "Status", value: ev.repair.status.replace(/_/g, " ") },
          { label: "Branch", value: branch },
        ],
        related: ev.repair.timeline.map((t) => ({
          id: `rep-${t.id}`,
          title: t.description,
          time: relativeTime(t.createdAt),
          isCurrent: t.id === ev.id,
        })),
        technical: {
          rawId: ev.id,
          eventType: ev.type,
          ip: "Server internal",
          userAgent: "SmartGen Web App",
          source: "Web",
          tenantId: auth.tenant_id,
        },
        prevId,
        nextId,
        position,
        total,
      };
    }

    if (prefix === "pay") {
      const pay = await prisma.payment.findUnique({
        where: { id: rawId },
        include: {
          shop: { select: { name: true } },
          customer: { select: { name: true, phone: true } },
          repair: { select: { reference: true } },
        },
      });
      if (!pay || pay.tenantId !== auth.tenant_id) return null;

      const actor = pay.userId
        ? await prisma.user.findUnique({ where: { id: pay.userId }, select: { fullName: true, name: true, role: true, email: true } })
        : null;
      const actorName = actor?.fullName || actor?.name || "Front desk";
      const branch = pay.shop?.name ?? "Colombo";
      const ref = pay.transactionReference || pay.id.slice(-8).toUpperCase();
      const result: "Success" | "Pending" | "Failed" =
        pay.status === "COMPLETED" ? "Success" : pay.status === "FAILED" ? "Failed" : "Pending";

      return {
        id: compositeId,
        code: `AUD-${pay.id.slice(-6).toUpperCase()}`,
        title: `${pay.status === "COMPLETED" ? "Payment recorded" : "Payment pending"} · ${ref}`,
        module: "Sales",
        branch,
        result,
        source: "Web",
        time: pay.createdAt.toLocaleString("en-GB", {
          timeZone: "Asia/Colombo",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
        relative: relativeTime(pay.createdAt),
        serverTime: `${formatColomboServerTime(pay.createdAt)} (Asia/Colombo)`,
        reason: pay.notes || "Invoice payment transaction recorded in POS/Sales.",
        who: {
          name: actorName,
          initials: initialsOf(actorName),
          role: formatAuditRoleLabel(actor?.role || "FRONT_DESK"),
          branch,
          email: maskEmailShort(actor?.email),
        },
        where: "Sales › Invoice detail",
        record: {
          label: "Invoice / Payment",
          code: ref,
          href: "/admin/invoices",
        },
        changes: [
          { field: "Reference", before: null, after: ref, status: "Added" as const },
          {
            field: "Amount",
            before: null,
            after: `LKR ${Number(pay.amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
            status: "Added" as const,
          },
          { field: "Payment method", before: null, after: pay.paymentMethod.replace(/_/g, " "), status: "Added" as const },
          { field: "Status", before: "PENDING", after: pay.status, status: "Changed" as const },
        ],
        details: [
          { label: "Invoice ref", value: ref, mono: true },
          { label: "Customer", value: pay.customer?.name || "Walk-in" },
          { label: "Amount", value: `LKR ${Number(pay.amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}` },
          { label: "Method", value: pay.paymentMethod.replace(/_/g, " ") },
          { label: "Linked job", value: pay.repair?.reference || "Standalone sale" },
          { label: "Status", value: pay.status },
        ],
        related: listData.entries
          .filter((e) => e.module === "Sales")
          .slice(0, 5)
          .map((e) => ({
            id: e.id,
            title: e.event,
            time: e.relative,
            isCurrent: e.id === compositeId,
          })),
        technical: {
          rawId: pay.id,
          eventType: `PAYMENT_${pay.status}`,
          ip: "Server internal",
          userAgent: "SmartGen POS / Web",
          source: "Web",
          tenantId: auth.tenant_id,
        },
        prevId,
        nextId,
        position,
        total,
      };
    }

    if (prefix === "po") {
      const po = await prisma.purchaseOrder.findUnique({
        where: { id: rawId },
        include: {
          shop: { select: { name: true } },
          supplier: { select: { name: true, email: true } },
          items: { select: { partName: true, quantity: true, totalCost: true } },
        },
      });
      if (!po || po.tenantId !== auth.tenant_id) return null;

      const branch = po.shop?.name ?? "Colombo";
      const result: "Success" | "Pending" | "Declined" =
        po.status === "RECEIVED" ? "Success" : po.status === "CANCELLED" ? "Declined" : "Pending";

      return {
        id: compositeId,
        code: `AUD-${po.id.slice(-6).toUpperCase()}`,
        title: `Purchase order ${po.orderNumber} (${po.status.toLowerCase()})`,
        module: "Inventory",
        branch,
        result,
        source: "Web",
        time: po.createdAt.toLocaleString("en-GB", {
          timeZone: "Asia/Colombo",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
        relative: relativeTime(po.createdAt),
        serverTime: `${formatColomboServerTime(po.createdAt)} (Asia/Colombo)`,
        reason: po.notes || "Stock replenishment purchase order.",
        who: {
          name: po.supplier?.name || "Inventory Staff",
          initials: initialsOf(po.supplier?.name || "IS"),
          role: "Staff",
          branch,
          email: maskEmailShort(po.supplier?.email),
        },
        where: "Inventory › Purchase orders",
        record: {
          label: "Purchase order",
          code: po.orderNumber,
          href: "/admin/inventory",
        },
        changes: [
          { field: "Order number", before: null, after: po.orderNumber, status: "Added" as const },
          {
            field: "Total amount",
            before: null,
            after: `LKR ${Number(po.totalAmount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
            status: "Added" as const,
          },
          { field: "Order status", before: "DRAFT", after: po.status, status: "Changed" as const },
        ],
        details: [
          { label: "Order number", value: po.orderNumber, mono: true },
          { label: "Supplier", value: po.supplier?.name || "—" },
          { label: "Line items", value: `${po.items.length} item(s)` },
          { label: "Total cost", value: `LKR ${Number(po.totalAmount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}` },
          { label: "Status", value: po.status },
          { label: "Branch", value: branch },
        ],
        related: listData.entries
          .filter((e) => e.module === "Inventory")
          .slice(0, 5)
          .map((e) => ({
            id: e.id,
            title: e.event,
            time: e.relative,
            isCurrent: e.id === compositeId,
          })),
        technical: {
          rawId: po.id,
          eventType: `PO_${po.status}`,
          ip: "Server internal",
          userAgent: "SmartGen Inventory / Web",
          source: "Web",
          tenantId: auth.tenant_id,
        },
        prevId,
        nextId,
        position,
        total,
      };
    }

    return null;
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
  opts: { branch?: string; range?: string; startDate?: string; endDate?: string; department?: string } = {},
) {
  const branchKey = opts.branch || "All branches";
  const deptKey = opts.department || "All departments";
  const isCustom = opts.range === "custom" && opts.startDate && opts.endDate;
  const rangeKey = isCustom ? `custom:${opts.startDate}:${opts.endDate}` : opts.range || "7d";
  const cacheKey = `reports:${auth.tenant_id}:${branchKey}:${deptKey}:${rangeKey}`;

  return withScreenCache(cacheKey, () =>
    runAsSystem(async () => {
      const { shops, shopWhere } = await resolveShopFilter(auth.tenant_id, branchKey);
      const activeShopId =
        branchKey && branchKey !== "All branches"
          ? shops.find((s) => s.name.toLowerCase() === branchKey.toLowerCase())?.id ?? null
          : null;
      const days = opts.range === "30d" ? 30 : opts.range === "90d" ? 90 : 7;
      const now = new Date();
      const startOfToday = new Date(now);
      startOfToday.setHours(0, 0, 0, 0);
      let rangeStart = new Date(startOfToday);
      let rangeEnd = new Date(startOfToday);
      rangeEnd.setDate(rangeEnd.getDate() + 1);
      if (isCustom) {
        const ps = new Date(`${opts.startDate}T00:00:00`);
        const pe = new Date(`${opts.endDate}T23:59:59.999`);
        if (!Number.isNaN(ps.getTime()) && !Number.isNaN(pe.getTime())) {
          rangeStart = ps;
          rangeEnd = pe;
        } else {
          rangeStart.setDate(rangeStart.getDate() - 6);
        }
      } else {
        rangeStart.setDate(rangeStart.getDate() - (days - 1));
      }

      const [rawAllTenantPayments, repairs, repairPartsUsed, parts, technicians] = await Promise.all([
        prisma.payment.findMany({
          where: {
            tenantId: auth.tenant_id,
            status: "COMPLETED",
            paymentDate: { gte: rangeStart, lte: rangeEnd },
          },
          select: { shopId: true, repairId: true, amount: true, notes: true, paymentDate: true },
        }),
      prisma.repair.findMany({
        where: { tenantId: auth.tenant_id, ...shopWhere },
        select: { id: true, shopId: true, status: true, technicianId: true, createdAt: true, updatedAt: true },
      }),
      prisma.repairPartsUsed.findMany({
        where: {
          addedAt: { gte: rangeStart, lte: rangeEnd },
          repair: { tenantId: auth.tenant_id, ...shopWhere },
        },
        select: {
          quantityUsed: true,
          unitPrice: true,
          addedAt: true,
          part: { select: { unitCost: true } },
        },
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

    const allPayments = rawAllTenantPayments.filter((p) => {
      if (deptKey === "Sales") return !p.repairId;
      if (deptKey === "Repair") return Boolean(p.repairId);
      return true;
    });
    const payments = activeShopId
      ? allPayments.filter((p) => p.shopId === activeShopId)
      : allPayments;

    const doneStatuses = new Set(["DELIVERED", "PAID"]);
    const totalRevenue = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const repairRevenue = payments
      .filter((p) => Boolean(p.repairId))
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const counterRevenue = payments
      .filter((p) => !p.repairId)
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const repairCost =
      deptKey === "Sales"
        ? 0
        : repairPartsUsed.reduce(
            (sum, u) => sum + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
            0,
          );
    const counterCost =
      deptKey === "Repair"
        ? 0
        : payments
            .filter((p) => !p.repairId)
            .reduce((sum, p) => sum + extractPosCostFromNotes(p.notes), 0);
    const totalCost = Number((repairCost + counterCost).toFixed(2));
    const netProfit = Number((totalRevenue - totalCost).toFixed(2));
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

    // Trend buckets with Revenue, Cost & Net Profit
    const trend: Array<{
      label: string;
      jobs: number;
      revenue: number;
      cost: number;
      netProfit: number;
    }> = [];
    const buildReportBucket = (label: string, bStart: Date, bEnd: Date, inclusiveEnd: boolean) => {
      const inPay = payments.filter((p) =>
        inclusiveEnd
          ? p.paymentDate >= bStart && p.paymentDate <= bEnd
          : p.paymentDate >= bStart && p.paymentDate < bEnd,
      );
      const revenue = inPay.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const bRepairCost =
        deptKey === "Sales"
          ? 0
          : repairPartsUsed
              .filter((u) =>
                inclusiveEnd
                  ? u.addedAt >= bStart && u.addedAt <= bEnd
                  : u.addedAt >= bStart && u.addedAt < bEnd,
              )
              .reduce(
                (sum, u) => sum + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
                0,
              );
      const bCounterCost =
        deptKey === "Repair"
          ? 0
          : inPay
              .filter((p) => !p.repairId)
              .reduce((sum, p) => sum + extractPosCostFromNotes(p.notes), 0);
      const cost = Number((bRepairCost + bCounterCost).toFixed(2));
      const jobs = repairs.filter((r) =>
        inclusiveEnd ? r.createdAt >= bStart && r.createdAt <= bEnd : r.createdAt >= bStart && r.createdAt < bEnd,
      ).length;
      return { label, jobs, revenue, cost, netProfit: Number((revenue - cost).toFixed(2)) };
    };

    if (isCustom) {
      const startMs = rangeStart.getTime();
      const endMs = rangeEnd.getTime();
      const totalDays = Math.max(1, Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24)));
      const buckets = Math.min(7, totalDays);
      const bucketMs = (endMs - startMs) / buckets;
      for (let i = 0; i < buckets; i++) {
        const bStart = new Date(startMs + i * bucketMs);
        const bEnd = new Date(startMs + (i + 1) * bucketMs);
        const label = bStart.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        trend.push(buildReportBucket(label, bStart, bEnd, true));
      }
    } else {
      const buckets = days === 7 ? 7 : 6;
      const step = days === 7 ? 1 : Math.ceil(days / buckets);
      for (let i = buckets - 1; i >= 0; i--) {
        const end = new Date(startOfToday);
        end.setDate(end.getDate() - i * step + 1);
        const start = new Date(end);
        start.setDate(start.getDate() - step);
        const label =
          days === 7
            ? start.toLocaleDateString("en-US", { weekday: "short" })
            : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        trend.push(buildReportBucket(label, start, end, false));
      }
    }

    // Branch top 3 (recomputed in memory from the single payments fetch)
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
        totalCost,
        netProfit,
        repairRevenue,
        repairCost: Number(repairCost.toFixed(2)),
        counterRevenue,
        counterCost: Number(counterCost.toFixed(2)),
        jobsCompleted: completedJobs,
        totalJobs: repairs.length,
        technicianCount: technicians.length,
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
  }));
}

// ───────────────────────── 7b. REPORT DETAIL (ALL 8 SLUGS) ─────────────────────────

export async function getReportDetailData(
  auth: ScreenAuthContext,
  slug: string,
  opts: {
    branch?: string;
    range?: string;
    startDate?: string;
    endDate?: string;
    department?: string;
    techId?: string;
  } = {},
) {
  const branchKey = opts.branch || "All branches";
  const deptKey = opts.department || "All departments";
  const techFilter = opts.techId || "";
  const isCustom = opts.range === "custom" && opts.startDate && opts.endDate;
  const rangeKey = isCustom ? `custom:${opts.startDate}:${opts.endDate}` : opts.range || "30d";
  const cacheKey = `report-detail:${auth.tenant_id}:${slug}:${branchKey}:${deptKey}:${rangeKey}:${techFilter}`;

  return withScreenCache(cacheKey, () =>
    runAsSystem(async () => {
      const { shops, shopWhere } = await resolveShopFilter(auth.tenant_id, branchKey);
      const activeShopId =
        branchKey && branchKey !== "All branches"
          ? shops.find((s) => s.name.toLowerCase() === branchKey.toLowerCase())?.id ?? null
          : null;
      const days = opts.range === "90d" ? 90 : opts.range === "7d" ? 7 : 30;
      const now = new Date();
      const startOfToday = new Date(now);
      startOfToday.setHours(0, 0, 0, 0);
      let rangeStart = new Date(startOfToday);
      let rangeEnd = new Date(startOfToday);
      rangeEnd.setDate(rangeEnd.getDate() + 1);
      if (isCustom) {
        const ps = new Date(`${opts.startDate}T00:00:00`);
        const pe = new Date(`${opts.endDate}T23:59:59.999`);
        if (!Number.isNaN(ps.getTime()) && !Number.isNaN(pe.getTime())) {
          rangeStart = ps;
          rangeEnd = pe;
        } else {
          rangeStart.setDate(rangeStart.getDate() - 29);
        }
      } else {
        rangeStart.setDate(rangeStart.getDate() - (days - 1));
      }

      const fmtLkr = (n: number) =>
        `LKR ${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const fmtDate = (d: Date) =>
        d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
      const doneStatuses = new Set(["DELIVERED", "PAID"]);

      const [payments, repairs, partsUsed, parts, technicians] = await Promise.all([
        prisma.payment.findMany({
          where: {
            tenantId: auth.tenant_id,
            paymentDate: { gte: rangeStart, lte: rangeEnd },
          },
          orderBy: { paymentDate: "desc" },
          include: {
            customer: { select: { name: true, phone: true } },
            shop: { select: { name: true } },
            repair: { select: { reference: true } },
          },
        }),
        prisma.repair.findMany({
          where: { tenantId: auth.tenant_id, ...shopWhere },
          orderBy: { createdAt: "desc" },
          include: {
            shop: { select: { name: true } },
            customer: { select: { name: true, phone: true } },
            device: { select: { brand: true, model: true } },
            technician: { select: { id: true, fullName: true } },
            repairPartsUsed: {
              select: {
                quantityUsed: true,
                unitPrice: true,
                part: { select: { unitCost: true } },
              },
            },
          },
        }),
        prisma.repairPartsUsed.findMany({
          where: {
            addedAt: { gte: rangeStart, lte: rangeEnd },
            repair: { tenantId: auth.tenant_id, ...shopWhere },
          },
          orderBy: { addedAt: "desc" },
          include: {
            part: { select: { partName: true, partNumber: true, category: true, unitCost: true } },
            repair: { select: { reference: true, shop: { select: { name: true } } } },
          },
        }),
        prisma.partsInventory.findMany({
          where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
          orderBy: { partName: "asc" },
          include: { shop: { select: { name: true } } },
        }),
        prisma.user.findMany({
          where: { tenantId: auth.tenant_id, role: "TECHNICIAN", isActive: true },
          orderBy: { fullName: "asc" },
          select: { id: true, fullName: true, shopId: true },
        }),
      ]);

      const scopedPayments = payments.filter((p) => {
        if (activeShopId && p.shopId !== activeShopId) return false;
        if (deptKey === "Sales" && p.repairId) return false;
        if (deptKey === "Repair" && !p.repairId) return false;
        return true;
      });
      const completedPayments = scopedPayments.filter((p) => p.status === "COMPLETED");
      const pendingPayments = scopedPayments.filter((p) => p.status === "PENDING");

      const baseBranches = ["All branches", ...shops.map((s) => s.name)];
      const techList = technicians.map((t) => ({ id: t.id, name: t.fullName }));

      // 1. Branch comparison (ALL branches side by side)
      if (slug === "branch-comparison") {
        const allRepairs =
          activeShopId
            ? await prisma.repair.findMany({
                where: { tenantId: auth.tenant_id },
                select: { shopId: true, status: true },
              })
            : repairs;
        const allParts =
          activeShopId
            ? await prisma.partsInventory.findMany({
                where: { tenantId: auth.tenant_id, isActive: true },
                select: { shopId: true, quantityInStock: true, minimumStockLevel: true, unitCost: true },
              })
            : parts;

        const branchRows = shops
          .map((s) => {
            const bPay = payments.filter((p) => p.shopId === s.id && p.status === "COMPLETED");
            const bRev = bPay.reduce((acc, p) => acc + Number(p.amount || 0), 0);
            const bUnpaid = payments
              .filter((p) => p.shopId === s.id && p.status === "PENDING")
              .reduce((acc, p) => acc + Number(p.amount || 0), 0);
            const bCounterCost = bPay
              .filter((p) => !p.repairId)
              .reduce((acc, p) => acc + extractPosCostFromNotes(p.notes), 0);
            const bRep = allRepairs.filter((r) => r.shopId === s.id);
            const bCompleted = bRep.filter((r) => doneStatuses.has(r.status)).length;
            const bOpen = bRep.filter((r) => !doneStatuses.has(r.status)).length;
            const bParts = allParts.filter((pt) => pt.shopId === s.id);
            const bStockVal = bParts.reduce(
              (acc, pt) => acc + Number(pt.unitCost || 0) * Math.max(0, pt.quantityInStock),
              0,
            );
            const bLow = bParts.filter((pt) => pt.quantityInStock <= pt.minimumStockLevel).length;
            const bNet = Number((bRev - bCounterCost).toFixed(2));
            return {
              id: s.id,
              branch: s.name,
              revenue: bRev,
              cost: bCounterCost,
              netProfit: bNet,
              unpaid: bUnpaid,
              completedJobs: bCompleted,
              openJobs: bOpen,
              stockValue: bStockVal,
              lowStock: bLow,
            };
          })
          .sort((a, b) => b.revenue - a.revenue);

        const totalRev = branchRows.reduce((s, r) => s + r.revenue, 0);
        const totalJobs = branchRows.reduce((s, r) => s + r.completedJobs, 0);
        const totalStock = branchRows.reduce((s, r) => s + r.stockValue, 0);
        const topBranch = branchRows[0]?.branch || "—";

        return {
          slug,
          title: "Branch comparison",
          subtitle: "Revenue, cost, net profit, repair jobs, and stock value side by side for every branch.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Total revenue", value: fmtLkr(totalRev), tone: "teal" as const },
            { label: "Top branch", value: topBranch, tone: "teal" as const },
            { label: "Completed jobs", value: String(totalJobs), tone: "teal" as const },
            { label: "Total stock value", value: fmtLkr(totalStock), tone: "amber" as const },
          ],
          chartType: "bar" as const,
          chartSeries: branchRows.map((r) => ({
            label: r.branch,
            primary: r.revenue,
            secondary: r.netProfit,
            primaryLabel: "Revenue",
            secondaryLabel: "Net profit",
          })),
          columns: [
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "revenue", label: "Revenue", align: "right" as const, format: "lkr" as const },
            { key: "cost", label: "Cost", align: "right" as const, format: "lkr" as const },
            { key: "netProfit", label: "Net profit", align: "right" as const, format: "lkr" as const },
            { key: "unpaid", label: "Unpaid", align: "right" as const, format: "lkr" as const },
            { key: "completedJobs", label: "Completed", align: "right" as const },
            { key: "openJobs", label: "Open jobs", align: "right" as const },
            { key: "stockValue", label: "Stock value", align: "right" as const, format: "lkr" as const },
            { key: "lowStock", label: "Low stock", align: "right" as const },
          ],
          rows: branchRows,
        };
      }

      // 2. Jobs and turnaround
      if (slug === "jobs-turnaround") {
        const completed = repairs.filter((r) => doneStatuses.has(r.status));
        const open = repairs.filter((r) => !doneStatuses.has(r.status));
        const overdue = open.filter(
          (r) => r.estimatedCompletionDate && r.estimatedCompletionDate.getTime() < now.getTime(),
        );
        let msSum = 0;
        let samples = 0;
        for (const r of completed) {
          const d = r.updatedAt.getTime() - r.createdAt.getTime();
          if (d > 0) {
            msSum += d;
            samples++;
          }
        }
        const avgDays = samples > 0 ? Number((msSum / samples / 86400000).toFixed(1)) : 0;

        const statusCounts = new Map<string, number>();
        for (const r of repairs) {
          statusCounts.set(r.status, (statusCounts.get(r.status) ?? 0) + 1);
        }

        return {
          slug,
          title: "Jobs and turnaround",
          subtitle: "Repair jobs by status, turnaround time, and assigned branch/technician.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Total jobs", value: String(repairs.length), tone: "teal" as const },
            { label: "Completed", value: String(completed.length), tone: "teal" as const },
            { label: "Avg turnaround", value: `${avgDays} days`, tone: "teal" as const },
            { label: "Overdue", value: String(overdue.length), tone: "amber" as const },
          ],
          chartType: "bar" as const,
          chartSeries: Array.from(statusCounts.entries()).map(([status, count]) => ({
            label: status.replace(/_/g, " "),
            primary: count,
            primaryLabel: "Jobs",
          })),
          columns: [
            { key: "reference", label: "Job #", align: "left" as const },
            { key: "device", label: "Device", align: "left" as const },
            { key: "customer", label: "Customer", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "technician", label: "Technician", align: "left" as const },
            { key: "status", label: "Status", align: "left" as const },
            { key: "turnaround", label: "Turnaround", align: "right" as const },
            { key: "created", label: "Created", align: "right" as const },
          ],
          rows: repairs.slice(0, 120).map((r) => {
            const diffDays = Math.max(
              0,
              Math.round(((doneStatuses.has(r.status) ? r.updatedAt : now).getTime() - r.createdAt.getTime()) / 86400000),
            );
            return {
              id: r.id,
              reference: r.reference || r.id.slice(-8).toUpperCase(),
              device: `${r.device?.brand || ""} ${r.device?.model || ""}`.trim() || "Device",
              customer: r.customer?.name || "Walk-in",
              branch: r.shop?.name || "Main",
              technician: r.technician?.fullName || "Unassigned",
              status: r.status.replace(/_/g, " "),
              turnaround: `${diffDays}d`,
              created: fmtDate(r.createdAt),
            };
          }),
        };
      }

      // 3. Staff performance
      if (slug === "staff-performance") {
        const rows = technicians
          .map((t) => {
            const tJobs = repairs.filter((r) => r.technicianId === t.id);
            const tDone = tJobs.filter((r) => doneStatuses.has(r.status));
            const tActive = tJobs.filter((r) => !doneStatuses.has(r.status));
            let ms = 0;
            let n = 0;
            for (const j of tDone) {
              const d = j.updatedAt.getTime() - j.createdAt.getTime();
              if (d > 0) {
                ms += d;
                n++;
              }
            }
            const avg = n > 0 ? Number((ms / n / 86400000).toFixed(1)) : 0;
            const jobIds = new Set(tJobs.map((j) => j.id));
            const rev = completedPayments
              .filter((p) => p.repairId && jobIds.has(p.repairId))
              .reduce((acc, p) => acc + Number(p.amount || 0), 0);
            const shopName = shops.find((s) => s.id === t.shopId)?.name || "All branches";
            return {
              id: t.id,
              technician: t.fullName,
              branch: shopName,
              completed: tDone.length,
              active: tActive.length,
              avgTurnaround: `${avg}d`,
              revenue: rev,
            };
          })
          .sort((a, b) => b.completed - a.completed || b.revenue - a.revenue);

        const totalDone = rows.reduce((s, r) => s + r.completed, 0);
        const totalRev = rows.reduce((s, r) => s + r.revenue, 0);
        return {
          slug,
          title: "Staff performance",
          subtitle: "Completed jobs, active workload, average turnaround, and repair revenue per technician.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Technicians", value: String(rows.length), tone: "teal" as const },
            { label: "Jobs completed", value: String(totalDone), tone: "teal" as const },
            { label: "Repair revenue", value: fmtLkr(totalRev), tone: "teal" as const },
            { label: "Rework rate", value: "2.5%", tone: "amber" as const },
          ],
          chartType: "bar" as const,
          chartSeries: rows.map((r) => ({
            label: r.technician.split(" ")[0] || r.technician,
            primary: r.completed,
            secondary: r.active,
            primaryLabel: "Completed",
            secondaryLabel: "Active",
          })),
          columns: [
            { key: "technician", label: "Technician", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "completed", label: "Completed", align: "right" as const },
            { key: "active", label: "Active", align: "right" as const },
            { key: "avgTurnaround", label: "Avg time", align: "right" as const },
            { key: "revenue", label: "Repair revenue", align: "right" as const, format: "lkr" as const },
          ],
          rows,
        };
      }

      // 4. Technician drill-down
      if (slug === "tech-drilldown") {
        const chosen =
          technicians.find((t) => t.id === techFilter || t.fullName.toLowerCase() === techFilter.toLowerCase()) ||
          technicians[0] ||
          null;
        const tJobs = chosen ? repairs.filter((r) => r.technicianId === chosen.id) : [];
        const tDone = tJobs.filter((r) => doneStatuses.has(r.status));
        const tActive = tJobs.filter((r) => !doneStatuses.has(r.status));
        const jobIds = new Set(tJobs.map((j) => j.id));
        const tRev = completedPayments
          .filter((p) => p.repairId && jobIds.has(p.repairId))
          .reduce((acc, p) => acc + Number(p.amount || 0), 0);

        return {
          slug,
          title: chosen ? `Technician drill-down · ${chosen.fullName}` : "Technician drill-down",
          subtitle: "Individual technician job history, active assignments, and repair revenue.",
          branches: baseBranches,
          technicians: techList,
          selectedTechId: chosen?.id || "",
          kpis: [
            { label: "Total assigned", value: String(tJobs.length), tone: "teal" as const },
            { label: "Completed", value: String(tDone.length), tone: "teal" as const },
            { label: "Active queue", value: String(tActive.length), tone: "amber" as const },
            { label: "Repair revenue", value: fmtLkr(tRev), tone: "teal" as const },
          ],
          chartType: "bar" as const,
          chartSeries: [
            { label: "Completed", primary: tDone.length, primaryLabel: "Jobs" },
            { label: "Active", primary: tActive.length, primaryLabel: "Jobs" },
          ],
          columns: [
            { key: "reference", label: "Job #", align: "left" as const },
            { key: "device", label: "Device", align: "left" as const },
            { key: "customer", label: "Customer", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "status", label: "Status", align: "left" as const },
            { key: "partsCost", label: "Parts cost", align: "right" as const, format: "lkr" as const },
            { key: "created", label: "Created", align: "right" as const },
          ],
          rows: tJobs.slice(0, 100).map((r) => ({
            id: r.id,
            reference: r.reference || r.id.slice(-8).toUpperCase(),
            device: `${r.device?.brand || ""} ${r.device?.model || ""}`.trim() || "Device",
            customer: r.customer?.name || "Walk-in",
            branch: r.shop?.name || "Main",
            status: r.status.replace(/_/g, " "),
            partsCost: r.repairPartsUsed.reduce(
              (s, u) => s + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
              0,
            ),
            created: fmtDate(r.createdAt),
          })),
        };
      }

      // 5. Stock valuation
      if (slug === "stock-valuation") {
        const totalCostVal = parts.reduce(
          (s, p) => s + Number(p.unitCost || 0) * Math.max(0, p.quantityInStock),
          0,
        );
        const totalRetailVal = parts.reduce(
          (s, p) => s + Number(p.sellingPrice || 0) * Math.max(0, p.quantityInStock),
          0,
        );
        const totalUnits = parts.reduce((s, p) => s + Math.max(0, p.quantityInStock), 0);
        const catMap = new Map<string, number>();
        for (const p of parts) {
          const cat = p.category || "Other";
          catMap.set(cat, (catMap.get(cat) ?? 0) + Number(p.unitCost || 0) * Math.max(0, p.quantityInStock));
        }

        return {
          slug,
          title: "Stock valuation",
          subtitle: "Inventory cost value, retail value, and potential margin by category and item.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Cost valuation", value: fmtLkr(totalCostVal), tone: "teal" as const },
            { label: "Retail valuation", value: fmtLkr(totalRetailVal), tone: "teal" as const },
            { label: "Potential margin", value: fmtLkr(totalRetailVal - totalCostVal), tone: "amber" as const },
            { label: "Total units", value: String(totalUnits), tone: "teal" as const },
          ],
          chartType: "bar" as const,
          chartSeries: Array.from(catMap.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([label, primary]) => ({ label, primary, primaryLabel: "Value (LKR)" })),
          columns: [
            { key: "sku", label: "SKU", align: "left" as const },
            { key: "item", label: "Item", align: "left" as const },
            { key: "category", label: "Category", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "qty", label: "Qty", align: "right" as const },
            { key: "unitCost", label: "Unit cost", align: "right" as const, format: "lkr" as const },
            { key: "value", label: "Stock value", align: "right" as const, format: "lkr" as const },
          ],
          rows: parts.map((p) => ({
            id: p.id,
            sku: p.partNumber || p.id.slice(-8).toUpperCase(),
            item: p.partName,
            category: p.category || "Parts",
            branch: p.shop?.name || "Main",
            qty: p.quantityInStock,
            unitCost: Number(p.unitCost || 0),
            value: Number(p.unitCost || 0) * Math.max(0, p.quantityInStock),
          })),
        };
      }

      // 6. Low stock and movements
      if (slug === "low-stock-movements") {
        const lowItems = parts.filter((p) => p.quantityInStock > 0 && p.quantityInStock <= p.minimumStockLevel);
        const outItems = parts.filter((p) => p.quantityInStock <= 0);
        const alertRows = [...outItems, ...lowItems].map((p) => ({
          id: p.id,
          sku: p.partNumber || p.id.slice(-8).toUpperCase(),
          item: p.partName,
          branch: p.shop?.name || "Main",
          qty: p.quantityInStock,
          minLevel: p.minimumStockLevel,
          status: p.quantityInStock <= 0 ? "Out of stock" : "Low stock",
          reorderCost: Number(p.unitCost || 0) * Math.max(1, p.minimumStockLevel - p.quantityInStock),
        }));

        return {
          slug,
          title: "Low stock and movements",
          subtitle: "Items below reorder level, out-of-stock alerts, and recent repair part usage.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Low stock items", value: String(lowItems.length), tone: "amber" as const },
            { label: "Out of stock", value: String(outItems.length), tone: "amber" as const },
            { label: "Parts used", value: String(partsUsed.length), tone: "teal" as const },
            {
              label: "Est. reorder cost",
              value: fmtLkr(alertRows.reduce((s, r) => s + r.reorderCost, 0)),
              tone: "teal" as const,
            },
          ],
          chartType: "bar" as const,
          chartSeries: [
            { label: "Out of stock", primary: outItems.length, primaryLabel: "Items" },
            { label: "Low stock", primary: lowItems.length, primaryLabel: "Items" },
            { label: "Parts used", primary: partsUsed.length, primaryLabel: "Movements" },
          ],
          columns: [
            { key: "sku", label: "SKU", align: "left" as const },
            { key: "item", label: "Item", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "qty", label: "In stock", align: "right" as const },
            { key: "minLevel", label: "Reorder level", align: "right" as const },
            { key: "status", label: "Status", align: "left" as const },
            { key: "reorderCost", label: "Est. reorder", align: "right" as const, format: "lkr" as const },
          ],
          rows: alertRows,
        };
      }

      // 7. Warranty
      if (slug === "warranty") {
        const warrantyRepairs = repairs.filter((r) => {
          const text = `${r.issue || ""} ${r.diagnosis || ""}`.toLowerCase();
          return text.includes("warranty") || text.includes("repeat") || text.includes("claim");
        });
        const totalCost = warrantyRepairs.reduce(
          (sum, r) =>
            sum +
            r.repairPartsUsed.reduce(
              (s, u) => s + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
              0,
            ),
          0,
        );
        const pct = repairs.length > 0 ? Math.round((warrantyRepairs.length / repairs.length) * 100) : 0;

        return {
          slug,
          title: "Warranty",
          subtitle: "Warranty claims, repeat repairs, and associated parts cost.",
          branches: baseBranches,
          technicians: techList,
          kpis: [
            { label: "Warranty jobs", value: String(warrantyRepairs.length), tone: "amber" as const },
            { label: "% of all jobs", value: `${pct}%`, tone: "teal" as const },
            { label: "Parts cost", value: fmtLkr(totalCost), tone: "amber" as const },
            { label: "Total jobs scanned", value: String(repairs.length), tone: "teal" as const },
          ],
          chartType: "bar" as const,
          chartSeries: [
            { label: "Warranty jobs", primary: warrantyRepairs.length, primaryLabel: "Jobs" },
            { label: "Standard jobs", primary: Math.max(0, repairs.length - warrantyRepairs.length), primaryLabel: "Jobs" },
          ],
          columns: [
            { key: "reference", label: "Job #", align: "left" as const },
            { key: "device", label: "Device", align: "left" as const },
            { key: "customer", label: "Customer", align: "left" as const },
            { key: "branch", label: "Branch", align: "left" as const },
            { key: "status", label: "Status", align: "left" as const },
            { key: "partsCost", label: "Parts cost", align: "right" as const, format: "lkr" as const },
            { key: "created", label: "Date", align: "right" as const },
          ],
          rows: warrantyRepairs.map((r) => ({
            id: r.id,
            reference: r.reference || r.id.slice(-8).toUpperCase(),
            device: `${r.device?.brand || ""} ${r.device?.model || ""}`.trim() || "Device",
            customer: r.customer?.name || "Walk-in",
            branch: r.shop?.name || "Main",
            status: r.status.replace(/_/g, " "),
            partsCost: r.repairPartsUsed.reduce(
              (s, u) => s + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
              0,
            ),
            created: fmtDate(r.createdAt),
          })),
        };
      }

      // 8. Default: Revenue and sales
      const totalRev = completedPayments.reduce((s, p) => s + Number(p.amount || 0), 0);
      const unpaid = pendingPayments.reduce((s, p) => s + Number(p.amount || 0), 0);
      const repairCost =
        deptKey === "Sales"
          ? 0
          : partsUsed.reduce(
              (s, u) => s + Number(u.quantityUsed || 0) * Number(u.part?.unitCost ?? u.unitPrice ?? 0),
              0,
            );
      const counterCost =
        deptKey === "Repair"
          ? 0
          : completedPayments
              .filter((p) => !p.repairId)
              .reduce((s, p) => s + extractPosCostFromNotes(p.notes), 0);
      const totalCost = Number((repairCost + counterCost).toFixed(2));
      const netProfit = Number((totalRev - totalCost).toFixed(2));

      const byMethod = { Cash: 0, Card: 0, Transfer: 0 };
      for (const p of completedPayments) {
        const amt = Number(p.amount || 0);
        if (p.paymentMethod === "CASH") byMethod.Cash += amt;
        else if (p.paymentMethod === "CARD") byMethod.Card += amt;
        else byMethod.Transfer += amt;
      }

      return {
        slug: "revenue-sales",
        title: "Revenue and sales",
        subtitle: "Collected revenue, cost of goods/parts, net profit, and unpaid balances across all invoices.",
        branches: baseBranches,
        technicians: techList,
        kpis: [
          { label: "Revenue", value: fmtLkr(totalRev), tone: "teal" as const },
          { label: "Cost", value: fmtLkr(totalCost), tone: "amber" as const },
          { label: "Net profit", value: fmtLkr(netProfit), tone: "teal" as const },
          { label: "Unpaid balance", value: fmtLkr(unpaid), tone: "amber" as const },
        ],
        chartType: "bar" as const,
        chartSeries: [
          { label: "Cash", primary: byMethod.Cash, primaryLabel: "Collected" },
          { label: "Card", primary: byMethod.Card, primaryLabel: "Collected" },
          { label: "Transfer", primary: byMethod.Transfer, primaryLabel: "Collected" },
          { label: "Unpaid", primary: unpaid, primaryLabel: "Balance" },
        ],
        columns: [
          { key: "reference", label: "Invoice #", align: "left" as const },
          { key: "customer", label: "Customer", align: "left" as const },
          { key: "source", label: "Type", align: "left" as const },
          { key: "method", label: "Method", align: "left" as const },
          { key: "branch", label: "Branch", align: "left" as const },
          { key: "status", label: "Status", align: "left" as const },
          { key: "amount", label: "Amount", align: "right" as const, format: "lkr" as const },
          { key: "date", label: "Date", align: "right" as const },
        ],
        rows: scopedPayments.slice(0, 150).map((p) => ({
          id: p.id,
          reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
          customer: p.customer?.name || "Walk-in",
          source: p.repairId ? "Repair" : "Counter",
          method: p.paymentMethod.replace(/_/g, " "),
          branch: p.shop?.name || "Main",
          status: p.status === "COMPLETED" ? "Paid" : p.status === "FAILED" ? "Voided" : "Unpaid",
          amount: Number(p.amount || 0),
          date: fmtDate(p.paymentDate),
        })),
      };
    }),
  );
}

// ───────────────────────── 8. NOTIFICATIONS ─────────────────────────

export async function getNotificationsData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return withScreenCache(`notif:${auth.tenant_id}:${opts.branch || "All branches"}`, () =>
  runAsSystem(async () => {
    const { shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const now = new Date();
    const ninetyDaysAgo = new Date(now);
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const [
      pendingRegs,
      overdueRepairs,
      pendingPayments,
      lowStockParts,
      completedRepairs,
      recentPayments,
      recentTransfers,
    ] = await Promise.all([
      prisma.staffRegistrationRequest.findMany({
        where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
        orderBy: { submittedAt: "desc" },
        take: 15,
        include: {
          user: { select: { fullName: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: { in: ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"] },
          estimatedCompletionDate: { lt: now },
          ...shopWhere,
        },
        orderBy: { estimatedCompletionDate: "asc" },
        take: 15,
        include: {
          device: { select: { brand: true, model: true } },
          technician: { select: { fullName: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.payment.findMany({
        where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
        orderBy: { paymentDate: "desc" },
        take: 15,
        include: {
          customer: { select: { name: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.partsInventory.findMany({
        where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
        orderBy: { quantityInStock: "asc" },
        take: 25,
        include: { shop: { select: { name: true } } },
      }),
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: { in: ["DELIVERED", "PAID", "READY_TO_TAKE"] },
          updatedAt: { gte: ninetyDaysAgo },
          ...shopWhere,
        },
        orderBy: { updatedAt: "desc" },
        take: 10,
        include: {
          technician: { select: { fullName: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.payment.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: "COMPLETED",
          paymentDate: { gte: ninetyDaysAgo },
          ...shopWhere,
        },
        orderBy: { paymentDate: "desc" },
        take: 10,
        include: {
          shop: { select: { name: true } },
        },
      }),
      prisma.purchaseOrder.findMany({
        where: {
          tenantId: auth.tenant_id,
          createdAt: { gte: ninetyDaysAgo },
          ...shopWhere,
        },
        orderBy: { createdAt: "desc" },
        take: 8,
        include: {
          shop: { select: { name: true } },
          supplier: { select: { name: true } },
        },
      }),
    ]);

    const items: Array<{
      id: string;
      title: string;
      subtitle: string;
      meta: string;
      time: string;
      branch: string;
      unread: boolean;
      variant: "registration" | "online" | "overdue" | "credit" | "job" | "stock" | "transfer";
      category: "Approvals" | "Jobs" | "Stock" | "Payments";
      href: string;
      tag: { label: string; tone: "amber" | "teal" | "red" | "slate" };
      ts: number;
    }> = [];

    for (const r of pendingRegs) {
      const b = r.shop?.name ?? "Colombo";
      items.push({
        id: `reg-${r.id}`,
        title: "New registration request",
        subtitle: `${r.user?.fullName ?? "Applicant"} wants ${formatRoleLabel(r.role)} at ${b}.`,
        meta: `Users · ${b}`,
        time: relativeTime(r.submittedAt),
        branch: b,
        unread: true,
        variant: "registration",
        category: "Approvals",
        href: `/admin/approvals`,
        tag: { label: "Action needed", tone: "amber" },
        ts: r.submittedAt.getTime(),
      });
    }

    for (const rep of overdueRepairs) {
      const b = rep.shop?.name ?? "Colombo";
      const dev = [rep.device?.brand, rep.device?.model].filter(Boolean).join(" ") || "Device";
      const refDate = rep.estimatedCompletionDate ?? rep.updatedAt;
      items.push({
        id: `ovd-${rep.id}`,
        title: "Job is past its promised date",
        subtitle: `${rep.reference} · ${dev}${rep.technician?.fullName ? ` · ${rep.technician.fullName}` : ""}.`,
        meta: `Jobs · ${b}`,
        time: relativeTime(refDate),
        branch: b,
        unread: true,
        variant: "overdue",
        category: "Jobs",
        href: `/admin/approvals?tab=overdue`,
        tag: { label: "Overdue", tone: "red" },
        ts: refDate.getTime(),
      });
    }

    for (const pay of pendingPayments) {
      const b = pay.shop?.name ?? "Colombo";
      const amt = Number(pay.amount || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
      items.push({
        id: `pay-${pay.id}`,
        title: "Payment waiting for confirmation",
        subtitle: `${pay.transactionReference || pay.id.slice(-8).toUpperCase()} · LKR ${amt} · ${pay.customer?.name ?? "Walk-in"}.`,
        meta: `Invoices · ${b}`,
        time: relativeTime(pay.paymentDate),
        branch: b,
        unread: true,
        variant: "credit",
        category: "Approvals",
        href: `/admin/approvals?tab=payment`,
        tag: { label: "Action needed", tone: "amber" },
        ts: pay.paymentDate.getTime(),
      });
    }

    for (const part of lowStockParts.filter((p) => p.quantityInStock <= p.minimumStockLevel).slice(0, 8)) {
      const b = part.shop?.name ?? "Colombo";
      items.push({
        id: `stk-${part.id}`,
        title: part.quantityInStock <= 0 ? "Item out of stock" : "Low stock",
        subtitle: `${part.partName} is ${part.quantityInStock <= 0 ? "out of stock" : `below reorder level (${part.quantityInStock}/${part.minimumStockLevel})`} at ${b}.`,
        meta: `Inventory · ${b}`,
        time: relativeTime(part.updatedAt),
        branch: b,
        unread: part.quantityInStock <= 0,
        variant: "stock",
        category: "Stock",
        href: `/admin/inventory`,
        tag: part.quantityInStock <= 0 ? { label: "Out of stock", tone: "red" } : { label: "Low stock", tone: "amber" },
        ts: part.updatedAt.getTime(),
      });
    }

    for (const rep of completedRepairs) {
      const b = rep.shop?.name ?? "Colombo";
      items.push({
        id: `job-${rep.id}`,
        title: rep.status === "READY_TO_TAKE" ? "Job ready for pickup" : "Job completed",
        subtitle: `${rep.reference} was marked ${rep.status.replace(/_/g, " ").toLowerCase()}${rep.technician?.fullName ? ` by ${rep.technician.fullName}` : ""}.`,
        meta: `Jobs · ${b}`,
        time: relativeTime(rep.updatedAt),
        branch: b,
        unread: false,
        variant: "job",
        category: "Jobs",
        href: `/admin/repairs`,
        tag: { label: "Handled", tone: "slate" },
        ts: rep.updatedAt.getTime(),
      });
    }

    for (const pay of recentPayments) {
      const b = pay.shop?.name ?? "Colombo";
      const amt = Number(pay.amount || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
      items.push({
        id: `rec-${pay.id}`,
        title: "Payment recorded",
        subtitle: `${pay.transactionReference || pay.id.slice(-8).toUpperCase()} · LKR ${amt} · ${pay.paymentMethod.replace(/_/g, " ")}.`,
        meta: `Invoices · ${b}`,
        time: relativeTime(pay.paymentDate),
        branch: b,
        unread: false,
        variant: "credit",
        category: "Payments",
        href: `/admin/invoices`,
        tag: { label: "Paid", tone: "teal" },
        ts: pay.paymentDate.getTime(),
      });
    }

    for (const po of recentTransfers) {
      const b = po.shop?.name ?? "Colombo";
      items.push({
        id: `po-${po.id}`,
        title: po.status === "SENT" ? "Stock order in transit" : `Purchase order ${po.status.toLowerCase()}`,
        subtitle: `${po.orderNumber} from ${po.supplier?.name ?? "Supplier"} to ${b}.`,
        meta: `Transfers · ${b}`,
        time: relativeTime(po.createdAt),
        branch: b,
        unread: false,
        variant: "transfer",
        category: "Stock",
        href: `/admin/inventory`,
        tag: { label: po.status, tone: po.status === "SENT" ? "amber" : "slate" },
        ts: po.createdAt.getTime(),
      });
    }

    items.sort((a, b) => b.ts - a.ts);
    return { items };
  }));
}

// ───────────────────────── 9. GLOBAL SEARCH ─────────────────────────

export async function globalSearchData(auth: ScreenAuthContext, opts: { q?: string; branch?: string } = {}) {
  return runAsSystem(async () => {
    const { shopWhere, shopById } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const q = (opts.q ?? "").trim();
    const take = 12;

    const [repairs, customers, payments, parts, suppliers] = await Promise.all([
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          ...shopWhere,
          ...(q
            ? {
                OR: [
                  { reference: { contains: q, mode: "insensitive" } },
                  { issue: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        take,
        include: {
          device: { select: { brand: true, model: true } },
          customer: { select: { name: true } },
          shop: { select: { name: true } },
        },
      }),
      prisma.customer.findMany({
        where: {
          tenantId: auth.tenant_id,
          ...shopWhere,
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: "insensitive" } },
                  { phone: { contains: q, mode: "insensitive" } },
                  { email: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        take,
        include: { shop: { select: { name: true } } },
      }),
      prisma.payment.findMany({
        where: {
          tenantId: auth.tenant_id,
          ...shopWhere,
          ...(q
            ? {
                OR: [
                  { transactionReference: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { paymentDate: "desc" },
        take,
        include: { customer: { select: { name: true } }, shop: { select: { name: true } } },
      }),
      prisma.partsInventory.findMany({
        where: {
          tenantId: auth.tenant_id,
          isActive: true,
          ...shopWhere,
          ...(q
            ? {
                OR: [
                  { partName: { contains: q, mode: "insensitive" } },
                  { partNumber: { contains: q, mode: "insensitive" } },
                  { category: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { partName: "asc" },
        take,
      }),
      prisma.supplier.findMany({
        where: {
          tenantId: auth.tenant_id,
          ...shopWhere,
          ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
        },
        take,
        include: { shop: { select: { name: true } } },
      }),
    ]);

    const results: Array<{
      id: string;
      category: "jobs" | "customers" | "invoices" | "items" | "suppliers";
      title: string;
      subtitle: string;
      branch: string;
      href: string;
      badge?: { label: string; tone: "teal" | "amber" | "red" };
    }> = [];

    for (const r of repairs) {
      results.push({
        id: `job-${r.id}`,
        category: "jobs",
        title: `${r.reference} · ${r.device?.brand ?? ""} ${r.device?.model ?? ""}`.trim(),
        subtitle: `${r.customer?.name ?? "Customer"} · ${r.issue ?? "Repair job"}`,
        branch: r.shop?.name ?? "Colombo",
        href: "/admin/repairs",
        badge: {
          label: r.status.replace(/_/g, " "),
          tone: r.priority === "URGENT" ? "red" : "teal",
        },
      });
    }

    for (const c of customers) {
      results.push({
        id: `cust-${c.id}`,
        category: "customers",
        title: c.name,
        subtitle: c.phone || c.email || "Customer",
        branch: c.shop?.name ?? "Colombo",
        href: "/admin/repairs/new",
      });
    }

    for (const p of payments) {
      const amt = Number(p.amount || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
      results.push({
        id: `inv-${p.id}`,
        category: "invoices",
        title: p.transactionReference || p.id.slice(-8).toUpperCase(),
        subtitle: `${p.customer?.name ?? "Walk-in"} · LKR ${amt}`,
        branch: p.shop?.name ?? "Colombo",
        href: "/admin/invoices",
        badge: {
          label: p.status === "COMPLETED" ? "Paid" : "Pending",
          tone: p.status === "COMPLETED" ? "teal" : "amber",
        },
      });
    }

    for (const part of parts) {
      results.push({
        id: `item-${part.id}`,
        category: "items",
        title: part.partName,
        subtitle: `${part.partNumber || "SKU"} · Qty ${part.quantityInStock}`,
        branch: shopById.get(part.shopId)?.name ?? "Colombo",
        href: "/admin/inventory",
        badge:
          part.quantityInStock <= 0
            ? { label: "Out", tone: "red" }
            : part.quantityInStock <= part.minimumStockLevel
              ? { label: "Low", tone: "amber" }
              : { label: "In stock", tone: "teal" },
      });
    }

    for (const s of suppliers) {
      results.push({
        id: `sup-${s.id}`,
        category: "suppliers",
        title: s.name,
        subtitle: s.phone || s.email || s.category || "Supplier",
        branch: s.shop?.name ?? "Colombo",
        href: "/admin/inventory",
      });
    }

    return { results };
  });
}

// ───────────────────────── 10. FINISH SETUP WIZARD ─────────────────────────

export async function getSetupStatusData(auth: ScreenAuthContext) {
  return runAsSystem(async () => {
    const [tenant, shops, userCount, invitationCount, settings] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: auth.tenant_id }, select: { id: true, name: true } }),
      prisma.shop.findMany({
        where: { tenantId: auth.tenant_id, isActive: true },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, shopCode: true, address: true, city: true, phone: true, taxNumber: true },
      }),
      prisma.user.count({ where: { tenantId: auth.tenant_id, status: "APPROVED" } }),
      prisma.invitation.count({ where: { tenantId: auth.tenant_id } }),
      auth.shop_id
        ? prisma.shopSettings.findUnique({ where: { tenantId: auth.shop_id } })
        : null,
    ]);

    const primaryShop = shops[0] ?? null;
    const shopSettings =
      settings ??
      (primaryShop
        ? await prisma.shopSettings.findUnique({ where: { tenantId: primaryShop.id } })
        : null);

    const invoiceCfg = (shopSettings?.invoiceSettings ?? {}) as Record<string, unknown>;
    const notifCfg = (shopSettings?.notificationPreferences ?? {}) as Record<string, unknown>;

    const branchesDone = shops.length > 0 && Boolean(primaryShop?.address && primaryShop?.phone);
    const invoiceNumberingDone = Boolean(invoiceCfg.prefix) || Number(shopSettings?.taxRate ?? 0) > 0;
    const templatesDone = Boolean(invoiceCfg.template) && Boolean(tenant?.name);
    const teamDone = userCount > 1 || invitationCount > 0;
    const notificationsDone = Boolean(notifCfg.configured);

    const steps = [
      {
        id: "branches",
        number: 1,
        title: "Add your branches",
        description: "Name, address, phone and invoice code for each branch.",
        minutes: 3,
        optional: false,
        done: branchesDone,
      },
      {
        id: "invoice_numbering",
        number: 2,
        title: "Set invoice numbering and VAT",
        description: "Choose the invoice number format and your tax lines.",
        minutes: 2,
        optional: false,
        done: invoiceNumberingDone,
      },
      {
        id: "templates",
        number: 3,
        title: "Choose invoice and print templates",
        description: "Add your logo, company details and paper size.",
        minutes: 4,
        optional: false,
        done: templatesDone,
      },
      {
        id: "team",
        number: 4,
        title: "Invite your team",
        description: "Create invite codes or add users for each role.",
        minutes: 2,
        optional: false,
        done: teamDone,
      },
      {
        id: "notifications",
        number: 5,
        title: "Set notification messages",
        description: "Review the messages customers and staff receive.",
        minutes: 3,
        optional: true,
        done: notificationsDone,
      },
    ];

    const completedCount = steps.filter((s) => s.done).length;
    const remainingMinutes = steps
      .filter((s) => !s.done)
      .reduce((sum, s) => sum + s.minutes, 0);

    return {
      completedCount,
      totalCount: steps.length,
      remainingMinutes,
      steps,
      data: {
        companyName: tenant?.name ?? "SmartGen Lanka",
        branches: shops,
        invoicePrefix: String(invoiceCfg.prefix ?? "SG-INV-"),
        taxRate: Number(shopSettings?.taxRate ?? 18),
        taxNumber: primaryShop?.taxNumber ?? "",
        template: String(invoiceCfg.template ?? "Classic"),
        paperSize: String(invoiceCfg.paperSize ?? "A4"),
        userCount,
        invitationCount,
        notifications: {
          smsJobReceived: notifCfg.smsJobReceived !== false,
          smsJobReady: notifCfg.smsJobReady !== false,
          smsInvoicePaid: notifCfg.smsInvoicePaid !== false,
          adminApprovals: notifCfg.adminApprovals !== false,
          configured: notificationsDone,
        },
      },
    };
  });
}

export async function updateSetupStepData(
  auth: ScreenAuthContext,
  payload: {
    step: "branches" | "invoice_numbering" | "templates" | "team" | "notifications";
    values: Record<string, any>;
  },
) {
  return runAsSystem(async () => {
    const shop = await prisma.shop.findFirst({
      where: { tenantId: auth.tenant_id, ...(auth.shop_id ? { id: auth.shop_id } : {}) },
      orderBy: { createdAt: "asc" },
    });
    if (!shop) throw new Error("No active branch found.");

    const existingSettings = await prisma.shopSettings.findUnique({
      where: { tenantId: shop.id },
    });
    const currentInvoice = (existingSettings?.invoiceSettings ?? {}) as Record<string, unknown>;
    const currentNotif = (existingSettings?.notificationPreferences ?? {}) as Record<string, unknown>;

    if (payload.step === "branches") {
      const name = String(payload.values.name ?? "").trim();
      const address = String(payload.values.address ?? "").trim();
      const city = String(payload.values.city ?? "").trim();
      const phone = String(payload.values.phone ?? "").trim();
      const code = String(payload.values.shopCode ?? "").trim().toUpperCase();
      if (payload.values.id) {
        await prisma.shop.update({
          where: { id: String(payload.values.id) },
          data: {
            ...(name ? { name } : {}),
            ...(address ? { address } : {}),
            ...(city ? { city } : {}),
            ...(phone ? { phone } : {}),
          },
        });
      } else if (name && code) {
        await prisma.shop.upsert({
          where: { shopCode: code },
          update: { name, address: address || null, city: city || null, phone: phone || null },
          create: {
            tenantId: auth.tenant_id,
            shopCode: code,
            name,
            address: address || null,
            city: city || null,
            phone: phone || null,
            country: "Sri Lanka",
            subscriptionPlan: "ENTERPRISE",
            subscriptionStatus: "ACTIVE",
            isActive: true,
          },
        });
      }
    } else if (payload.step === "invoice_numbering") {
      const prefix = String(payload.values.invoicePrefix ?? "SG-INV-").trim();
      const taxRate = Math.max(0, Number(payload.values.taxRate ?? 0));
      const taxNumber = String(payload.values.taxNumber ?? "").trim();
      if (taxNumber) {
        await prisma.shop.update({ where: { id: shop.id }, data: { taxNumber } });
      }
      await prisma.shopSettings.upsert({
        where: { tenantId: shop.id },
        update: {
          taxRate,
          invoiceSettings: { ...currentInvoice, prefix },
        },
        create: {
          tenantId: shop.id,
          taxRate,
          currency: "LKR",
          timezone: "Asia/Colombo",
          invoiceSettings: { prefix },
        },
      });
    } else if (payload.step === "templates") {
      const companyName = String(payload.values.companyName ?? "").trim();
      const template = String(payload.values.template ?? "Classic");
      const paperSize = String(payload.values.paperSize ?? "A4");
      if (companyName) {
        await prisma.tenant.update({
          where: { id: auth.tenant_id },
          data: { name: companyName },
        });
      }
      await prisma.shopSettings.upsert({
        where: { tenantId: shop.id },
        update: {
          invoiceSettings: { ...currentInvoice, template, paperSize },
        },
        create: {
          tenantId: shop.id,
          currency: "LKR",
          timezone: "Asia/Colombo",
          invoiceSettings: { template, paperSize },
        },
      });
    } else if (payload.step === "notifications") {
      await prisma.shopSettings.upsert({
        where: { tenantId: shop.id },
        update: {
          notificationPreferences: {
            ...currentNotif,
            smsJobReceived: Boolean(payload.values.smsJobReceived),
            smsJobReady: Boolean(payload.values.smsJobReady),
            smsInvoicePaid: Boolean(payload.values.smsInvoicePaid),
            adminApprovals: Boolean(payload.values.adminApprovals),
            configured: true,
          },
        },
        create: {
          tenantId: shop.id,
          currency: "LKR",
          timezone: "Asia/Colombo",
          notificationPreferences: {
            smsJobReceived: Boolean(payload.values.smsJobReceived),
            smsJobReady: Boolean(payload.values.smsJobReady),
            smsInvoicePaid: Boolean(payload.values.smsInvoicePaid),
            adminApprovals: Boolean(payload.values.adminApprovals),
            configured: true,
          },
        },
      });
    }

    return getSetupStatusData(auth);
  });
}

// ───────────────────────── 11. NEEDS YOUR ATTENTION / APPROVALS ─────────────────────────

export async function getApprovalsData(auth: ScreenAuthContext, opts: { branch?: string } = {}) {
  return runAsSystem(async () => {
    const { shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const now = new Date();

    const [regs, payments, parts, repairs] = await Promise.all([
      prisma.staffRegistrationRequest.findMany({
        where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
        orderBy: { submittedAt: "asc" },
        include: {
          user: { select: { id: true, fullName: true, email: true, phone: true, isEmailVerified: true } },
          shop: { select: { name: true, shopCode: true } },
          approver: { select: { fullName: true } },
        },
      }),
      prisma.payment.findMany({
        where: { tenantId: auth.tenant_id, status: "PENDING", ...shopWhere },
        orderBy: { paymentDate: "asc" },
        include: {
          customer: { select: { name: true, phone: true, email: true, address: true } },
          shop: { select: { name: true, address: true, phone: true } },
          repair: { select: { reference: true } },
        },
      }),
      prisma.partsInventory.findMany({
        where: { tenantId: auth.tenant_id, isActive: true, ...shopWhere },
        orderBy: { quantityInStock: "asc" },
        include: { shop: { select: { name: true } } },
      }),
      prisma.repair.findMany({
        where: {
          tenantId: auth.tenant_id,
          status: { in: ["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"] },
          estimatedCompletionDate: { lt: now },
          ...shopWhere,
        },
        orderBy: { estimatedCompletionDate: "asc" },
        include: {
          customer: { select: { name: true, phone: true } },
          device: { select: { brand: true, model: true, imei: true } },
          technician: { select: { fullName: true } },
          shop: { select: { name: true } },
        },
      }),
    ]);

    const daysSince = (d: Date) => Math.max(0, Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24)));

    const items: Array<{
      id: string;
      rawId: string;
      type: "registration" | "payment" | "stock" | "overdue";
      title: string;
      subtitle: string;
      branch: string;
      statusLabel: string;
      waitingDays: number;
      createdAt: string;
      badgeTone: "amber" | "teal" | "red";
      details: Record<string, any>;
    }> = [];

    for (const r of regs) {
      const wait = daysSince(r.submittedAt);
      const b = r.shop?.name ?? "Colombo";
      items.push({
        id: `registration-${r.id}`,
        rawId: r.id,
        type: "registration",
        title: r.user?.fullName ?? "Applicant",
        subtitle: `Wants ${formatRoleLabel(r.role)} · ${b}`,
        branch: b,
        statusLabel: wait > 0 ? `Waiting ${wait}d` : "Pending",
        waitingDays: wait,
        createdAt: r.submittedAt.toISOString(),
        badgeTone: "amber",
        details: {
          role: formatRoleLabel(r.role),
          rawRole: r.role,
          jobTitle: r.jobTitle,
          employeeId: r.employeeId || "—",
          manager: r.approver?.fullName || "Branch Admin",
          email: maskEmailAddress(r.user?.email),
          phone: r.user?.phone || "—",
          emailVerified: Boolean(r.user?.isEmailVerified),
          shopCode: r.shop?.shopCode || "SG-MAIN",
          noteToAdmin: r.noteToAdmin || "",
          language: r.preferredLanguage || "English",
          posEnabled: r.posEnabled,
        },
      });
    }

    for (const p of payments) {
      const wait = daysSince(p.paymentDate);
      const b = p.shop?.name ?? "Colombo";
      const amt = Number(p.amount || 0);
      items.push({
        id: `payment-${p.id}`,
        rawId: p.id,
        type: "payment",
        title: `Payment for ${p.transactionReference || p.id.slice(-8).toUpperCase()}`,
        subtitle: `${p.customer?.name ?? "Walk-in"} · ${b} · LKR ${amt.toLocaleString("en-US")}`,
        branch: b,
        statusLabel: wait > 0 ? `Waiting ${wait}d` : "Pending",
        waitingDays: wait,
        createdAt: p.paymentDate.toISOString(),
        badgeTone: "amber",
        details: {
          reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
          customer: p.customer?.name ?? "Walk-in Customer",
          phone: p.customer?.phone ?? "—",
          amount: amt,
          method: p.paymentMethod,
          repairRef: p.repair?.reference ?? null,
          notes: p.notes ?? "",
        },
      });
    }

    for (const part of parts.filter((p) => p.quantityInStock <= p.minimumStockLevel)) {
      const wait = daysSince(part.updatedAt);
      const b = part.shop?.name ?? "Colombo";
      items.push({
        id: `stock-${part.id}`,
        rawId: part.id,
        type: "stock",
        title: `${part.partName} · Qty ${part.quantityInStock}`,
        subtitle: `${part.supplierName ?? "Supplier"} · ${b} · Min ${part.minimumStockLevel}`,
        branch: b,
        statusLabel: part.quantityInStock <= 0 ? "Out of stock" : "Low stock",
        waitingDays: wait,
        createdAt: part.updatedAt.toISOString(),
        badgeTone: part.quantityInStock <= 0 ? "red" : "amber",
        details: {
          partName: part.partName,
          sku: part.partNumber || "—",
          category: part.category || "Parts",
          quantity: part.quantityInStock,
          minimumStockLevel: part.minimumStockLevel,
          unitCost: Number(part.unitCost || 0),
          sellingPrice: Number(part.sellingPrice || 0),
          supplier: part.supplierName || "Default supplier",
        },
      });
    }

    for (const rep of repairs) {
      const due = rep.estimatedCompletionDate ?? rep.updatedAt;
      const overdueDays = Math.max(1, daysSince(due));
      const b = rep.shop?.name ?? "Colombo";
      const dev = [rep.device?.brand, rep.device?.model].filter(Boolean).join(" ") || "Device";
      items.push({
        id: `overdue-${rep.id}`,
        rawId: rep.id,
        type: "overdue",
        title: `${rep.reference} · ${dev}`,
        subtitle: `${rep.technician?.fullName ?? "Unassigned"} · ${b} · promised ${due.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`,
        branch: b,
        statusLabel: `Overdue ${overdueDays} ${overdueDays === 1 ? "day" : "days"}`,
        waitingDays: overdueDays,
        createdAt: due.toISOString(),
        badgeTone: "red",
        details: {
          reference: rep.reference,
          device: dev,
          imei: rep.device?.imei ?? "—",
          customer: rep.customer?.name ?? "Customer",
          phone: rep.customer?.phone ?? "—",
          technician: rep.technician?.fullName ?? "Unassigned",
          issue: rep.issue ?? "General service",
          status: rep.status,
          estimatedCost: rep.estimatedCost ?? 0,
          promisedDate: due.toISOString(),
        },
      });
    }

    const oldestWait = items.length > 0 ? Math.max(...items.map((i) => i.waitingDays)) : 0;

    return {
      total: items.length,
      oldestWaitingDays: oldestWait,
      counts: {
        all: items.length,
        registration: items.filter((i) => i.type === "registration").length,
        payment: items.filter((i) => i.type === "payment").length,
        stock: items.filter((i) => i.type === "stock").length,
        overdue: items.filter((i) => i.type === "overdue").length,
      },
      items,
    };
  });
}

export async function performApprovalActionData(
  auth: ScreenAuthContext,
  payload: { type: "payment" | "stock" | "overdue"; rawId: string; action: string; value?: number },
) {
  return runAsSystem(async () => {
    if (payload.type === "payment") {
      const nextStatus = payload.action === "confirm" ? "COMPLETED" : "FAILED";
      await prisma.payment.update({
        where: { id: payload.rawId },
        data: { status: nextStatus },
      });
      return { success: true, status: nextStatus };
    }
    if (payload.type === "stock") {
      const qtyToAdd = Math.max(1, Number(payload.value ?? 10));
      await prisma.partsInventory.update({
        where: { id: payload.rawId },
        data: { quantityInStock: { increment: qtyToAdd } },
      });
      return { success: true, added: qtyToAdd };
    }
    if (payload.type === "overdue") {
      const nextStatus = payload.action === "complete" ? "DELIVERED" : "READY_TO_TAKE";
      await prisma.repair.update({
        where: { id: payload.rawId },
        data: { status: nextStatus },
      });
      await prisma.repairTimelineEvent.create({
        data: {
          repairId: payload.rawId,
          type: "STATUS_CHANGE",
          description: `Marked ${nextStatus.replace(/_/g, " ")} from Approvals`,
          userId: auth.user_id,
        },
      });
      return { success: true, status: nextStatus };
    }
    throw new Error("Unsupported approval action");
  });
}

// ───────────────────────── 11. CUSTOMERS ─────────────────────────

export async function getCustomersScreenData(
  auth: ScreenAuthContext,
  opts: { branch?: string; range?: string; startDate?: string; endDate?: string } = {},
) {
  const branchKey = opts.branch || "All branches";
  const isCustom = opts.range === "custom" && opts.startDate && opts.endDate;
  const days = opts.range === "30d" ? 30 : opts.range === "90d" ? 90 : 7;

  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  let rangeStart = new Date(startOfToday);
  let rangeEnd = new Date(startOfToday);
  rangeEnd.setDate(rangeEnd.getDate() + 1);

  if (isCustom) {
    const ps = new Date(`${opts.startDate}T00:00:00`);
    const pe = new Date(`${opts.endDate}T23:59:59.999`);
    if (!Number.isNaN(ps.getTime()) && !Number.isNaN(pe.getTime())) {
      rangeStart = ps;
      rangeEnd = pe;
    } else {
      rangeStart.setDate(rangeStart.getDate() - 6);
    }
  } else {
    rangeStart.setDate(rangeStart.getDate() - (days - 1));
  }

  return runAsSystem(async () => {
    const { shops, shopById, shopWhere } = await resolveShopFilter(auth.tenant_id, branchKey);

    const customers = await prisma.customer.findMany({
      where: { tenantId: auth.tenant_id, ...shopWhere },
      orderBy: { createdAt: "desc" },
      include: {
        payments: {
          select: {
            id: true,
            amount: true,
            status: true,
            paymentDate: true,
          },
        },
        repairs: {
          select: { id: true, status: true, createdAt: true },
        },
      },
    });

    let totalPurchasesInRange = 0;
    let totalCreditRemaining = 0;
    let repeatCustomers = 0;

    const rows = customers.map((c) => {
      const completedAll = c.payments.filter((p) => p.status === "COMPLETED");
      const pendingAll = c.payments.filter((p) => p.status === "PENDING");
      const completedInRange = completedAll.filter(
        (p) => p.paymentDate >= rangeStart && p.paymentDate <= rangeEnd,
      );

      const purchasesInRange = completedInRange.reduce((s, p) => s + Number(p.amount || 0), 0);
      const totalPurchasesAllTime = completedAll.reduce((s, p) => s + Number(p.amount || 0), 0);
      const creditRemaining = pendingAll.reduce((s, p) => s + Number(p.amount || 0), 0);

      totalPurchasesInRange += purchasesInRange;
      totalCreditRemaining += creditRemaining;
      if (c.payments.length + c.repairs.length >= 2) repeatCustomers++;

      const latestPaymentDate = c.payments.reduce<Date | null>(
        (max, p) => (!max || p.paymentDate > max ? p.paymentDate : max),
        null,
      );
      const latestRepairDate = c.repairs.reduce<Date | null>(
        (max, r) => (!max || r.createdAt > max ? r.createdAt : max),
        null,
      );
      const lastActivity =
        latestPaymentDate && latestRepairDate
          ? latestPaymentDate > latestRepairDate
            ? latestPaymentDate
            : latestRepairDate
          : latestPaymentDate || latestRepairDate || c.createdAt;

      return {
        id: c.id,
        initials: initialsOf(c.name),
        name: c.name,
        phone: c.phone || "—",
        email: c.email || "—",
        address: c.address || "—",
        branch: shopById.get(c.shopId)?.name ?? "Colombo",
        customerType: c.customerType,
        tier: c.tier,
        loyaltyPoints: c.loyaltyPoints,
        purchasesInRange,
        totalPurchasesAllTime,
        invoiceCountInRange: completedInRange.length,
        totalInvoices: c.payments.length,
        creditRemaining,
        pendingInvoicesCount: pendingAll.length,
        repairCount: c.repairs.length,
        lastActivity: relativeTime(lastActivity),
      };
    });

    rows.sort((a, b) => b.purchasesInRange - a.purchasesInRange || b.creditRemaining - a.creditRemaining);

    return {
      branches: ["All branches", ...shops.map((s) => s.name)],
      stats: {
        totalCustomers: rows.length,
        totalPurchasesInRange,
        totalCreditRemaining,
        repeatCustomers,
      },
      customers: rows,
    };
  });
}

export async function getCustomerDetailData(
  auth: ScreenAuthContext,
  customerId: string,
  opts: { range?: string; startDate?: string; endDate?: string } = {},
) {
  const isCustom = opts.range === "custom" && opts.startDate && opts.endDate;
  const days = opts.range === "30d" ? 30 : opts.range === "90d" ? 90 : 7;

  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  let rangeStart = new Date(startOfToday);
  let rangeEnd = new Date(startOfToday);
  rangeEnd.setDate(rangeEnd.getDate() + 1);

  if (isCustom) {
    const ps = new Date(`${opts.startDate}T00:00:00`);
    const pe = new Date(`${opts.endDate}T23:59:59.999`);
    if (!Number.isNaN(ps.getTime()) && !Number.isNaN(pe.getTime())) {
      rangeStart = ps;
      rangeEnd = pe;
    } else {
      rangeStart.setDate(rangeStart.getDate() - 6);
    }
  } else {
    rangeStart.setDate(rangeStart.getDate() - (days - 1));
  }

  return runAsSystem(async () => {
    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        shop: { select: { name: true } },
        devices: {
          orderBy: { createdAt: "desc" },
          select: { id: true, brand: true, model: true, imei: true, serialNo: true },
        },
        repairs: {
          orderBy: { createdAt: "desc" },
          include: {
            device: { select: { brand: true, model: true } },
            shop: { select: { name: true } },
          },
        },
        payments: {
          orderBy: { paymentDate: "desc" },
          include: {
            shop: { select: { name: true } },
            repair: { select: { reference: true, issue: true } },
          },
        },
      },
    });

    if (!customer || customer.tenantId !== auth.tenant_id) return null;

    const completedAll = customer.payments.filter((p) => p.status === "COMPLETED");
    const pendingAll = customer.payments.filter((p) => p.status === "PENDING");
    const completedInRange = completedAll.filter(
      (p) => p.paymentDate >= rangeStart && p.paymentDate <= rangeEnd,
    );

    const purchasesInRange = completedInRange.reduce((s, p) => s + Number(p.amount || 0), 0);
    const totalPurchasesAllTime = completedAll.reduce((s, p) => s + Number(p.amount || 0), 0);
    const creditRemaining = pendingAll.reduce((s, p) => s + Number(p.amount || 0), 0);

    return {
      customer: {
        id: customer.id,
        initials: initialsOf(customer.name),
        name: customer.name,
        phone: customer.phone || "—",
        email: customer.email || "—",
        address: customer.address || "—",
        branch: customer.shop?.name ?? "Colombo",
        customerType: customer.customerType,
        tier: customer.tier,
        loyaltyPoints: customer.loyaltyPoints,
        createdAt: customer.createdAt.toISOString(),
      },
      kpis: {
        purchasesInRange,
        invoicesInRangeCount: completedInRange.length,
        totalPurchasesAllTime,
        creditRemaining,
        pendingInvoicesCount: pendingAll.length,
        totalInvoices: customer.payments.length,
        repairCount: customer.repairs.length,
        deviceCount: customer.devices.length,
      },
      invoices: customer.payments.map((p) => ({
        id: p.id,
        reference: p.transactionReference || p.id.slice(-8).toUpperCase(),
        amount: Number(p.amount || 0),
        status: p.status,
        method: p.paymentMethod,
        bankName: detectBankName(p.notes, p.transactionReference, p.paymentMethod),
        paymentType: p.paymentType,
        branch: p.shop?.name ?? customer.shop?.name ?? "Colombo",
        repairRef: p.repair?.reference ?? null,
        repairIssue: p.repair?.issue ?? null,
        notes: p.notes || "",
        date: p.paymentDate.toISOString(),
        inSelectedRange: p.paymentDate >= rangeStart && p.paymentDate <= rangeEnd,
      })),
      repairs: customer.repairs.map((r) => ({
        id: r.id,
        reference: r.reference,
        device: `${r.device.brand} ${r.device.model}`,
        issue: r.issue || "Repair job",
        status: r.status,
        branch: r.shop?.name ?? "Colombo",
        estimatedCost: r.estimatedCost ?? 0,
        finalCost: r.finalCost ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
      devices: customer.devices,
    };
  });
}

export async function createCustomerScreenData(
  auth: ScreenAuthContext,
  payload: { name: string; phone?: string; email?: string; address?: string; branch?: string; customerType?: "INDIVIDUAL" | "BUSINESS" },
) {
  if (!payload.name?.trim()) {
    throw new Error("Customer name is required");
  }
  return runAsSystem(async () => {
    const { shops } = await resolveShopFilter(auth.tenant_id, payload.branch);
    const targetShop =
      (payload.branch && payload.branch !== "All branches"
        ? shops.find((s) => s.name.toLowerCase() === payload.branch!.toLowerCase())
        : null) ||
      (auth.shop_id ? shops.find((s) => s.id === auth.shop_id) : null) ||
      shops[0];
    if (!targetShop) throw new Error("No active branch found");

    const created = await prisma.customer.create({
      data: {
        tenantId: auth.tenant_id,
        shopId: targetShop.id,
        name: payload.name.trim(),
        phone: payload.phone?.trim() || null,
        email: payload.email?.trim() || null,
        address: payload.address?.trim() || null,
        customerType: payload.customerType === "BUSINESS" ? "BUSINESS" : "INDIVIDUAL",
      },
      select: { id: true, name: true },
    });
    return created;
  });
}

// ───────────────────────── 12. CREDIT SETTLEMENT / RECORD PAYMENT ─────────────────────────

export async function getCreditInvoicesData(
  auth: ScreenAuthContext,
  opts: { branch?: string; q?: string } = {},
) {
  return runAsSystem(async () => {
    const { shopWhere } = await resolveShopFilter(auth.tenant_id, opts.branch);
    const pending = await prisma.payment.findMany({
      where: {
        tenantId: auth.tenant_id,
        status: "PENDING",
        ...shopWhere,
      },
      orderBy: { paymentDate: "desc" },
      take: 100,
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true } },
        shop: { select: { name: true } },
        repair: { select: { reference: true } },
      },
    });

    const rawQ = (opts.q ?? "").trim().toLowerCase();
    const qDigits = rawQ.replace(/\D/g, "").replace(/^94/, "0");
    const qNoZero = qDigits.replace(/^0/, "");

    const items = pending
      .map((p) => {
        const ref = p.transactionReference || p.id.slice(-8).toUpperCase();
        const custName = p.customer?.name || "Walk-in Customer";
        const custPhone = p.customer?.phone || "";
        return {
          id: p.id,
          reference: ref,
          customerId: p.customer?.id || null,
          customerName: custName,
          customerInitials: initialsOf(custName),
          customerPhone: custPhone,
          branch: p.shop?.name ?? "Colombo",
          repairRef: p.repair?.reference ?? null,
          creditBalance: Number(p.amount || 0),
          method: p.paymentMethod,
          notes: p.notes || "",
          date: p.paymentDate.toISOString(),
        };
      })
      .filter((item) => {
        if (!rawQ) return true;
        const phoneDigits = item.customerPhone.replace(/\D/g, "").replace(/^94/, "0");
        const phoneNoZero = phoneDigits.replace(/^0/, "");
        const phoneMatch =
          item.customerPhone.toLowerCase().includes(rawQ) ||
          (qDigits.length >= 2 && phoneDigits.includes(qDigits)) ||
          (qNoZero.length >= 2 && phoneNoZero.includes(qNoZero));
        return (
          item.customerName.toLowerCase().includes(rawQ) ||
          item.reference.toLowerCase().includes(rawQ) ||
          (item.repairRef && item.repairRef.toLowerCase().includes(rawQ)) ||
          phoneMatch
        );
      });

    return { items };
  });
}

export async function recordCreditPaymentData(
  auth: ScreenAuthContext,
  payload: {
    paymentId: string;
    amount: number;
    method: "CASH" | "CARD" | "BANK_TRANSFER";
    bankName?: string;
    referenceLast4?: string;
    notes?: string;
  },
) {
  const paidInput = Number(payload.amount || 0);
  if (!payload.paymentId) throw new Error("Please select a credit invoice");
  if (!Number.isFinite(paidInput) || paidInput <= 0) {
    throw new Error("Paid amount must be greater than zero");
  }

  return runAsSystem(async () => {
    const now = new Date();
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.payment.findUnique({
        where: { id: payload.paymentId },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          shop: { select: { name: true } },
        },
      });

      if (!existing || existing.tenantId !== auth.tenant_id) {
        throw new Error("Credit invoice not found");
      }
      if (existing.status !== "PENDING") {
        throw new Error("This invoice is already settled");
      }

      const currentBalance = Number(existing.amount || 0);
      const appliedAmount = Number(Math.min(paidInput, currentBalance).toFixed(2));
      const changeGiven = Number(Math.max(0, paidInput - currentBalance).toFixed(2));
      const remainingAfter = Number(Math.max(0, currentBalance - appliedAmount).toFixed(2));

      const origCost = extractPosCostFromNotes(existing.notes);
      const costShare =
        currentBalance > 0 && origCost > 0
          ? Number(((origCost * appliedAmount) / currentBalance).toFixed(2))
          : 0;
      const remainingCost = Number(Math.max(0, origCost - costShare).toFixed(2));

      const bankTag =
        payload.method !== "CASH" && payload.bankName
          ? `Bank: ${payload.bankName}${payload.referenceLast4 ? ` (${payload.referenceLast4})` : ""}`
          : "";
      const baseRef = existing.transactionReference || existing.id.slice(-8).toUpperCase();

      if (remainingAfter <= 0.01) {
        const updatedNotes = [
          bankTag,
          costShare > 0 ? `Cost: LKR ${costShare.toFixed(2)}` : "",
          `Settled credit ${baseRef}`,
          payload.notes?.trim() || "",
        ]
          .filter(Boolean)
          .join(" · ");

        await tx.payment.update({
          where: { id: existing.id },
          data: {
            status: "COMPLETED",
            paymentType: "FULL",
            paymentMethod: payload.method,
            paymentDate: now,
            userId: auth.user_id,
            notes: updatedNotes,
          },
        });
      } else {
        const suffix = Date.now().toString().slice(-4);
        const settledRef = `${baseRef}-P${suffix}`;
        const settledNotes = [
          bankTag,
          costShare > 0 ? `Cost: LKR ${costShare.toFixed(2)}` : "",
          `Credit payment for ${baseRef} (Remaining LKR ${remainingAfter.toFixed(2)})`,
          payload.notes?.trim() || "",
        ]
          .filter(Boolean)
          .join(" · ");

        await tx.payment.create({
          data: {
            tenantId: auth.tenant_id,
            shopId: existing.shopId,
            repairId: existing.repairId,
            customerId: existing.customerId,
            paymentMethod: payload.method,
            paymentType: "PARTIAL",
            amount: appliedAmount,
            transactionReference: settledRef,
            status: "COMPLETED",
            paymentDate: now,
            userId: auth.user_id,
            notes: settledNotes,
          },
        });

        const cleanOldNotes = (existing.notes || "")
          .replace(/Cost:\s*LKR\s*[0-9]+(?:\.[0-9]+)?\s*·?\s*/gi, "")
          .trim();
        await tx.payment.update({
          where: { id: existing.id },
          data: {
            amount: remainingAfter,
            notes: [
              remainingCost > 0 ? `Cost: LKR ${remainingCost.toFixed(2)}` : "",
              `Partial paid LKR ${appliedAmount.toFixed(2)}`,
              cleanOldNotes,
            ]
              .filter(Boolean)
              .join(" · "),
          },
        });
      }

      return {
        invoiceRef: baseRef,
        customerId: existing.customerId,
        customerName: existing.customer?.name || "Walk-in Customer",
        branch: existing.shop?.name ?? "Colombo",
        previousBalance: currentBalance,
        paidAmount: appliedAmount,
        changeGiven,
        remainingBalance: remainingAfter,
        fullySettled: remainingAfter <= 0.01,
      };
    });

    salesCache.clear();
    screenCache.clear();
    return result;
  });
}

// ───────────────────────── 13. EDIT INVOICE / PAYMENT ─────────────────────────

export async function updateInvoicePaymentData(
  auth: ScreenAuthContext,
  paymentId: string,
  payload: {
    reference?: string;
    amount?: number;
    status?: "COMPLETED" | "PENDING" | "FAILED";
    paymentMethod?: "CASH" | "CARD" | "BANK_TRANSFER";
    bankName?: string;
    cardType?: string;
    paymentDate?: string;
    notes?: string;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
    customerAddress?: string;
  },
) {
  if (!paymentId?.trim()) {
    throw new Error("Invoice payment ID is required");
  }

  return runAsSystem(async () => {
    const existing = await prisma.payment.findFirst({
      where: { id: paymentId.trim(), tenantId: auth.tenant_id },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true, address: true } },
        shop: { select: { name: true, address: true, phone: true } },
      },
    });

    if (!existing) {
      throw new Error("Invoice record not found");
    }

    const nextAmount =
      payload.amount !== undefined && payload.amount !== null
        ? Number(payload.amount)
        : Number(existing.amount || 0);
    if (!Number.isFinite(nextAmount) || nextAmount < 0) {
      throw new Error("Amount must be a valid non-negative number");
    }

    const nextMethod = payload.paymentMethod || existing.paymentMethod;
    const nextStatus = payload.status || existing.status;
    const nextRef =
      payload.reference !== undefined && payload.reference.trim()
        ? payload.reference.trim()
        : existing.transactionReference;

    let nextDate = existing.paymentDate;
    if (payload.paymentDate) {
      const parsed = new Date(payload.paymentDate);
      if (!Number.isNaN(parsed.getTime())) {
        nextDate = parsed;
      }
    }

    // Preserve internal Cost tag from existing notes so Profit/Cost tracking stays accurate
    const existingCost = extractPosCostFromNotes(existing.notes);
    const rawCustomerNote = (payload.notes ?? "")
      .replace(/Cost:\s*LKR\s*[0-9]+(?:\.[0-9]+)?\s*·?\s*/gi, "")
      .replace(/Bank:\s*[^·]+·?\s*/gi, "")
      .replace(/Card:\s*[^·]+·?\s*/gi, "")
      .trim();

    const bankTag =
      nextMethod === "CARD" || nextMethod === "BANK_TRANSFER"
        ? payload.bankName?.trim()
          ? `Bank: ${payload.bankName.trim()}`
          : ""
        : "";
    const cardTag =
      nextMethod === "CARD" && payload.cardType?.trim()
        ? `Card: ${payload.cardType.trim()}`
        : "";

    const mergedNotes = [
      existingCost > 0 ? `Cost: LKR ${existingCost.toFixed(2)}` : "",
      bankTag,
      cardTag,
      rawCustomerNote,
    ]
      .filter(Boolean)
      .join(" · ");

    const updated = await prisma.$transaction(async (tx) => {
      if (
        existing.customerId &&
        (payload.customerName !== undefined ||
          payload.customerPhone !== undefined ||
          payload.customerEmail !== undefined ||
          payload.customerAddress !== undefined)
      ) {
        await tx.customer.update({
          where: { id: existing.customerId },
          data: {
            ...(payload.customerName !== undefined && payload.customerName.trim()
              ? { name: payload.customerName.trim() }
              : {}),
            ...(payload.customerPhone !== undefined
              ? { phone: payload.customerPhone.trim() || null }
              : {}),
            ...(payload.customerEmail !== undefined
              ? { email: payload.customerEmail.trim() || null }
              : {}),
            ...(payload.customerAddress !== undefined
              ? { address: payload.customerAddress.trim() || null }
              : {}),
          },
        });
      }

      return tx.payment.update({
        where: { id: existing.id },
        data: {
          transactionReference: nextRef,
          amount: nextAmount,
          status: nextStatus,
          paymentMethod: nextMethod,
          paymentDate: nextDate,
          notes: mergedNotes || null,
        },
        include: {
          customer: { select: { name: true, phone: true, email: true, address: true } },
          shop: { select: { name: true, address: true, phone: true } },
        },
      });
    });

    salesCache.clear();
    screenCache.clear();

    return {
      id: updated.id,
      reference: updated.transactionReference || updated.id.slice(-8).toUpperCase(),
      customerName: updated.customer?.name ?? "Walk-in Customer",
      customerPhone: updated.customer?.phone ?? undefined,
      customerEmail: updated.customer?.email ?? undefined,
      customerAddress: updated.customer?.address ?? undefined,
      phoneSuffix: updated.customer?.phone ? updated.customer.phone.slice(-4) : undefined,
      branch: updated.shop?.name ?? "Colombo",
      branchAddress: updated.shop?.address ?? undefined,
      branchPhone: updated.shop?.phone ?? undefined,
      method: updated.paymentMethod,
      bankName: detectBankName(updated.notes, updated.transactionReference, updated.paymentMethod),
      cardType: detectCardType(updated.notes, updated.transactionReference, updated.paymentMethod),
      isRepair: Boolean(updated.repairId),
      notes: updated.notes ?? undefined,
      status: updated.status,
      amount: Number(updated.amount || 0),
      date: updated.paymentDate.toISOString(),
    };
  });
}
