import { Router } from "express";
import { createAccount, resendCode, verifyEmail } from "@/controllers/register.controller";
import { authenticateRegistration } from "@/middlewares/registrationAuth.middleware";
import { requestStatus, submitRequest } from "@/controllers/registration.controller";

const router = Router();

// BE-05: Public account registration & email verification
router.post("/account", createAccount);
router.post("/verify", verifyEmail);
router.post("/resend", resendCode);

// BE-07: Uses the registration token from /auth/sign-in, not a normal access token.
router.post("/request", authenticateRegistration, submitRequest);
router.get("/status", authenticateRegistration, requestStatus);

export default router;
