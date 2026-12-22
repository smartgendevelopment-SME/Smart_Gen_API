import { signInIpRateLimiter } from "@/middlewares/rateLimit.middleware";
import { authenticate } from "@/middlewares/auth.middleware";
import { requireAllowedOriginForCookie } from "@/middlewares/originCheck.middleware";
import { createInitialAdmin, signIn, validateReset, resetPasswordV2, login, logout, me, refresh, forgotPassword, resetPassword, updateMe, REFRESH_COOKIE } from "@/controllers/auth.controller";
import { Router } from "express";

const router = Router();
const cookieOrigin = requireAllowedOriginForCookie(REFRESH_COOKIE);

router.post("/sign-in", signInIpRateLimiter, signIn);
// Legacy: same checks as /sign-in (lockout, account state, audit, IP limit), old response shape.
router.post("/login", signInIpRateLimiter, login);
router.post("/refresh", cookieOrigin, refresh);
router.post("/logout", cookieOrigin, logout);
router.get("/me", authenticate, me);
router.patch("/me", authenticate, updateMe);
router.post("/init-admin", createInitialAdmin);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword); // legacy
router.get("/reset/validate", validateReset);
router.post("/reset", resetPasswordV2);

export default router;
