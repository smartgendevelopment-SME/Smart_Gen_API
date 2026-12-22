import { z } from "zod";

export const signInSchema = z.object({
  // Format is not validated here: a malformed email must get the same 401 as an unknown one.
  email: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1024),
  remember_me: z.boolean().optional().default(false),
});

export type SignInInput = z.infer<typeof signInSchema>;

/** GET /auth/reset/validate?token= — a reset token is 43 base64url characters; anything else is just "expired". */
export const resetValidateQuerySchema = z.object({ token: z.string().max(512).optional().default("") });

/** POST /auth/reset { token, new_password } (BE-04). The password policy is checked by the service. */
export const resetPasswordSchema = z.object({
  token: z.string().min(1).max(512),
  new_password: z.string().min(1).max(1024),
});

/** Legacy POST /auth/reset-password { token, password }. */
export const legacyResetPasswordSchema = z.object({
  token: z.string().min(1).max(512),
  password: z.string().min(1).max(1024),
});
