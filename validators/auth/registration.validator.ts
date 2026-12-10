import { z } from "zod";

/** Roles a user may request. CUSTOMER is not a staff role. ADMIN additionally needs an invitation. */
export const REQUESTABLE_ROLES = ["ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"] as const;
export const PREFERRED_LANGUAGES = ["en", "si", "ta"] as const;
/** 2–20 characters: letters, digits and hyphens, starting with a letter or digit (e.g. EMP-0042). */
export const EMPLOYEE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9-]{1,19}$/;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const registrationRequestSchema = z
  .object({
    user_id: z.string().trim().min(1).nullish(),
    role: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.enum(REQUESTABLE_ROLES, { error: "Must be one of admin, manager, technician, front_desk" })),
    company_id: z.string().trim().min(1),
    branch_id: z.string().trim().min(1),
    job_title: z.string().trim().min(1).max(60),
    employee_id: z
      .string()
      .trim()
      .regex(EMPLOYEE_ID_REGEX, "2-20 letters, digits or hyphens")
      .nullish()
      .transform((v) => v ?? null),
    approver: z.string().trim().min(1).nullish().transform((v) => v ?? null),
    note_to_admin: optionalText(200),
    preferred_language: z.enum(PREFERRED_LANGUAGES).default("en"),
    pos_enabled: z.boolean().default(false),
    invite_token: z.string().trim().min(1).nullish().transform((v) => v ?? null),
  })
  // Unknown fields (e.g. "status", "is_approved") are rejected, so a client can't smuggle
  // extra state into the request.
  .strict()
  .superRefine((data, ctx) => {
    if (data.pos_enabled && data.role !== "FRONT_DESK") {
      ctx.addIssue({ code: "custom", path: ["pos_enabled"], message: "Only allowed for the front_desk role" });
    }
  });

export type RegistrationRequestInput = z.infer<typeof registrationRequestSchema>;

export function zodFieldErrors(error: z.ZodError): Array<{ field: string; message: string }> {
  return error.issues.map((i) => ({
    field: i.path.length ? i.path.join(".") : ((i as any).keys?.join(", ") ?? "body"),
    message: i.message,
  }));
}
