import type { NextFunction, Request, Response } from "express";
import { issuedBeforeCutoff, verifyRegistrationToken } from "@/utils/jwt.util";
import { RegistrationError } from "@/utils/registrationErrors";
import { prisma } from "@/db/prisma";

export type RegistrationRequest = Request & { registrationUserId?: string };

/**
 * Accepts only a registration token (issued by /auth/sign-in to users who are not approved yet).
 * The user id always comes from the token, never from the request body.
 * Like access tokens, it stops working after "sign out everywhere" (password reset or change).
 */
export async function authenticateRegistration(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;

  let claims: ReturnType<typeof verifyRegistrationToken>;
  try {
    if (!token) throw new Error("missing");
    claims = verifyRegistrationToken(token);
  } catch {
    const err = new RegistrationError("UNAUTHORIZED");
    return res.status(err.status).json(err.toJSON());
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { sessionsValidAfter: true } });
    if (!user || issuedBeforeCutoff(claims, user.sessionsValidAfter)) {
      const err = new RegistrationError("UNAUTHORIZED");
      return res.status(err.status).json(err.toJSON());
    }
  } catch (error) {
    return next(error);
  }

  (req as RegistrationRequest).registrationUserId = claims.sub;
  return next();
}
