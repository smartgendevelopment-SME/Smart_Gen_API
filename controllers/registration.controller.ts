import type { Request, Response } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { logger } from "@/config/logger.config";
import type { RegistrationRequest } from "@/middlewares/registrationAuth.middleware";
import { registrationRequestSchema, zodFieldErrors } from "@/validators/auth/registration.validator";
import { getRegistrationStatus, submitRegistrationRequest } from "@/services/registration/staffRegistration.service";
import { RegistrationError } from "@/utils/registrationErrors";

function sendError(res: Response, error: unknown, where: string) {
  if (error instanceof RegistrationError) return res.status(error.status).json(error.toJSON());
  logger.error({ err: (error as any)?.message }, `[Registration] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

/** POST /v1/register/request (BE-07) */
export const submitRequest = async (req: Request, res: Response) => {
  const userId = (req as RegistrationRequest).registrationUserId!;

  const key = req.get("Idempotency-Key")?.trim();
  if (!key || key.length > 200) return sendError(res, new RegistrationError("IDEMPOTENCY_KEY_REQUIRED"), "submit");

  const parsed = registrationRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return sendError(res, new RegistrationError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) }), "submit");
  }

  try {
    const ip = req.ip ? ipKeyGenerator(req.ip) : undefined;
    const result = await submitRegistrationRequest(userId, key, parsed.data, { ip, userAgent: req.get("user-agent") });
    return res.status(result.httpStatus).json(result.body);
  } catch (error) {
    return sendError(res, error, "submit");
  }
};

/** GET /v1/register/status (BE-07) */
export const requestStatus = async (req: Request, res: Response) => {
  try {
    const data = await getRegistrationStatus((req as RegistrationRequest).registrationUserId!);
    return res.status(200).json(data);
  } catch (error) {
    return sendError(res, error, "status");
  }
};
