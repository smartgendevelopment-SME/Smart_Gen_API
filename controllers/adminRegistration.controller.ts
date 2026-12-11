import type { Request, Response } from "express";
import { logger } from "@/config/logger.config";
import type { AuthRequest } from "@/types/auth.types";
import { zodFieldErrors } from "@/validators/auth/registration.validator";
import {
  approveRegistrationBody,
  listRegistrationsQuery,
  rejectRegistrationBody,
} from "@/validators/auth/adminRegistration.validator";
import {
  approveRegistration,
  listRegistrations,
  rejectRegistration,
} from "@/services/registration/adminRegistration.service";
import { RegistrationError } from "@/utils/registrationErrors";

function sendError(res: Response, error: unknown, where: string) {
  if (error instanceof RegistrationError) return res.status(error.status).json(error.toJSON());
  logger.error({ err: (error as any)?.message }, `[AdminRegistration] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

const invalid = (errors: ReturnType<typeof zodFieldErrors>) => new RegistrationError("VALIDATION_ERROR", { errors });

/** GET /v1/admin/registrations */
export const list = async (req: Request, res: Response) => {
  // X-Branch-Id header is an alternative to ?branch_id= (the query parameter wins when both are sent).
  const headerBranch = req.get("X-Branch-Id")?.trim();
  const query = { ...(req.query as Record<string, unknown>) };
  if (query.branch_id === undefined && headerBranch) query.branch_id = headerBranch;
  const parsed = listRegistrationsQuery.safeParse(query);
  if (!parsed.success) return sendError(res, invalid(zodFieldErrors(parsed.error)), "list");
  try {
    return res.status(200).json(await listRegistrations((req as AuthRequest).user!.id, parsed.data));
  } catch (error) {
    return sendError(res, error, "list");
  }
};

/** POST /v1/admin/registrations/:id/approve */
export const approve = async (req: Request, res: Response) => {
  const parsed = approveRegistrationBody.safeParse(req.body ?? {});
  if (!parsed.success) return sendError(res, invalid(zodFieldErrors(parsed.error)), "approve");
  try {
    const result = await approveRegistration((req as AuthRequest).user!.id, String(req.params.id), parsed.data.role_key);
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error, "approve");
  }
};

/** POST /v1/admin/registrations/:id/reject */
export const reject = async (req: Request, res: Response) => {
  const parsed = rejectRegistrationBody.safeParse(req.body ?? {});
  if (!parsed.success) return sendError(res, invalid(zodFieldErrors(parsed.error)), "reject");
  try {
    const result = await rejectRegistration((req as AuthRequest).user!.id, String(req.params.id), parsed.data.reason);
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error, "reject");
  }
};
