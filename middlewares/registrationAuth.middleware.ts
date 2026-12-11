import type { NextFunction, Request, Response } from "express";
import { verifyRegistrationToken } from "@/utils/jwt.util";
import { RegistrationError } from "@/utils/registrationErrors";

export type RegistrationRequest = Request & { registrationUserId?: string };

/**
 * Accepts only a registration token (issued by /auth/sign-in to users who are not approved yet).
 * The user id always comes from the token, never from the request body.
 */
export function authenticateRegistration(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;

  try {
    if (!token) throw new Error("missing");
    (req as RegistrationRequest).registrationUserId = verifyRegistrationToken(token).sub;
    return next();
  } catch {
    const err = new RegistrationError("UNAUTHORIZED");
    return res.status(err.status).json(err.toJSON());
  }
}
