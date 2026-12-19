import { Router } from "express";
import * as adminController from "@/controllers/admin.controller";
import { authenticate } from "@/middlewares/auth.middleware";
import { requirePlatformAdmin } from "@/middlewares/platformAdmin.middleware";

const router = Router();

// Platform-wide data (every company): signed-in platform operators only.
router.use(authenticate, requirePlatformAdmin);

router.get("/stats", adminController.getStats);
router.get("/shops", adminController.listShops);

export default router;
