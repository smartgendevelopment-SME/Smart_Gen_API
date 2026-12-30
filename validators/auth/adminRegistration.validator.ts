import { z } from "zod";
import { REQUESTABLE_ROLES } from "@/validators/auth/registration.validator";

const roleKey = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.enum(REQUESTABLE_ROLES, { error: "Must be one of admin, manager, technician, front_desk" }));

export const listRegistrationsQuery = z.object({
  branch_id: z.string().trim().min(1).optional(),
  status: z.enum(["pending", "approved", "rejected", "all"]).default("pending"),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});

export const approveRegistrationBody = z
  .object({ role_key: roleKey.optional() })
  .strict();

export const rejectRegistrationBody = z
  .object({
    reason: z
      .string({ error: "Reason is required" })
      .trim()
      .min(5, "Reason must be 5-200 characters")
      .max(200, "Reason must be 5-200 characters"),
  })
  .strict();
