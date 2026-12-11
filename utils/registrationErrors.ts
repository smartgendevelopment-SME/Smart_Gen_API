/**
 * Error code catalogue for self-registration & email verification (BE-05).
 */
export const REGISTRATION_ERRORS = {
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, message: "Idempotency-Key header is required" },
  INVITE_REQUIRED: { status: 403, message: "An invitation is required to register with the Admin role" },
  EMAIL_NOT_VERIFIED: { status: 403, message: "Please verify your email address first" },
  USER_NOT_FOUND: { status: 404, message: "User not found" },
  EMAIL_EXISTS: { status: 409, message: "An account with this email already exists" },
  PHONE_EXISTS: { status: 409, message: "An account with this phone number already exists" },
  EMAIL_ALREADY_VERIFIED: { status: 409, message: "Email address is already verified" },
  CODE_EXPIRED: { status: 410, message: "Verification code has expired. Please request a new code." },
  VALIDATION_ERROR: { status: 422, message: "Some fields are invalid" },
  PASSWORD_POLICY: {
    status: 422,
    message: "Password does not meet security requirements",
  },
  CODE_INVALID: { status: 422, message: "Invalid verification code" },
  IDEMPOTENCY_KEY_MISMATCH: {
    status: 422,
    message: "This Idempotency-Key was already used with a different request body",
  },
  TOO_MANY_ATTEMPTS: {
    status: 429,
    message: "Too many failed attempts. Please request a new verification code.",
  },
  COOLDOWN_ACTIVE: {
    status: 429,
    message: "Please wait before requesting another verification code.",
  },
} as const;

export type RegistrationErrorCode = keyof typeof REGISTRATION_ERRORS;

export class RegistrationError extends Error {
  public readonly code: RegistrationErrorCode;
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(code: RegistrationErrorCode, details?: Record<string, unknown>) {
    super(REGISTRATION_ERRORS[code].message);
    this.code = code;
    this.status = REGISTRATION_ERRORS[code].status;
    this.details = details;
  }

  toJSON() {
    return { success: false, code: this.code, message: this.message, ...this.details };
  }
}
