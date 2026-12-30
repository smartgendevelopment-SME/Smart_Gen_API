import { z } from "zod";

export const SELF_REGISTRATION_ROLES = ["ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK", "CUSTOMER"] as const;
export const PREFERRED_LANGUAGES = ["en", "si", "ta"] as const;

const PHONE_REGEX = /^\+?[0-9\s\-()]{7,20}$/;

export function getPasswordPolicyViolations(password: string): string[] {
  const violations: string[] = [];
  if (password.length < 8) violations.push("Password must be at least 8 characters long");
  if (password.length > 128) violations.push("Password must be at most 128 characters long");
  if (!/[A-Z]/.test(password)) violations.push("Password must include at least one uppercase letter");
  if (!/[a-z]/.test(password)) violations.push("Password must include at least one lowercase letter");
  if (!/[0-9]/.test(password)) violations.push("Password must include at least one number");
  if (!/[^A-Za-z0-9]/.test(password)) violations.push("Password must include at least one special character");
  return violations;
}

export const registerAccountSchema = z
  .object({
    full_name: z.string().trim().min(2, "Full name must be at least 2 characters").max(120).optional(),
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(120).optional(),
    email: z.string().trim().email("Invalid email address").transform((v) => v.toLowerCase()),
    phone: z
      .string()
      .trim()
      .regex(PHONE_REGEX, "Invalid phone number format")
      .transform((v) => v.replace(/\s+/g, " ")),
    password: z.string().min(1, "Password is required").max(128),
    role: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.enum(SELF_REGISTRATION_ROLES, { error: "Must be one of manager, technician, front_desk, customer, admin" })),
    language: z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.enum(PREFERRED_LANGUAGES))
      .default("en"),
  })
  .superRefine((data, ctx) => {
    if (!data.full_name && !data.name) {
      ctx.addIssue({
        code: "custom",
        path: ["full_name"],
        message: "full_name is required",
      });
    }
  })
  .transform((data) => ({
    full_name: (data.full_name ?? data.name)!,
    email: data.email,
    phone: data.phone,
    password: data.password,
    role: data.role,
    language: data.language,
  }));

export const verifyEmailSchema = z.object({
  user_id: z.string().trim().min(1, "user_id is required"),
  code: z.string().trim().regex(/^\d{6}$/, "code must be a 6-digit number"),
});

export const resendCodeSchema = z.object({
  user_id: z.string().trim().min(1, "user_id is required"),
});

export type RegisterAccountInput = z.infer<typeof registerAccountSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type ResendCodeInput = z.infer<typeof resendCodeSchema>;

export function zodFieldErrors(error: z.ZodError): Array<{ field: string; message: string }> {
  return error.issues.map((i) => ({
    field: i.path.length ? i.path.join(".") : ((i as any).keys?.join(", ") ?? "body"),
    message: i.message,
  }));
}
