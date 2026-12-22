/**
 * Error code catalogue for sign-in (BE-02). The FE switches on `code`, never on `message`.
 * INVALID_CREDENTIALS is deliberately used for both unknown email and wrong password.
 */
export const AUTH_ERRORS = {
  VALIDATION_ERROR: { status: 422, message: "email and password are required" },
  INVALID_CREDENTIALS: { status: 401, message: "Invalid email or password" },
  REGISTRATION_INCOMPLETE: { status: 403, message: "Please complete your registration request" },
  ACCOUNT_PENDING: { status: 403, message: "Your account is awaiting approval" },
  ACCOUNT_REJECTED: { status: 403, message: "Your account request was not approved" },
  ACCOUNT_DISABLED: { status: 403, message: "Your account has been disabled. Contact your administrator." },
  EMAIL_NOT_VERIFIED: { status: 403, message: "Please verify your email address before signing in" },
  ORIGIN_NOT_ALLOWED: { status: 403, message: "Request origin is not allowed" },
  TOO_MANY_ATTEMPTS: { status: 429, message: "Too many failed sign-in attempts. Please try again later." },
  TOO_MANY_REQUESTS: { status: 429, message: "Too many requests, please try again later." },
} as const;

export type AuthErrorCode = keyof typeof AUTH_ERRORS;

export class AuthError extends Error {
  public readonly code: AuthErrorCode;
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(code: AuthErrorCode, details?: Record<string, unknown>) {
    super(AUTH_ERRORS[code].message);
    this.code = code;
    this.status = AUTH_ERRORS[code].status;
    this.details = details;
  }

  toJSON() {
    return { success: false, code: this.code, message: this.message, ...this.details };
  }
}
