/**
 * Server-side password policy (BE-04). This is the source of truth; the FE (FE-04) mirrors these rules.
 * Rule keys are returned to the client in `failed_rules`, so keep them stable.
 */
export const PASSWORD_RULES = [
  { key: "min_length", message: "At least 8 characters", test: (p: string) => p.length >= 8 },
  // bcrypt ignores everything after 72 bytes, so longer passwords would be silently truncated.
  { key: "max_length", message: "At most 72 bytes", test: (p: string) => Buffer.byteLength(p, "utf8") <= 72 },
  { key: "uppercase", message: "At least one uppercase letter (A-Z)", test: (p: string) => /[A-Z]/.test(p) },
  { key: "lowercase", message: "At least one lowercase letter (a-z)", test: (p: string) => /[a-z]/.test(p) },
  { key: "number", message: "At least one number (0-9)", test: (p: string) => /[0-9]/.test(p) },
  { key: "special", message: "At least one special character", test: (p: string) => /[^A-Za-z0-9]/.test(p) },
] as const;

export type PasswordRuleKey = (typeof PASSWORD_RULES)[number]["key"];

/** Returns the keys of every rule the password breaks (empty when it complies). */
export function checkPasswordPolicy(password: string): PasswordRuleKey[] {
  return PASSWORD_RULES.filter((r) => !r.test(password)).map((r) => r.key);
}

/** How many previous passwords may not be reused (the current one plus the last N-1 in history). */
export const PASSWORD_HISTORY_DEPTH = 5;
