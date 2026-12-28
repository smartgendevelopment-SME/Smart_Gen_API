import { Router } from "express";
import { authenticateRegistration } from "@/middlewares/registrationAuth.middleware";
import { requestStatus, submitRequest } from "@/controllers/registration.controller";
import { lookupCompanyByCode, listApprovers } from "@/controllers/publicRegister.controller";

// Uses the registration token from /auth/sign-in, not a normal access token.
const router = Router();

router.get("/company", lookupCompanyByCode);
router.get("/approvers", listApprovers);
router.post("/request", authenticateRegistration, submitRequest);
router.get("/status", authenticateRegistration, requestStatus);

export default router;
