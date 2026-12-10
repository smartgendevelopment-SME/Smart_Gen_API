import { z } from "zod";

export const signInSchema = z.object({
  // Format is not validated here: a malformed email must get the same 401 as an unknown one.
  email: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1024),
  remember_me: z.boolean().optional().default(false),
});

export type SignInInput = z.infer<typeof signInSchema>;
