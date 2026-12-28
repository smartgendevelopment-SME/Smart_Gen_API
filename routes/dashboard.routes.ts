import { Router } from "express";
import { authorizeRoles } from "@/middlewares/auth.middleware";
import { todayRepairs, getPendingRepairs, getAnalytics, seedDashboardData, markRead, clearAll } from "@/controllers/dashboard.controller";
import { getOverview } from "@/controllers/overview.controller";
import {
  getAuditLogScreen,
  getInventoryScreen,
  getRepairsScreen,
  getReportsScreen,
  getSalesScreen,
  getSettingsScreen,
  getUsersScreen,
  updateSettingsScreen,
} from "@/controllers/adminScreens.controller";

const router = Router();

router.get("/overview", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getOverview);
router.get("/sales", authorizeRoles("ADMIN", "MANAGER", "FRONT_DESK"), getSalesScreen);
router.get("/repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getRepairsScreen);
router.get("/inventory", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), getInventoryScreen);
router.get("/reports-summary", authorizeRoles("ADMIN", "MANAGER"), getReportsScreen);
router.get("/users", authorizeRoles("ADMIN", "MANAGER"), getUsersScreen);
router.get("/audit-log", authorizeRoles("ADMIN", "MANAGER"), getAuditLogScreen);
router.get("/settings", authorizeRoles("ADMIN", "MANAGER"), getSettingsScreen);
router.patch("/settings", authorizeRoles("ADMIN", "MANAGER"), updateSettingsScreen);
router.get("/analytics", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getAnalytics);
router.get("/today-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), todayRepairs);
router.get("/pending-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getPendingRepairs);
router.post("/seed", authorizeRoles("ADMIN", "MANAGER"), seedDashboardData);
router.patch("/notifications/mark-read", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), markRead);
router.patch("/notifications/clear", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), clearAll);

export default router;