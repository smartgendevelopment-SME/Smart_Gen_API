import { Router } from "express";
import * as onboardingController from "@/controllers/onboarding.controller";
import { authenticate } from "@/middlewares/auth.middleware";
import { requirePlatformAdmin } from "@/middlewares/platformAdmin.middleware";

const router = Router();

// Every company's onboarding requests: signed-in platform operators only.
router.get("/requests", authenticate, requirePlatformAdmin, onboardingController.listRequests);
router.post("/request", onboardingController.requestRegistration);
router.post("/approve/:token", onboardingController.approveRegistration);
router.get("/status/:id", onboardingController.getStatus);
router.post("/resend/:id", onboardingController.resendAdminNotification);
router.post("/create-payment-intent", onboardingController.createPaymentIntent);
router.post("/create-payhere-params", onboardingController.createPayHereParams);
router.post("/finalize", onboardingController.finalizeRegistration);
router.post("/staff-request", onboardingController.registerStaff);
export default router;
