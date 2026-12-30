import { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { AuthError } from "@/utils/authErrors";

export const apiRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, 
  max: 10000, // Effectively disabled
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests, please try again later.",
  },
});

/**
 * PR #2 review: per-IP limit on sign-in. The (email, IP) lockout stops guessing one account; this
 * stops one IP trying many emails. Only wrong credentials (401) count: successful sign-ins, typos
 * caught by validation and "account pending/disabled" answers are given back, so staff sharing one
 * office IP are not blocked by each other's normal use.
 * In-memory: per API process, reset on restart.
 */
export const SIGN_IN_IP_WINDOW_MS = 15 * 60 * 1000;
export const signInIpRateLimiter = rateLimit({
  windowMs: SIGN_IN_IP_WINDOW_MS,
  limit: () => Number(process.env.SIGN_IN_IP_LIMIT ?? 20),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `sign-in:${ipKeyGenerator(req.ip ?? "unknown")}`,
  handler: (req, res) => {
    const resetTime = (req as any).rateLimit?.resetTime as Date | undefined;
    const seconds = Math.max(1, Math.ceil(((resetTime?.getTime() ?? Date.now() + SIGN_IN_IP_WINDOW_MS) - Date.now()) / 1000));
    const err = new AuthError("TOO_MANY_REQUESTS", { retry_after_seconds: seconds });
    res.set("Retry-After", String(seconds));
    res.status(err.status).json(err.toJSON());
  },
});

const REGISTER_IP_WINDOW_MS = 15 * 60 * 1000;

function createRegisterRateLimiter(prefix: string, envVar: string, defaultLimit: number) {
  return rateLimit({
    windowMs: REGISTER_IP_WINDOW_MS,
    limit: () => Number(process.env[envVar] ?? defaultLimit),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => `${prefix}:${ipKeyGenerator(req.ip ?? "unknown")}`,
    handler: (req, res) => {
      const resetTime = (req as any).rateLimit?.resetTime as Date | undefined;
      const seconds = Math.max(
        1,
        Math.ceil(((resetTime?.getTime() ?? Date.now() + REGISTER_IP_WINDOW_MS) - Date.now()) / 1000),
      );
      res.set("Retry-After", String(seconds));
      res.status(429).json({
        success: false,
        code: "TOO_MANY_ATTEMPTS",
        message: "Too many requests, please try again later.",
        retry_after_seconds: seconds,
      });
    },
  });
}

export const registerAccountRateLimiter = createRegisterRateLimiter("register-account", "REGISTER_ACCOUNT_IP_LIMIT", 10);
export const registerVerifyRateLimiter = createRegisterRateLimiter("register-verify", "REGISTER_VERIFY_IP_LIMIT", 15);
export const registerResendRateLimiter = createRegisterRateLimiter("register-resend", "REGISTER_RESEND_IP_LIMIT", 10);
/**
 * PR #6 review: generic per-IP limit on GET /auth/reset/validate, POST /auth/reset and the legacy
 * POST /auth/reset-password. The 256-bit token can't be guessed anyway; this just caps abuse.
 * Default 30 requests per 15 minutes per IP (RESET_IP_LIMIT). In-memory: per API process.
 */
export const RESET_IP_WINDOW_MS = 15 * 60 * 1000;
export const resetIpRateLimiter = rateLimit({
  windowMs: RESET_IP_WINDOW_MS,
  limit: () => Number(process.env.RESET_IP_LIMIT ?? 30),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `reset:${ipKeyGenerator(req.ip ?? "unknown")}`,
  handler: (req, res) => {
    const resetTime = (req as any).rateLimit?.resetTime as Date | undefined;
    const seconds = Math.max(1, Math.ceil(((resetTime?.getTime() ?? Date.now() + RESET_IP_WINDOW_MS) - Date.now()) / 1000));
    const err = new AuthError("TOO_MANY_REQUESTS", { retry_after_seconds: seconds });
    res.set("Retry-After", String(seconds));
    res.status(err.status).json(err.toJSON());
  },
});
