import type { Response } from "express";
import type { AuthRequest } from "@/types/auth.types";
import { logger } from "@/config/logger.config";
import {
  createCustomerScreenData,
  createPosCheckoutSale,
  getApprovalsData,
  getAuditLogDetailData,
  getAuditLogScreenData,
  getCreditInvoicesData,
  getCustomerDetailData,
  getCustomersScreenData,
  getInventoryScreenData,
  getNotificationsData,
  getPaymentMethodsDetailData,
  getReportDetailData,
  getRepairsScreenData,
  getReportsScreenData,
  getSalesCustomersData,
  getSalesScreenData,
  getSettingsScreenData,
  getSetupStatusData,
  getUsersScreenData,
  globalSearchData,
  performApprovalActionData,
  recordCreditPaymentData,
  updateInvoicePaymentData,
  updateSettingsScreenData,
  updateSetupStepData,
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
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const department =
      typeof req.query.department === "string" ? req.query.department : "All departments";
    const data = await getSalesScreenData(ctx, { branch, range, startDate, endDate, department });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[SalesScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load sales data" });
  }
}

export async function getSalesCustomers(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getSalesCustomersData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[SalesCustomers] failed");
    return res.status(500).json({ success: false, message: "Failed to load customers" });
  }
}

export async function postPosCheckout(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await createPosCheckoutSale(ctx, req.body);
    return res.status(201).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[PosCheckout] failed");
    return res.status(400).json({
      success: false,
      message: err?.message || "Failed to complete sale",
    });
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
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const data = await getAuditLogScreenData(ctx, { branch, range, startDate, endDate });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[AuditLogScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load audit log data" });
  }
}

export async function getAuditLogDetail(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const id = String(req.params.id || "");
    const data = await getAuditLogDetailData(ctx, id);
    if (!data) return res.status(404).json({ success: false, message: "Audit entry not found" });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[AuditLogDetail] failed");
    return res.status(500).json({ success: false, message: "Failed to load audit log detail" });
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

export async function getReportDetail(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const slug = String(req.params.slug || "revenue-sales");
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "30d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const department =
      typeof req.query.department === "string" ? req.query.department : "All departments";
    const techId = typeof req.query.techId === "string" ? req.query.techId : undefined;
    const data = await getReportDetailData(ctx, slug, {
      branch,
      range,
      startDate,
      endDate,
      department,
      techId,
    });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[ReportDetail] failed");
    return res.status(500).json({ success: false, message: "Failed to load report details" });
  }
}

export async function getReportsScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const department =
      typeof req.query.department === "string" ? req.query.department : "All departments";
    const data = await getReportsScreenData(ctx, { branch, range, startDate, endDate, department });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[ReportsScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load reports data" });
  }
}

export async function getNotifications(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getNotificationsData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[Notifications] failed");
    return res.status(500).json({ success: false, message: "Failed to load notifications" });
  }
}

export async function getGlobalSearch(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await globalSearchData(ctx, { q, branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[GlobalSearch] failed");
    return res.status(500).json({ success: false, message: "Failed to search" });
  }
}

export async function getSetupStatus(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await getSetupStatusData(ctx);
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[SetupStatus] failed");
    return res.status(500).json({ success: false, message: "Failed to load setup status" });
  }
}

export async function updateSetupStep(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const body = (req.body ?? {}) as {
      step?: "branches" | "invoice_numbering" | "templates" | "team" | "notifications";
      values?: Record<string, any>;
    };
    if (!body.step) {
      return res.status(422).json({ success: false, message: "Setup step is required" });
    }
    const data = await updateSetupStepData(ctx, { step: body.step, values: body.values ?? {} });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[UpdateSetupStep] failed");
    return res.status(500).json({ success: false, message: err?.message || "Failed to update setup step" });
  }
}

export async function getApprovals(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const data = await getApprovalsData(ctx, { branch });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[Approvals] failed");
    return res.status(500).json({ success: false, message: "Failed to load approvals" });
  }
}

export async function performApprovalAction(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const body = (req.body ?? {}) as {
      type?: "payment" | "stock" | "overdue";
      rawId?: string;
      action?: string;
      value?: number;
    };
    if (!body.type || !body.rawId || !body.action) {
      return res.status(422).json({ success: false, message: "type, rawId, and action are required" });
    }
    const data = await performApprovalActionData(ctx, {
      type: body.type,
      rawId: body.rawId,
      action: body.action,
      value: body.value,
    });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[ApprovalAction] failed");
    return res.status(500).json({ success: false, message: err?.message || "Action failed" });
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

export async function getCustomersScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "30d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const data = await getCustomersScreenData(ctx, { branch, range, startDate, endDate });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[CustomersScreen] failed");
    return res.status(500).json({ success: false, message: "Failed to load customers" });
  }
}

export async function getCustomerDetail(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const id = String(req.params.id || "");
    const range = typeof req.query.range === "string" ? req.query.range : "30d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const data = await getCustomerDetailData(ctx, id, { range, startDate, endDate });
    if (!data) return res.status(404).json({ success: false, message: "Customer not found" });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[CustomerDetail] failed");
    return res.status(500).json({ success: false, message: "Failed to load customer detail" });
  }
}

export async function postCreateCustomerScreen(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await createCustomerScreenData(ctx, req.body);
    return res.status(201).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[CreateCustomer] failed");
    return res.status(400).json({ success: false, message: err?.message || "Failed to create customer" });
  }
}

export async function getCreditInvoices(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const data = await getCreditInvoicesData(ctx, { branch, q });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[CreditInvoices] failed");
    return res.status(500).json({ success: false, message: "Failed to load credit invoices" });
  }
}

export async function postRecordCreditPayment(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const data = await recordCreditPaymentData(ctx, req.body);
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[RecordCreditPayment] failed");
    return res.status(400).json({ success: false, message: err?.message || "Failed to record payment" });
  }
}

export async function getPaymentMethodsDetail(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const branch = typeof req.query.branch === "string" ? req.query.branch : "All branches";
    const range = typeof req.query.range === "string" ? req.query.range : "7d";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : undefined;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : undefined;
    const department =
      typeof req.query.department === "string" ? req.query.department : "All departments";
    const data = await getPaymentMethodsDetailData(ctx, {
      branch,
      range,
      startDate,
      endDate,
      department,
    });
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[PaymentMethodsDetail] failed");
    return res.status(500).json({ success: false, message: "Failed to load payment methods analytics" });
  }
}

export async function patchUpdateInvoice(req: AuthRequest, res: Response) {
  const ctx = buildAuthCtx(req);
  if (!ctx) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const id = String(req.params.id || "");
    const data = await updateInvoicePaymentData(ctx, id, req.body ?? {});
    return res.status(200).json({ success: true, data });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[UpdateInvoice] failed");
    const status = err?.message === "Invoice record not found" ? 404 : 400;
    return res.status(status).json({
      success: false,
      message: err?.message || "Failed to update invoice",
    });
  }
}
