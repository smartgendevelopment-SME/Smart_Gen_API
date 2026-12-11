import type { Request, Response } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { logger } from "@/config/logger.config";
import {
  getPasswordPolicyViolations,
  registerAccountSchema,
  resendCodeSchema,
  verifyEmailSchema,
  zodFieldErrors,
} from "@/validators/auth/register.validator";
import {
  registerAccount,
  resendVerificationCode,
  verifyEmailCode,
} from "@/services/registration/accountRegistration.service";
import { RegistrationError } from "@/utils/registrationErrors";

function sendError(res: Response, error: unknown, where: string) {
  if (error instanceof RegistrationError) {
    const retryAfter = error.details?.retry_after_seconds;
    if (typeof retryAfter === "number") {
      res.setHeader("Retry-After", String(retryAfter));
    }
    return res.status(error.status).json(error.toJSON());
  }
  logger.error({ err: (error as any)?.message }, `[Register] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

function getClientIp(req: Request): string | undefined {
  return req.ip ? ipKeyGenerator(req.ip) : undefined;
}

/** POST /api/v1/register/account */
export const createAccount = async (req: Request, res: Response) => {
  const idempotencyKey = req.get("Idempotency-Key")?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return sendError(res, new RegistrationError("IDEMPOTENCY_KEY_REQUIRED"), "createAccount");
  }

  const parsed = registerAccountSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return sendError(
      res,
      new RegistrationError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) }),
      "createAccount"
    );
  }

  const passwordViolations = getPasswordPolicyViolations(parsed.data.password);
  if (passwordViolations.length > 0) {
    return sendError(
      res,
      new RegistrationError("PASSWORD_POLICY", {
        errors: passwordViolations.map((message) => ({ field: "password", message })),
      }),
      "createAccount"
    );
  }

  try {
    const result = await registerAccount(idempotencyKey, parsed.data, {
      ip: getClientIp(req),
      userAgent: req.get("user-agent"),
    });
    return res.status(result.httpStatus).json(result.body);
  } catch (error) {
    return sendError(res, error, "createAccount");
  }
};

/** POST /api/v1/register/verify */
export const verifyEmail = async (req: Request, res: Response) => {
  const parsed = verifyEmailSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return sendError(
      res,
      new RegistrationError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) }),
      "verifyEmail"
    );
  }

  try {
    const result = await verifyEmailCode(parsed.data, {
      ip: getClientIp(req),
      userAgent: req.get("user-agent"),
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error, "verifyEmail");
  }
};

/** POST /api/v1/register/resend */
export const resendCode = async (req: Request, res: Response) => {
  const parsed = resendCodeSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return sendError(
      res,
      new RegistrationError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) }),
      "resendCode"
    );
  }

  try {
    await resendVerificationCode(parsed.data);
    return res.status(204).send();
  } catch (error) {
    return sendError(res, error, "resendCode");
  }
};
