import { Router } from "express";
import { apiRateLimiter } from "@/middlewares/rateLimit.middleware";
import { authenticate } from "@/middlewares/auth.middleware";
import authRouter from "@/routes/auth.routes";
import registerRouter from "@/routes/register.routes";
import usersRouter from "@/routes/users.routes";
import shopsRouter from "@/routes/shops.routes";
import repairsRouter from "@/routes/repairs.routes";
import devicesRouter from "@/routes/devices.routes";
import staffRouter from "@/routes/staff.routes";
import inventoryRouter from "@/routes/inventory.routes";
import settingsRouter from "@/routes/settings.routes";
import paymentRouter from "@/routes/payment.routes";
import subscriptionRouter from "@/routes/subscription.routes";
import onboardingRouter from "@/routes/onboarding.routes";
import customersRouter from "@/routes/customers.routes";
import dashboardRouter from "@/routes/dashboard.routes";
import reportsRouter from "@/routes/reports.routes";
import adminRouter from "@/routes/admin.routes";
import invoicesRouter from "@/routes/invoices.routes";
import appointmentsRouter from "@/routes/appointments.routes";
import {
  verifyEmail,
  generateShopIds,
  registerShop,
  sendVerification as sendShopVerification,
} from "@/controllers/shop.controller";
import taskRouter from "@/routes/task.routes";
import adminRegistrationsRouter from "@/routes/adminRegistrations.routes";
import adminSetupRouter, { filesRouter, invitationsPublicRouter, meRouter } from "@/routes/adminSetup.routes";
import adminDashboardRouter, { notificationsRouter, searchRouter } from "@/routes/adminDashboard.routes";
import auditLogRouter from "@/routes/auditLog.routes";
import companiesRouter from "@/routes/companies.routes";

const router = Router();

router.use(apiRateLimiter);

router.get("/health", (_req, res) => {
  res.status(200).json({ success: true, status: "UP", timestamp: new Date().toISOString() });
});

// Public routes
router.use("/v1/auth", authRouter);
router.use("/v1/register", registerRouter); // registration token, not access token
router.use("/v1/companies", companiesRouter); // BE-06 public company and branch lookup
router.get("/v1/users/verify-email", verifyEmail);
router.use("/v1/onboarding", onboardingRouter);
// Must come before /v1/admin: that router is public, this one requires a branch admin.
router.use("/v1/admin/registrations", adminRegistrationsRouter);
// BE-13: authenticates per route, so the public /v1/admin routes below still match.
router.use("/v1/admin/dashboard", adminDashboardRouter);
router.use("/v1/admin/audit-logs", auditLogRouter); // BE-10
router.use("/v1/admin", adminSetupRouter);
router.use("/v1/invitations", invitationsPublicRouter); // invitation token, no access token
router.use("/v1/files", filesRouter); // signed URL, no access token
router.use("/v1/me", meRouter);
router.use("/v1/search", searchRouter);
router.use("/v1/notifications", notificationsRouter);
router.use("/v1/admin", adminRouter);

// Public Shop Onboarding Routes
router.post("/v1/shops/generate-ids", generateShopIds);
router.post("/v1/shops/register", registerShop);
router.post("/v1/shops/send-verification", sendShopVerification);

// Public Payment & Subscription webhooks (must be before authenticate)
router.use("/v1/payment", paymentRouter);
router.use("/v1/subscription", subscriptionRouter);
router.use("/v1/staff", staffRouter);

// Protected routes (authentication required)
router.use(authenticate);
router.use("/v1/users", usersRouter);
router.use("/v1/shops", shopsRouter);
router.use("/v1/repairs", repairsRouter);
router.use("/v1/devices", devicesRouter);
router.use("/v1/customers", customersRouter);
router.use("/v1/inventory", inventoryRouter);
router.use("/v1/settings", settingsRouter);
router.use("/v1/dashboard", dashboardRouter);
router.use("/v1/invoices", invoicesRouter);
router.use("/v1/appointments", appointmentsRouter);
router.use("/v1/reports", reportsRouter);

router.use("/v1/tasks", taskRouter);

export default router;