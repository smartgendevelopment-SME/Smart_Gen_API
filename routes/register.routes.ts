import { Router } from "express";
import { createAccount, resendCode, verifyEmail } from "@/controllers/register.controller";
import { authenticateRegistration } from "@/middlewares/registrationAuth.middleware";
import { requestStatus, submitRequest } from "@/controllers/registration.controller";
import {
  registerAccountRateLimiter,
  registerResendRateLimiter,
  registerVerifyRateLimiter,
} from "@/middlewares/rateLimit.middleware";
import { lookupCompanyByCode, listApprovers } from "@/controllers/publicRegister.controller";

const router = Router();

// BE-05: Public account registration & email verification
router.post("/account", registerAccountRateLimiter, createAccount);
router.post("/verify", registerVerifyRateLimiter, verifyEmail);
router.post("/resend", registerResendRateLimiter, resendCode);

// Public company & approver lookup
router.get("/company", lookupCompanyByCode);
router.get("/approvers", listApprovers);

// BE-07: Uses the registration token from /auth/sign-in, not a normal access token.
router.post("/request", authenticateRegistration, submitRequest);
router.get("/status", authenticateRegistration, requestStatus);

export default router;