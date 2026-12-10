import type { Request, Response } from "express";
import { logger } from "@/config/logger.config";
import type { AdminActor } from "@/services/admin/adminAccess.service";
import { listAuditLogs } from "@/services/audit/auditLogQuery.service";
import type { AuthRequest } from "@/types/auth.types";
import { AdminError } from "@/utils/adminErrors";
import { auditLogsQuery } from "@/validators/admin/auditLog.validator";
import { zodFieldErrors } from "@/validators/auth/registration.validator";

/** GET /v1/admin/audit-logs (BE-10). requireAdmin (BE-13) runs first: non-admins get 403. */
export async function getAuditLogs(req: Request, res: Response) {
  try {
    const parsed = auditLogsQuery.safeParse(req.query ?? {});
    if (!parsed.success) throw new AdminError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) });
    const admin = (req as AuthRequest & { admin: AdminActor }).admin;
    return res.json(await listAuditLogs(admin, parsed.data));
  } catch (error) {
    if (error instanceof AdminError) return res.status(error.status).json(error.toJSON());
    logger.error({ err: (error as any)?.message }, "[AuditLogs] unexpected failure");
    return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
  }
}
