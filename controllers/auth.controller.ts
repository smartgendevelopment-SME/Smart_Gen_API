import type { CookieOptions, Request, Response } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { legacyResetPasswordSchema, resetPasswordSchema, resetValidateQuerySchema, signInSchema } from "@/validators/auth/auth.validator";
import { signIn as signInUser } from "@/services/auth/signIn.service";
import { AuthError } from "@/utils/authErrors";
import { logger } from "@/config/logger.config";
import {
  AccountNotFoundError,
  requestPasswordReset,
  resetPassword as resetPasswordWithToken,
  ResetError,
  validateResetToken,
  RESET_COOLDOWN_SECONDS,
  ResetRateLimitError,
} from "@/services/auth/passwordReset.service";
import {
  createInitialAdminUser,
  getCurrentUser,
  getLegacyLoginUser,
  logoutSession,
  refreshSession,
  updateCurrentUser,
} from "@/services/auth/auth.service";
import type { AuthRequest } from "@/types/auth.types";
import { PasswordPolicyError, PasswordReusedError } from "@/services/auth/passwordChange.service";

export const REFRESH_COOKIE = "refresh_token";

function refreshCookieOptions(expiresAt?: Date): CookieOptions {
  const isProd = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProd,
    // FE and API are on different sites in production, so the cookie must be sent cross-site.
    sameSite: isProd ? "none" : "lax",
    path: "/",
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
}

/**
 * Request details passed to the services. `ip` is the client address as Express resolved it (trust
 * proxy) and is what audit rows store. `ipKey` groups IPv6 addresses by /56, so rotating within one
 * allocation doesn't reset a counter; it is used only for rate limits and lockouts (PR #7 review).
 */
function requestCtx(req: Request): { ip: string; ipKey: string; userAgent?: string } {
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  return { ip, ipKey: ip === "unknown" ? ip : ipKeyGenerator(ip), userAgent: req.get("user-agent") };
}

/** POST /v1/auth/sign-in (BE-02) */
export const signIn = async (req: Request, res: Response) => {
  const parsed = signInSchema.safeParse(req.body);
  if (!parsed.success) {
    const err = new AuthError("VALIDATION_ERROR");
    return res.status(err.status).json(err.toJSON());
  }

  try {
    const result = await signInUser(
      { email: parsed.data.email, password: parsed.data.password, rememberMe: parsed.data.remember_me },
      requestCtx(req),
    );

    res.cookie(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions(result.refreshExpiresAt));
    return res.status(200).json({
      success: true,
      session: result.session,
      user: result.user,
      role: result.role,
      branches: result.branches,
    });
  } catch (error: any) {
    if (error instanceof AuthError) {
      if (error.code === "TOO_MANY_ATTEMPTS" && error.details?.retry_after_seconds) {
        res.set("Retry-After", String(error.details.retry_after_seconds));
      }
      return res.status(error.status).json(error.toJSON());
    }
    logger.error({ err: error?.message }, "[SignIn] unexpected failure");
    return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
  }
};

/**
 * Legacy POST /v1/auth/login, kept for existing clients. Runs the BE-02 sign-in (lockout, account
 * state checks, audit) and returns the old body: { success, user, accessToken, refreshToken }.
 * No cookie is set: these clients send the refresh token in the body. Accepts remember_me or
 * rememberMe. Errors use the sign-in codes (401 INVALID_CREDENTIALS, 403 ACCOUNT_*, 429 ...).
 */
export const login = async (req: Request, res: Response) => {
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const parsed = signInSchema.safeParse({
    email: raw.email,
    password: raw.password,
    remember_me: raw.remember_me ?? raw.rememberMe ?? false,
  });
  if (!parsed.success) {
    // Legacy clients were built against 400 here; /sign-in returns 422.
    return res.status(400).json(new AuthError("VALIDATION_ERROR").toJSON());
  }

  try {
    const result = await signInUser(
      { email: parsed.data.email, password: parsed.data.password, rememberMe: parsed.data.remember_me },
      requestCtx(req),
    );
    const user = await getLegacyLoginUser(result.user.id);
    return res.status(200).json({
      success: true,
      user,
      accessToken: result.session.access_token,
      refreshToken: result.refreshToken,
    });
  } catch (error: any) {
    if (error instanceof AuthError) {
      if (error.details?.retry_after_seconds) res.set("Retry-After", String(error.details.retry_after_seconds));
      return res.status(error.status).json(error.toJSON());
    }
    logger.error({ err: error?.message }, "[Login] unexpected failure");
    return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
  }
};

export const refresh = async (req: Request, res: Response) => {
  const fromCookie: string | undefined = req.cookies?.[REFRESH_COOKIE];
  const refreshToken = (req.body as { refreshToken?: string })?.refreshToken ?? fromCookie;
  if (!refreshToken) {
    return res.status(400).json({ success: false, message: "refreshToken is required" });
  }

  try {
    const data = await refreshSession(refreshToken);
    if (fromCookie && refreshToken === fromCookie) {
      // Cookie-based (sign-in) session: rotate the cookie, keep the new refresh token out of the body.
      res.cookie(REFRESH_COOKIE, data.tokens.refreshToken, refreshCookieOptions(data.tokens.refreshExpiresAt));
      const { refreshToken: _omit, refreshExpiresAt: _exp, ...tokens } = data.tokens;
      return res.status(200).json({ success: true, data: { ...data, tokens } });
    }
    const { refreshExpiresAt: _exp, ...tokens } = data.tokens;
    return res.status(200).json({ success: true, data: { ...data, tokens } });
  } catch (error: any) {
    return res.status(error.status ?? 500).json({
      success: false,
      message: error.message ?? "Unexpected failure",
    });
  }
};

