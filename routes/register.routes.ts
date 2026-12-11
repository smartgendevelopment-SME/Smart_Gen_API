import { Router } from "express";
import { createAccount, resendCode, verifyEmail } from "@/controllers/register.controller";

const router = Router();

router.post("/account", createAccount);
router.post("/verify", verifyEmail);
router.post("/resend", resendCode);

export default router;
