/**
 * Error code catalogue for the admin setup / company configuration API (BE-13).
 * The FE switches on `code`, never on `message`.
 */
export const ADMIN_ERRORS = {
  NOT_COMPANY_ADMIN: { status: 403, message: "Only a company admin can do this" },
  NOT_BRANCH_ADMIN: { status: 403, message: "You are not an admin of this branch" },
  FILE_TOO_LARGE: { status: 413, message: "The file is larger than 2 MB" },
  UNSUPPORTED_TYPE: { status: 415, message: "Only PNG, JPEG or WebP images are accepted" },
  FILE_REQUIRED: { status: 422, message: "Attach the image as the 'logo' field" },
  VALIDATION_ERROR: { status: 422, message: "Some fields are invalid" },
  TIN_REQUIRED: { status: 422, message: "A TIN is required for a VAT-registered company" },
  STEP_NOT_SKIPPABLE: { status: 422, message: "Only the team step can be skipped" },
  PASSWORD_POLICY: { status: 422, message: "Password does not meet the requirements" },
  STALE_UPDATE: { status: 409, message: "This record was changed by someone else. Reload and try again." },
  BRANCH_CODE_TAKEN: { status: 409, message: "Another branch of this company already uses this code" },
  INVOICE_CODE_TAKEN: { status: 409, message: "Another branch of this company already uses this invoice code" },
  BRANCH_IN_USE: { status: 409, message: "This branch still has open jobs" },
  LAST_ACTIVE_BRANCH: { status: 409, message: "A company needs at least one active branch" },
  DEPARTMENT_EXISTS: { status: 409, message: "A department with this key already exists" },
  DEPARTMENT_IN_USE: { status: 409, message: "This department still has members or open invitations" },
  INVITE_EXISTS: { status: 409, message: "There is already an open invitation for this email and branch" },
  INVITE_NOT_OPEN: { status: 409, message: "This invitation was already accepted or revoked" },
  USER_EXISTS: { status: 409, message: "An account with this email already exists" },
  BRANCH_NOT_FOUND: { status: 404, message: "Branch not found" },
  DEPARTMENT_NOT_FOUND: { status: 404, message: "Department not found" },
  INVITE_NOT_FOUND: { status: 404, message: "Invitation not found" },
  INVITE_INVALID: { status: 410, message: "This invitation link is invalid, expired or already used" },
  INVITE_LIMIT_REACHED: { status: 429, message: "Daily invitation limit reached (50 per company)" },
  NOTIFICATION_NOT_FOUND: { status: 404, message: "Notification not found" },
  RATE_LIMITED: { status: 429, message: "Too many requests, try again in a minute" },
} as const;

export type AdminErrorCode = keyof typeof ADMIN_ERRORS;

export class AdminError extends Error {
  public readonly code: AdminErrorCode;
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(code: AdminErrorCode, details?: Record<string, unknown>) {
    super(ADMIN_ERRORS[code].message);
    this.code = code;
    this.status = ADMIN_ERRORS[code].status;
    this.details = details;
  }

  toJSON() {
    return { success: false, code: this.code, message: this.message, ...this.details };
  }
}