export const logout = async (req: Request, res: Response) => {
  const refreshToken = (req.body as { refreshToken?: string })?.refreshToken ?? req.cookies?.[REFRESH_COOKIE];
  if (!refreshToken) {
    return res.status(400).json({ success: false, message: "refreshToken is required" });
  }

  try {
    await logoutSession(refreshToken);
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
    return res.status(200).json({ success: true, message: "Logged out" });
  } catch (error: any) {
    return res.status(error.status ?? 500).json({
      success: false,
      message: error.message ?? "Unexpected failure",
    });
  }
};

export const me = async (req: AuthRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  try {
    const data = await getCurrentUser(req.user.id);
    return res.status(200).json({ success: true, data });
  } catch (error: any) {
    return res.status(error.status ?? 500).json({
      success: false,
      message: error.message ?? "Unexpected failure",
    });
  }
};

export const createInitialAdmin = async (req: Request, res: Response) => {
  const { email, password, tenantName } = req.body as { email?: string; password?: string; tenantName?: string };
  if (!email || !password || !tenantName) {
    return res.status(400).json({ success: false, message: "email, password and tenantName are required" });
  }

  try {
    const data = await createInitialAdminUser(email, password, tenantName);
    return res.status(201).json({ success: true, data });
  } catch (error: any) {
    return res.status(error.status ?? 500).json({
      success: false,
      message: error.message ?? "Unexpected failure",
    });
  }
};

/** POST /v1/auth/forgot-password (BE-03). Accepts email or mobile number. Same response for known and unknown accounts. */
export const forgotPassword = async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { email?: unknown; phone?: unknown; identifier?: unknown };
  const rawInput =
    typeof body.phone === "string" && body.phone.trim()
      ? body.phone.trim()
      : typeof body.email === "string" && body.email.trim()
        ? body.email.trim()
        : typeof body.identifier === "string" && body.identifier.trim()
          ? body.identifier.trim()
          : "";

  if (!rawInput || rawInput.length > 320) {
    // 422 like every other validation error (PR #5 review).
    return res.status(422).json({ success: false, code: "VALIDATION_ERROR", message: "Email or mobile number is required" });
  }

  try {
    await requestPasswordReset(rawInput, requestCtx(req));
    return res.status(200).json({
      success: true,
      message: "If an account exists for those details, we've sent a reset link via SMS/email.",
      cooldown_seconds: RESET_COOLDOWN_SECONDS,
    });
  } catch (error: any) {
    if (error instanceof AccountNotFoundError) {
      return res.status(404).json({
        success: false,
        code: "ACCOUNT_NOT_FOUND",
        message: error.message,
      });
    }
    if (error instanceof ResetRateLimitError) {
      res.set("Retry-After", String(error.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: "TOO_MANY_REQUESTS",
        message: "Please wait before requesting another reset link.",
        retry_after_seconds: error.retryAfterSeconds,
      });
    }
    logger.error({ err: error?.message }, "[ForgotPassword] unexpected failure");
    return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
  }
};

function sendResetError(res: Response, error: any, where: string) {
  if (error instanceof ResetError) return res.status(error.status).json(error.toJSON());
  logger.error({ err: error?.message }, `[Reset] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

/** GET /v1/auth/reset/validate?token= (BE-04) */
export const validateReset = async (req: Request, res: Response) => {
  try {
    const parsed = resetValidateQuerySchema.safeParse(req.query);
    // A missing, repeated (?token=a&token=b) or oversized token is just an unusable link: 410.
    const token = parsed.success ? parsed.data.token : "";
    return res.status(200).json(await validateResetToken(token));
  } catch (error) {
    return sendResetError(res, error, "validate");
  }
};

/** POST /v1/auth/reset { token, new_password } -> 204 (BE-04) */
export const resetPasswordV2 = async (req: Request, res: Response) => {
  const parsed = resetPasswordSchema.safeParse(req.body ?? {});
  if (!parsed.success) return sendResetError(res, new ResetError("VALIDATION_ERROR"), "reset");
  const { token, new_password } = parsed.data;
  try {
    await resetPasswordWithToken(token, new_password, requestCtx(req));
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
    return res.status(204).send();
  } catch (error) {
    return sendResetError(res, error, "reset");
  }
};

/** Legacy POST /v1/auth/reset-password { token, password }. Same rules as /auth/reset; kept for older clients. */
export const resetPassword = async (req: Request, res: Response) => {
  const parsed = legacyResetPasswordSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(422).json({ success: false, code: "VALIDATION_ERROR", message: "Token and password are required" });
  }
  const { token, password } = parsed.data;
  try {
    await resetPasswordWithToken(token, password, requestCtx(req));
    return res.status(200).json({ success: true, message: "Password has been reset successfully" });
  } catch (error) {
    return sendResetError(res, error, "reset-password");
  }
};

export const updateMe = async (req: AuthRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  try {
    const { fullName, password, current_password } = (req.body ?? {}) as { fullName?: string; password?: string; current_password?: string };
    const { user, sessionsRevoked } = await updateCurrentUser(req.user.id, { fullName, password, currentPassword: current_password });
    // A password change signs out everywhere, this session included: the client must sign in again.
    if (sessionsRevoked) res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
    return res.status(200).json({ success: true, data: user, sessions_revoked: sessionsRevoked });
  } catch (error: any) {
    if (error instanceof PasswordPolicyError || error instanceof PasswordReusedError) {
      return res.status(error.status).json(error.toJSON());
    }
    const status = typeof error?.status === "number" ? error.status : 500;
    return res.status(status).json({
      success: false,
      ...(error?.code ? { code: error.code } : {}),
      message: status === 500 ? "Failed to update profile" : error.message,
    });
  }
};

