import { Router } from "express";
import { authenticate } from "@/middlewares/auth.middleware";
import * as c from "@/controllers/adminSetup.controller";

/**
 * BE-13 admin setup and company configuration, mounted at /v1/admin.
 * authenticate is applied per route (not router.use) so the older public /v1/admin routes
 * mounted after this router keep working.
 */
const router = Router();
const owner = [authenticate, c.requireCompanyAdmin];
const admin = [authenticate, c.requireAdmin];

router.get("/setup", ...owner, c.getSetup);
router.post("/setup/dismiss", ...owner, c.postDismiss);
router.post("/setup/steps/:key/skip", ...owner, c.postSkipStep);

router.get("/company", ...owner, c.getCompanyProfile);
router.put("/company", ...owner, c.putCompany);
router.post("/company/logo", ...owner, c.postLogo);
router.get("/business-settings", ...owner, c.getSettings);
router.put("/business-settings", ...owner, c.putSettings);

router.get("/branches", ...admin, c.getBranches);
router.post("/branches", ...owner, c.postBranch);
router.patch("/branches/:id", ...admin, c.patchBranch);

router.get("/departments", ...admin, c.getDepartments);
router.post("/departments", ...owner, c.postDepartment);
router.patch("/departments/:id", ...owner, c.patchDepartment);
router.delete("/departments/:id", ...owner, c.removeDepartment);

router.get("/invitations", ...admin, c.getInvitations);
router.post("/invitations", ...admin, c.postInvitation);
router.delete("/invitations/:id", ...admin, c.deleteInvitation);
router.post("/invitations/:id/resend", ...admin, c.postResend);

export default router;

/** Public, token-based: /v1/invitations */
export const invitationsPublicRouter = Router();
invitationsPublicRouter.get("/:token", c.getInvitationByToken);
invitationsPublicRouter.post("/accept", c.postAccept);

/** Public, signature-based: /v1/files */
export const filesRouter = Router();
filesRouter.get("/:bucket/*objectPath", c.getSignedFile);

/** Signed-in users: /v1/me */
export const meRouter = Router();
meRouter.get("/branches", authenticate, c.getMyBranches);
