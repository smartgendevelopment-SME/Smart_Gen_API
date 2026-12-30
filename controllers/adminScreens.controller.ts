import type { Response } from "express";
import type { AuthRequest } from "@/types/auth.types";
import { logger } from "@/config/logger.config";
import {
  getAuditLogScreenData,
  getInventoryScreenData,
  getRepairsScreenData,
  getReportsScreenData,
  getSalesScreenData,
  getSettingsScreenData,
  getUsersScreenData,
  updateSettingsScreenData,
} from "@/services/dashboard/adminScreens.service";

function buildAuthCtx(req: AuthRequest) {
  if (!req.user) return null;
  return {
    user_id: req.user.id,
    tenant_id: req.user.tenantId,
    shop_id: req.user.shopId ?? undefined,
    role: req.user.role,
  };
}

export async function getSalesScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getSalesScreenData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[SalesScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load sales data" });
  }
}

export async function getRepairsScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const data = await getRepairsScreenData(ctx, { branch, range });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[RepairsScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load repairs data" });
  }
}

export async function getInventoryScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getInventoryScreenData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[InventoryScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load inventory data" });
  }
}

export async function getUsersScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getUsersScreenData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[UsersScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load users data" });
  }
}

export async function getAuditLogScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await getAuditLogScreenData(ctx);
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[AuditLogScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load audit log data" });
  }
}

export async function getSettingsScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await getSettingsScreenData(ctx);
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[SettingsScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load settings" });
  }
}

export async function getReportsScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const data = await getReportsScreenData(ctx, { branch, range });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[ReportsScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load reports data" });
  }
}

export async function updateSettingsScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const body = (req.body ?? {}) as {
      companyName?: string;
      address?: string;
      phone?: string;
      taxNumber?: string;
    };
    const data = await updateSettingsScreenData(ctx, body);
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[UpdateSettingsScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to save settings" });
  }
}
