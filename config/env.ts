import { getEnv } from "@/utils/env.util";

/**
 * Base URL of the web app, used for every link we email (reset password, sign-in, payment...).
 * Validated at startup so a missing or relative value fails fast instead of sending broken links:
 * required and https in production; defaults to http://localhost:3000 elsewhere.
 */
function frontendUrl(): string {
  const isProd = process.env.NODE_ENV === "production";
  const raw = (process.env.FRONTEND_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) {
    if (isProd) throw new Error("FRONTEND_URL is required in production (base URL for links in emails)");
    return "http://localhost:3000";
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`FRONTEND_URL must be an absolute URL, got "${raw}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("FRONTEND_URL must be an http(s) URL");
  if (isProd && url.protocol !== "https:") throw new Error("FRONTEND_URL must use https in production");
  return raw;
}

export const env = {
  NODE_ENV: getEnv("NODE_ENV", { defaultValue: "development" }),

  PORT: getEnv<number>("PORT", {
    defaultValue: 3000,
    type: "number",
  }),

  LOG_LEVEL: getEnv("LOG_LEVEL", {
    defaultValue: "info",
  }),

  ENABLE_DOCS: getEnv<boolean>("ENABLE_DOCS", {
    defaultValue: true,
    type: "boolean",
  }),

  DATABASE_URL: getEnv("DATABASE_URL", {
    required: true,
  }),

  // ── JWT ──────────────────────────────────────────────
  ACCESS_TOKEN_SECRET: getEnv("ACCESS_TOKEN_SECRET", {
    required: true,
  }),

  REFRESH_TOKEN_SECRET: getEnv("REFRESH_TOKEN_SECRET", {
    required: true,
  }),

  ACCESS_TOKEN_EXPIRY: getEnv("ACCESS_TOKEN_EXPIRY", {
    defaultValue: "365d",
  }),

  REFRESH_TOKEN_EXPIRY: getEnv("REFRESH_TOKEN_EXPIRY", {
    defaultValue: "7d",
  }),

  /**
   * Key for hashing emails in login_attempts and auth_audit_logs. Separate from the JWT secret, so
   * rotating ACCESS_TOKEN_SECRET doesn't reset lockout counters or break audit correlation.
   * Falls back to ACCESS_TOKEN_SECRET when unset (same hashes as before).
   */
  EMAIL_HASH_SECRET: getEnv("EMAIL_HASH_SECRET", {
    defaultValue: "",
  }),

  FRONTEND_URL: frontendUrl(),

  JWT_ISSUER: getEnv("JWT_ISSUER", {
    defaultValue: "crezio-api",
  }),

  STAFF_REGISTRATION_SOURCE: getEnv("STAFF_REGISTRATION_SOURCE", {
    defaultValue: "staff-portal",
  }),
  
  STAFF_REGISTRATION_SECRET: getEnv("STAFF_REGISTRATION_SECRET", {
    defaultValue: "change-me-in-production",
  }),

  // ── Redis ──────────────────────────────────────────────
  REDIS_URL: getEnv("REDIS_URL", {
    defaultValue: "",
  }),

  REDIS_HOST: getEnv("REDIS_HOST", {
    defaultValue: "localhost",
  }),

  REDIS_PORT: getEnv<number>("REDIS_PORT", {
    defaultValue: 6379,
    type: "number",
  }),

  REDIS_USERNAME: getEnv("REDIS_USERNAME", {
    defaultValue: "default",
  }),

  REDIS_PASSWORD: getEnv("REDIS_PASSWORD", {
    defaultValue: "",
  }),

  /** Prepended to cache keys (e.g. `srm` → `srm:ff:tenant:<id>`). Empty = no prefix. */
  REDIS_PREFIX: getEnv("REDIS_PREFIX", {
    defaultValue: "",
  }),

  // ── Stripe ───────────────────────────────────────────
  STRIPE_SECRET_KEY: getEnv("STRIPE_SECRET_KEY", {
    required: true,
  }),

  STRIPE_WEBHOOK_SECRET: getEnv("STRIPE_WEBHOOK_SECRET", {
    required: true,
  }),

  // ── Text.lk SMS Gateway ──────────────────────────────
  TEXTLK_API_TOKEN: getEnv("TEXTLK_API_TOKEN", {
    defaultValue: "",
  }),

  TEXTLK_SENDER_ID: getEnv("TEXTLK_SENDER_ID", {
    defaultValue: "TrincoHW",
  }),

  TEXTLK_API_URL: getEnv("TEXTLK_API_URL", {
    defaultValue: "https://app.text.lk/api/v3/sms/send",
  }),
} as const;