import { Router } from "express";
import { authenticate } from "@/middlewares/auth.middleware";
import { approve, list, reject } from "@/controllers/adminRegistration.controller";

// Branch scoping is checked in the service against the caller's branch roles (BE-08).
const router = Router();

router.use(authenticate);
router.get("/", list);
router.post("/:id/approve", approve);
router.post("/:id/reject", reject);

export default router;
