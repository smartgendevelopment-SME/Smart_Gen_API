import { Router } from "express";
import rateLimit from "express-rate-limit";
import { authenticate } from "@/middlewares/auth.middleware";
import { requireAdmin } from "@/controllers/adminSetup.controller";
import * as c from "@/controllers/adminDashboard.controller";
import type { AuthRequest } from "@/types/auth.types";
import { ADMIN_ERRORS } from "@/utils/adminErrors";

/** BE-14 admin dashboard, mounted at /v1/admin/dashboard. Owner or branch admin; others 403. */
const router = Router();
const admin = [authenticate, requireAdmin];

router.get("/summary", ...admin, c.summary);
router.get("/revenue-jobs", ...admin, c.revenueJobs);
router.get("/branches", ...admin, c.branches);
router.get("/team-performance", ...admin, c.teamPerformance);
router.get("/activity", ...admin, c.activity);

export default router;

/** 60 searches per minute per user (in-process counter). */
export const searchRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.SEARCH_RATE_LIMIT_PER_MIN ?? 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `search:${(req as AuthRequest).user!.id}`,
  handler: (_req, res) => {
    res.status(429).json({ success: false, code: "RATE_LIMITED", message: ADMIN_ERRORS.RATE_LIMITED.message });
  },
});

/** /v1/search */
export const searchRouter = Router();
searchRouter.get("/", authenticate, searchRateLimiter, c.globalSearch);

/** /v1/notifications */
export const notificationsRouter = Router();
notificationsRouter.get("/", authenticate, c.notifications);
notificationsRouter.post("/read-all", authenticate, c.readAll);
notificationsRouter.post("/:id/read", authenticate, c.readOne);
