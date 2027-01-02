import { Router } from "express";
import { authorizeRoles } from "@/middlewares/auth.middleware";
import { todayRepairs, getPendingRepairs, getAnalytics, seedDashboardData, markRead, clearAll } from "@/controllers/dashboard.controller";
import { getOverview } from "@/controllers/overview.controller";
import {
  getApprovals,
  getAuditLogDetail,
  getAuditLogScreen,
  getCreditInvoices,
  getCustomerDetail,
  getCustomersScreen,
  getGlobalSearch,
  getInventoryScreen,
  getNotifications,
  getPaymentMethodsDetail,
  patchUpdateInvoice,
  getRepairsScreen,
  getReportDetail,
  getReportsScreen,
  getSalesCustomers,
  getSalesScreen,
  getSettingsScreen,
  getSetupStatus,
  getUsersScreen,
  performApprovalAction,
  postCreateCustomerScreen,
  postPosCheckout,
  postRecordCreditPayment,
  updateSettingsScreen,
  updateSetupStep,
} from "@/controllers/adminScreens.controller";

const router = Router();

router.get("/overview", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getOverview);
router.get("/notifications", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getNotifications);
router.get("/search", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getGlobalSearch);
router.get("/sales", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getSalesScreen);
router.get("/sales/customers", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getSalesCustomers);
router.post("/sales/checkout", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), postPosCheckout);
router.get("/sales/credits", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getCreditInvoices);
router.post("/sales/record-payment", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), postRecordCreditPayment);
router.get("/sales/payment-methods", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getPaymentMethodsDetail);
router.patch("/sales/invoices/:id", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), patchUpdateInvoice);
router.get("/repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getRepairsScreen);
router.get("/inventory", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getInventoryScreen);
router.get("/reports-summary", authorizeRoles("ADMIN", "MANAGER"), getReportsScreen);
router.get("/reports/:slug", authorizeRoles("ADMIN", "MANAGER"), getReportDetail);
router.get("/customers", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getCustomersScreen);
router.post("/customers", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), postCreateCustomerScreen);
router.get("/customers/:id", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getCustomerDetail);
router.get("/users", authorizeRoles("ADMIN", "MANAGER"), getUsersScreen);
router.get("/audit-log", authorizeRoles("ADMIN", "MANAGER"), getAuditLogScreen);
router.get("/audit-log/:id", authorizeRoles("ADMIN", "MANAGER"), getAuditLogDetail);
router.get("/settings", authorizeRoles("ADMIN", "MANAGER"), getSettingsScreen);
router.patch("/settings", authorizeRoles("ADMIN", "MANAGER"), updateSettingsScreen);
router.get("/setup", authorizeRoles("ADMIN", "MANAGER"), getSetupStatus);
router.patch("/setup", authorizeRoles("ADMIN", "MANAGER"), updateSetupStep);
router.get("/approvals", authorizeRoles("ADMIN", "MANAGER"), getApprovals);
router.post("/approvals/action", authorizeRoles("ADMIN", "MANAGER"), performApprovalAction);
router.get("/analytics", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getAnalytics);
router.get("/today-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), todayRepairs);
router.get("/pending-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getPendingRepairs);
router.post("/seed", authorizeRoles("ADMIN", "MANAGER"), seedDashboardData);
router.patch("/notifications/mark-read", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), markRead);
router.patch("/notifications/clear", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), clearAll);

export default router;