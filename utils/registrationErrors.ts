/**
 * Error code catalogue for self-registration, email verification (BE-05), and registration requests (BE-07).
 * The FE switches on `code`, never on `message`.
 */
export const REGISTRATION_ERRORS = {
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, message: "Idempotency-Key header is required" },
  UNAUTHORIZED: { status: 401, message: "Registration token missing, invalid or expired" },
  FORBIDDEN: { status: 403, message: "You cannot submit a request for another user" },
  ACCOUNT_DISABLED: { status: 403, message: "Your account has been disabled" },
  EMAIL_NOT_VERIFIED: { status: 403, message: "Please verify your email address first" },
  INVITE_REQUIRED: { status: 403, message: "An invitation is required to request the Admin role" },
  INVITE_INVALID: { status: 403, message: "Invitation is invalid, expired or already used" },
  REGISTRATION_CLOSED: { status: 403, message: "This branch is not accepting registrations" },
  USER_NOT_FOUND: { status: 404, message: "User not found" },
  BRANCH_NOT_FOUND: { status: 404, message: "Branch not found for this company" },
  EMAIL_EXISTS: { status: 409, message: "An account with this email already exists" },
  PHONE_EXISTS: { status: 409, message: "An account with this phone number already exists" },
  EMAIL_ALREADY_VERIFIED: { status: 409, message: "Email address is already verified" },
  REQUEST_EXISTS: { status: 409, message: "You already have a pending or approved registration request" },
  CODE_EXPIRED: { status: 410, message: "Verification code has expired. Please request a new code." },
  // BE-08 admin review
  NOT_BRANCH_ADMIN: { status: 403, message: "You are not an admin of this branch" },
  ADMIN_ROLE_NOT_ALLOWED: {
    status: 403,
    message: "Only the company owner can grant the admin role, unless the request came with an admin invitation",
  },
  REQUEST_NOT_FOUND: { status: 404, message: "Registration request not found" },
  INVALID_STATE: { status: 409, message: "Only pending requests can be approved or rejected" },
  APPLICANT_NOT_PENDING: { status: 409, message: "The applicant's account is no longer pending (for example, it was disabled)" },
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
