import { Router } from "express";
import { authenticateRegistration } from "@/middlewares/registrationAuth.middleware";
import { requestStatus, submitRequest } from "@/controllers/registration.controller";
import { createAccount, resendCode, verifyEmail } from "@/controllers/register.controller";

const router = Router();

// BE-05: sign up and verify the email with a 6-digit code (public).
router.post("/account", createAccount);
router.post("/verify", verifyEmail);
router.post("/resend", resendCode);

// BE-07: uses the registration token from /auth/sign-in, not a normal access token.
router.post("/request", authenticateRegistration, submitRequest);
router.get("/status", authenticateRegistration, requestStatus);

export default router;
