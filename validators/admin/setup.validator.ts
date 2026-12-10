import { z } from "zod";
import { PREFERRED_LANGUAGES, REQUESTABLE_ROLES } from "@/validators/auth/registration.validator";

/** Optional text: trimmed, empty -> null. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

/** The updated_at the client last saw (optimistic locking). */
const updatedAt = z.iso.datetime({ offset: true, error: "Send the updated_at you last received (ISO 8601)" });

const TIN_REGEX = /^[0-9A-Za-z-]{5,20}$/;
const PHONE_REGEX = /^\+?[0-9 ()-]{7,20}$/;

export const companySchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    address: optionalText(300),
    phone: z.string().trim().regex(PHONE_REGEX, "7-20 digits, may start with +").nullish().transform((v) => v ?? null),
    tin: z.string().trim().regex(TIN_REGEX, "5-20 letters, digits or hyphens").nullish().or(z.literal("")).transform((v) => v || null),
    vat_registered: z.boolean().default(false),
    updated_at: updatedAt,
  })
  .strict();
export type CompanyInput = z.infer<typeof companySchema>;

// Intl.supportedValuesOf is in Node 18+, but not in the ES2020 lib this project compiles against.
const TIMEZONES = new Set<string>((Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone"));

export const businessSettingsSchema = z
  .object({
    vat_rate: z.number().min(0).max(100).multipleOf(0.01),
    invoice_numbering: z.enum(["per_branch", "company"]),
    invoice_prefix: z.string().trim().regex(/^[A-Za-z0-9-]{1,10}$/, "1-10 letters, digits or hyphens").transform((v) => v.toUpperCase()),
    next_invoice_no: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
    currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "3-letter ISO code").transform((v) => v.toUpperCase()).default("LKR"),
    default_language: z.enum(PREFERRED_LANGUAGES).default("en"),
    timezone: z.string().trim().refine((tz) => TIMEZONES.has(tz), "Unknown time zone").default("Asia/Colombo"),
    /** Required when settings already exist; omit on the first save. */
    updated_at: updatedAt.optional(),
  })
  .strict();
export type BusinessSettingsInput = z.infer<typeof businessSettingsSchema>;

const branchCode = z.string().trim().transform((v) => v.toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{2,10}$/, "2-10 letters or digits"));
const invoiceCode = z.string().trim().transform((v) => v.toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{1,6}$/, "1-6 letters or digits"));

export const createBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    code: branchCode,
    invoice_code: invoiceCode,
    address: optionalText(300),
    phone: z.string().trim().regex(PHONE_REGEX, "7-20 digits, may start with +").nullish().transform((v) => v ?? null),
  })
  .strict();
export type CreateBranchInput = z.infer<typeof createBranchSchema>;

export const updateBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    code: branchCode.optional(),
    invoice_code: invoiceCode.optional(),
    address: optionalText(300).optional(),
    phone: z.string().trim().regex(PHONE_REGEX, "7-20 digits, may start with +").nullish().transform((v) => v ?? null).optional(),
    status: z.enum(["active", "inactive"]).optional(),
    updated_at: updatedAt,
  })
  .strict();
export type UpdateBranchInput = z.infer<typeof updateBranchSchema>;

export const listStatusQuery = z.object({ status: z.enum(["active", "inactive", "all"]).default("active") });

const departmentKey = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_]{0,39}$/, "lower-case letters, digits or _");

export const createDepartmentSchema = z
  .object({ name: z.string().trim().min(2).max(60), key: departmentKey.optional() })
  .strict();
export const updateDepartmentSchema = z
  .object({ name: z.string().trim().min(2).max(60).optional(), status: z.enum(["active", "inactive"]).optional(), updated_at: updatedAt })
  .strict();

export const skipStepParams = z.object({ key: z.string() });

export const createInvitationSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254).pipe(z.email("Must be a valid email address")),
    role: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.enum(REQUESTABLE_ROLES, { error: "Must be one of admin, manager, technician, front_desk" })),
    branch_id: z.string().trim().min(1),
    department_id: z.string().trim().min(1).nullish().transform((v) => v ?? null),
  })
  .strict();
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;

export const listInvitationsQuery = z.object({
  status: z.enum(["pending", "accepted", "revoked", "expired", "all"]).default("pending"),
  branch_id: z.string().trim().min(1).optional(),
});

export const acceptInvitationSchema = z
  .object({
    token: z.string().trim().min(20).max(200),
    full_name: z.string().trim().min(2).max(120),
    password: z.string().min(1).max(200),
    phone: z.string().trim().regex(PHONE_REGEX, "7-20 digits, may start with +").nullish().transform((v) => v ?? null),
  })
  .strict();
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
