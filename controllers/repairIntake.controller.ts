import type { Response } from "express";
import type { AuthRequest } from "@/types/auth.types";
import { logger } from "@/config/logger.config";
import {
  createIntakeCustomer,
  createIntakeJob,
  deleteIntakeJob,
  getIntakeJob,
  getIntakeMeta,
  updateIntakeJob,
} from "@/services/repair/intake.service";

function buildCtx(req: AuthRequest) {
  if (!req.user) return null;
  return {
    user_id: req.user.id,
    tenant_id: req.user.tenantId,
    shop_id: req.user.shopId ?? undefined,
    role: req.user.role,
  };
}

export async function handleGetIntakeMeta(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const branch = typeof req.query.branch === "string" ? req.query.branch : undefined;
    const data = await getIntakeMeta(ctx, { q, branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeMeta] failed");
    return res.status(500).json({ success: false, message: "Failed to load intake options" });
  }
}

export async function handleCreateIntakeCustomer(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  const body = (req.body ?? {}) as {
    name?: string;
    phone?: string;
    email?: string;
    branch?: string;
    sendUpdatesByEmail?: boolean;
  };
  if (!body.name?.trim() || !body.phone?.trim()) {
    return res.status(422).json({ success: false, message: "Customer name and mobile number are required." });
  }
  try {
    const data = await createIntakeCustomer(ctx, {
      name: body.name,
      phone: body.phone,
      email: body.email,
      branch: body.branch,
      sendUpdatesByEmail: body.sendUpdatesByEmail,
    });
    return res.status(201).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeCustomerCreate] failed");
    return res.status(500).json({ success: false, message: err?.message || "Failed to create customer" });
  }
}

export async function handleCreateIntakeJob(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  const body = req.body ?? {};
  if (!body.brand || !body.model || !body.faultDescription || !body.promisedDate) {
    return res.status(422).json({
      success: false,
      message: "Brand, model, fault description, and promised date are required.",
    });
  }
  try {
    const data = await createIntakeJob(ctx, body);
    return res.status(201).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeJobCreate] failed");
    return res.status(500).json({ success: false, message: err?.message || "Failed to create repair job" });
  }
}

export async function handleGetIntakeJob(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await getIntakeJob(ctx, String(req.params.id));
    if (!data) return res.status(404).json({ success: false, message: "Repair job not found" });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeJobGet] failed");
    return res.status(500).json({ success: false, message: "Failed to load repair job" });
  }
}

export async function handleUpdateIntakeJob(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await updateIntakeJob(ctx, String(req.params.id), req.body ?? {});
    if (!data) return res.status(404).json({ success: false, message: "Repair job not found" });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeJobUpdate] failed");
    return res.status(500).json({ success: false, message: "Failed to update repair job" });
  }
}

export async function handleDeleteIntakeJob(req: AuthRequest, res: Response) {
  const ctx = buildCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await deleteIntakeJob(ctx, String(req.params.id));
    if (!data) return res.status(404).json({ success: false, message: "Repair job not found" });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[IntakeJobDelete] failed");
    return res.status(500).json({ success: false, message: "Failed to delete repair job" });
  }
}
