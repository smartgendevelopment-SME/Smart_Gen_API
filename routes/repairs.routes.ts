import { createRepair, deleteRepair, getRepairById, getRepairs, updateRepair, addNote } from "@/controllers/repair.controller";
import {
  handleCreateIntakeCustomer,
  handleCreateIntakeJob,
  handleDeleteIntakeJob,
  handleGetIntakeJob,
  handleGetIntakeMeta,
  handleUpdateIntakeJob,
} from "@/controllers/repairIntake.controller";
import { Router } from "express";
import { authorizeRoles } from "@/middlewares/auth.middleware";

const router = Router();

// Full 6-step New Job Intake CRUD routes (must be before /:id)
router.get("/intake/meta", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), handleGetIntakeMeta);
router.post("/intake/customers", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), handleCreateIntakeCustomer);
router.post("/intake", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), handleCreateIntakeJob);
router.get("/intake/:id", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), handleGetIntakeJob);
router.patch("/intake/:id", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"), handleUpdateIntakeJob);
router.delete("/intake/:id", authorizeRoles("ADMIN", "MANAGER"), handleDeleteIntakeJob);

router.get("/", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getRepairs);
router.get("/:id", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), getRepairById);
router.post("/", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), createRepair);
router.post("/:id/notes", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), addNote);
router.patch("/:id", authorizeRoles("ADMIN", "MANAGER", "TECHNICIAN"), updateRepair);
router.delete("/:id", authorizeRoles("ADMIN", "MANAGER"), deleteRepair);

export default router;