import type { Response } from "express";
import type { AuthRequest } from "@/types/auth.types";
import { getOverviewDashboard } from "@/services/dashboard/overview.service";
import { logger } from "@/config/logger.config";

export async function getOverview(req: AuthRequest, res: Response) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  try {
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;

    const data = await getOverviewDashboard(
      {
        user_id: req.user.id,
        tenant_id: req.user.tenantId,
        shop_id: req.user.shopId ?? undefined,
        role: req.user.role,
      },
      { range, branch, startDate, endDate },
    );

    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[OverviewDashboard] failed");
    return res.status(500).json({
      success: false,
      message: "Failed to load overview dashboard metrics",
    });
  }
}
