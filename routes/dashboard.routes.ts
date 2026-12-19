import { Router, type Request, type Response, type NextFunction } from "express";
import { env } from "@/config/env";
import { authorizeRoles } from "@/middlewares/auth.middleware";
import { todayRepairs, getPendingRepairs, getAnalytics, seedDashboardData, markRead, clearAll } from "@/controllers/dashboard.controller";

const router = Router();

router.get("/analytics", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getAnalytics);
router.get("/today-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), todayRepairs);
router.get("/pending-repairs", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getPendingRepairs);
/**
 * Demo data is for local development only. The route doesn't exist (404) unless ENABLE_DEMO_SEED=true
 * and NODE_ENV is not production, so it can never write fake repairs, payments or accounts into a real shop.
 */
const demoSeedEnabled = (_req: Request, res: Response, next: NextFunction) => {
  if (env.NODE_ENV === "production" || process.env.ENABLE_DEMO_SEED !== "true") {
    return res.status(404).json({ success: false, message: "Not found" });
  }
  return next();
};

router.post("/seed", demoSeedEnabled, authorizeRoles("ADMIN"), seedDashboardData);
router.patch("/notifications/mark-read", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), markRead);
router.patch("/notifications/clear", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), clearAll);

export default router;