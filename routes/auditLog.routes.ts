import { Router } from "express";
import { authenticate } from "@/middlewares/auth.middleware";
import { requireAdmin } from "@/controllers/adminSetup.controller";
import { getAuditLogs } from "@/controllers/auditLog.controller";

/** BE-10 auth audit log, mounted at /v1/admin/audit-logs. Read-only; owner or branch admin, others 403. */
const router = Router();
router.get("/", authenticate, requireAdmin, getAuditLogs);

export default router;
