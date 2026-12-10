import { prisma } from "@/db/prisma";
import type { RevenueReportResponse, RevenueReportScope } from "@/types/dto/revenueReport.dto";
import type { RevenueDateWindow } from "@/utils/revenueReportRange";

function moneyToNumber(value: { toString(): string } | null | undefined): number {
  if (value == null) return 0;
  const n = Number(value.toString());
  if (Number.isNaN(n)) return 0;
  return Math.round(n * 100) / 100;
}

async function resolveCurrency(tenantId: string, shopId: string | null): Promise<string> {
  const effectiveShopId =
    shopId ??
    (
      await prisma.shop.findFirst({
        where: { tenantId },
        select: { id: true },
        orderBy: { createdAt: "asc" },
      })
    )?.id;

  if (!effectiveShopId) return "LKR";

  const settings = await prisma.shopSettings.findUnique({
    where: { tenantId: effectiveShopId },
    select: { currency: true },
  });

  const c = settings?.currency?.trim();
  return c && c.length > 0 ? c : "LKR";
}

/**
 * Revenue = completed payments received in the window (by payment date). BE-14: the same SQL
 * definition as the admin dashboard (public.metric_revenue, docs/DATA_DICTIONARY.md), so the two
 * always agree. The window end is inclusive here, the function's is exclusive: +1 ms.
 */
export async function getRevenueReport(
  scope: RevenueReportScope,
  window: RevenueDateWindow
): Promise<RevenueReportResponse> {
  const { start, end, periodLabel } = window;

  const branchIds = scope.shopId
    ? [scope.shopId]
    : (await prisma.shop.findMany({ where: { tenantId: scope.tenantId }, select: { id: true } })).map((s) => s.id);
  const [{ revenue }] = await prisma.$queryRaw<Array<{ revenue: { toString(): string } }>>`
    SELECT public.metric_revenue(${branchIds}::text[],
                                (${start.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
                                (${new Date(end.getTime() + 1).toISOString()}::timestamptz AT TIME ZONE 'UTC'), 'all') AS revenue`;

  const totalRevenue = moneyToNumber(revenue);
  const currency = await resolveCurrency(scope.tenantId, scope.shopId);

  if (totalRevenue === 0) {
    return {
      totalRevenue: 0,
      currency,
      period: periodLabel,
      message: "No revenue data available for the selected period.",
    };
  }

  return {
    totalRevenue,
    currency,
    period: periodLabel,
  };
}
