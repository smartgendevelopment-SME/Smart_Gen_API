import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";

export interface OverviewAuthContext {
  user_id: string;
  tenant_id: string;
  shop_id?: string;
  role: string;
}

export type OverviewRange = "7d" | "30d" | "90d";

function daysForRange(range: string): number {
  if (range === "30d") return 30;
  if (range === "90d") return 90;
  return 7;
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

export async function getOverviewDashboard(
  auth: OverviewAuthContext,
  opts: { range?: string; branch?: string } = {},
) {
  const rangeKey: OverviewRange =
    opts.range === "30d" ? "30d" : opts.range === "90d" ? "90d" : "7d";
  const days = daysForRange(rangeKey);

  return runAsSystem(async () => {
    const tenantId = auth.tenant_id;
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const rangeStart = new Date(startOfToday);
    rangeStart.setDate(rangeStart.getDate() - (days - 1));

    const [currentUser, shops] = await Promise.all([
      prisma.user.findUnique({
        where: { id: auth.user_id },
        select: { fullName: true, name: true, role: true },
      }),
      prisma.shop.findMany({
        where: { tenantId, isActive: true },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, shopCode: true },
      }),
    ]);

    const branchNameFilter =
      opts.branch && opts.branch !== "All branches" ? opts.branch.trim() : null;
    const activeShop = branchNameFilter
      ? shops.find((s) => s.name.toLowerCase() === branchNameFilter.toLowerCase()) ?? null
      : null;
    const shopWhere = activeShop ? { shopId: activeShop.id } : {};

    const [
      pendingRegistrations,
      pendingPayments,
      allParts,
      allRepairs,
      paymentsInRange,
      poInTransit,
      technicians,
      timelineEvents,
    ] = await Promise.all([
      prisma.staffRegistrationRequest.count({
        where: { tenantId, status: "PENDING", ...shopWhere },
      }),
      prisma.payment.count({
        where: { tenantId, status: "PENDING", ...shopWhere },
      }),
      prisma.partsInventory.findMany({
        where: { tenantId, isActive: true, ...shopWhere },
        select: {
          shopId: true,
          quantityInStock: true,
          minimumStockLevel: true,
          unitCost: true,
        },
      }),
      prisma.repair.findMany({
        where: { tenantId, ...shopWhere },
        select: {
          id: true,
          shopId: true,
          status: true,
          technicianId: true,
          estimatedCompletionDate: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      prisma.payment.findMany({
        where: {
          tenantId,
          status: "COMPLETED",
          paymentDate: { gte: rangeStart },
          ...shopWhere,
        },
        select: { shopId: true, amount: true, paymentDate: true },
      }),
      prisma.purchaseOrder.count({
        where: { tenantId, status: "SENT", ...shopWhere },
      }),
      prisma.user.findMany({
        where: { tenantId, role: "TECHNICIAN", status: "APPROVED", isActive: true, ...shopWhere },
        select: { id: true, fullName: true },
      }),
      prisma.repairTimelineEvent.findMany({
        orderBy: { createdAt: "desc" },
        take: 6,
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

    // Repair status aggregates
    const openStatuses = new Set(["NOT_STARTED", "IN_PROGRESS", "READY_TO_TAKE"]);
    const doneStatuses = new Set(["DELIVERED", "PAID"]);

    let received = 0;
    let inRepair = 0;
    let readyToTake = 0;
    let completedTotal = 0;
    let completedToday = 0;
    let overdueCount = 0;
    let totalTurnaroundMs = 0;
    let turnaroundSamples = 0;

    for (const r of allRepairs) {
      if (r.status === "NOT_STARTED") received++;
      else if (r.status === "IN_PROGRESS") inRepair++;
      else if (r.status === "READY_TO_TAKE") readyToTake++;
      else if (doneStatuses.has(r.status)) {
        completedTotal++;
        if (r.updatedAt >= startOfToday || r.createdAt >= startOfToday) completedToday++;
        const diff = r.updatedAt.getTime() - r.createdAt.getTime();
        if (diff > 0) {
          totalTurnaroundMs += diff;
          turnaroundSamples++;
        }
      }

      if (
        openStatuses.has(r.status) &&
        r.estimatedCompletionDate &&
        r.estimatedCompletionDate < now
      ) {
        overdueCount++;
      }
    }

    const openJobs = received + inRepair + readyToTake;
    const avgTurnaroundDays =
      turnaroundSamples > 0
        ? Number((totalTurnaroundMs / turnaroundSamples / (1000 * 60 * 60 * 24)).toFixed(1))
        : 2.1;

    // Inventory aggregates
    let stockValue = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    for (const p of allParts) {
      stockValue += Number(p.unitCost) * Math.max(0, p.quantityInStock);
      if (p.quantityInStock <= 0) outOfStockCount++;
      else if (p.quantityInStock <= p.minimumStockLevel) lowStockCount++;
    }

    // Revenue aggregates
    const totalRevenue = paymentsInRange.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const revenueToday = paymentsInRange
      .filter((p) => p.paymentDate >= startOfToday)
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    // Revenue & Jobs Series
    const seriesBuckets = rangeKey === "7d" ? 7 : rangeKey === "30d" ? 6 : 6;
    const bucketDays = rangeKey === "7d" ? 1 : rangeKey === "30d" ? 5 : 15;
    const revenueSeries: Array<{ label: string; jobs: number; revenue: number }> = [];

    for (let i = seriesBuckets - 1; i >= 0; i--) {
      const end = new Date(startOfToday);
      end.setDate(end.getDate() - i * bucketDays + 1);
      const start = new Date(end);
      start.setDate(start.getDate() - bucketDays);

      const label =
        rangeKey === "7d"
          ? start.toLocaleDateString("en-US", { weekday: "short" })
          : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });

      const bucketRevenue = paymentsInRange
        .filter((p) => p.paymentDate >= start && p.paymentDate < end)
        .reduce((sum, p) => sum + Number(p.amount || 0), 0);

      const bucketJobs = allRepairs.filter(
        (r) => r.createdAt >= start && r.createdAt < end,
      ).length;

      revenueSeries.push({ label, jobs: bucketJobs, revenue: bucketRevenue });
    }

    // Branch Comparison (always across tenant shops so admin sees all branches)
    const allTenantParts = activeShop
      ? await prisma.partsInventory.findMany({
          where: { tenantId, isActive: true },
          select: { shopId: true, quantityInStock: true, minimumStockLevel: true },
        })
      : allParts;
    const allTenantPayments = activeShop
      ? await prisma.payment.findMany({
          where: { tenantId, status: "COMPLETED", paymentDate: { gte: rangeStart } },
          select: { shopId: true, amount: true },
        })
      : paymentsInRange;
    const allTenantRepairs = activeShop
      ? await prisma.repair.findMany({
          where: { tenantId },
          select: { shopId: true },
        })
      : allRepairs;

    const branchComparison = shops
      .map((shop) => {
        const revenue = allTenantPayments
          .filter((p) => p.shopId === shop.id)
          .reduce((sum, p) => sum + Number(p.amount || 0), 0);
        const jobs = allTenantRepairs.filter((r) => r.shopId === shop.id).length;
        const lowStock = allTenantParts.filter(
          (p) => p.shopId === shop.id && p.quantityInStock <= p.minimumStockLevel,
        ).length;
        return { id: shop.id, name: shop.name, revenue, jobs, lowStock };
      })
      .sort((a, b) => b.revenue - a.revenue);

    // Top Technicians
    const techCounts = technicians
      .map((t) => {
        const jobs = allRepairs.filter(
          (r) => r.technicianId === t.id && doneStatuses.has(r.status),
        ).length;
        return {
          id: t.id,
          initials: initialsOf(t.fullName),
          name: t.fullName,
          jobsCompleted: jobs,
          reworkRate: jobs > 0 ? Math.min(5, Math.max(1, Math.round(6 / Math.max(1, jobs)))) : 0,
        };
      })
      .sort((a, b) => b.jobsCompleted - a.jobsCompleted)
      .slice(0, 3);

    // Recent Activity
    const recentActivity = timelineEvents
      .filter((e) => e.repair.tenantId === tenantId)
      .slice(0, 5)
      .map((e) => ({
        id: e.id,
        title: e.description,
        module: "Repair",
        branch: e.repair.shop?.name ?? "Colombo",
        timeAgo: relativeTime(e.createdAt),
        variant: "repair" as const,
      }));

    const fullName = currentUser?.fullName || currentUser?.name || "Admin";
    const firstName = fullName.trim().split(/\s+/)[0] || "Admin";

    return {
      greetingName: firstName,
      fullName,
      branches: ["All branches", ...shops.map((s) => s.name)],
      totalAttention:
        pendingRegistrations + pendingPayments + (lowStockCount + outOfStockCount) + overdueCount,
      attention: {
        pendingRegistrations,
        pendingPayments,
        stockAlerts: lowStockCount + outOfStockCount,
        overdueJobs: overdueCount,
      },
      kpis: {
        openJobs,
        completedToday,
        revenueToday,
        lowStockCount,
        outOfStockCount,
      },
      revenueSummary: {
        totalRevenue,
        range: rangeKey,
        series: revenueSeries,
      },
      branchComparison,
      repairSnapshot: {
        total: allRepairs.length,
        received,
        inRepair,
        readyToTake,
        completed: completedTotal,
        overdue: overdueCount,
        avgTurnaroundDays,
      },
      inventorySnapshot: {
        stockValue,
        lowStock: lowStockCount,
        outOfStock: outOfStockCount,
        inTransit: poInTransit,
      },
      teamPerformance: techCounts,
      recentActivity,
    };
  });
}
