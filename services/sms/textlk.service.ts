import { env } from "@/config/env";
import { logger } from "@/config/logger.config";

export interface SmsSendResult {
  sent: boolean;
  recipient?: string;
  reason?: string;
  response?: unknown;
}

/**
 * Formats Sri Lankan mobile numbers into Text.lk's required `94XXXXXXXXX` format.
 * Examples:
 *  - "0771234567"      -> "94771234567"
 *  - "+94 77 123 4567" -> "94771234567"
 *  - "94771234567"     -> "94771234567"
 *  - "771234567"       -> "94771234567"
 */
export function formatSriLankaPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (!digits) return null;

  if (digits.startsWith("94") && digits.length === 11) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `94${digits.slice(1)}`;
  if (digits.length === 9 && digits.startsWith("7")) return `94${digits}`;

  // Fallback for already-prefixed international numbers (e.g. 10-15 digits)
  if (digits.length >= 10 && digits.length <= 15) return digits;
  return null;
}

export function isTextLkConfigured(): boolean {
  return Boolean(env.TEXTLK_API_TOKEN && env.TEXTLK_API_TOKEN.trim().length > 0);
}

/**
 * Sends a plain SMS via Text.lk API v3.
 * Never throws: logs failures and returns `{ sent: false, reason }` so auth flows stay resilient.
 */
export async function sendTextLkSms(phone: string | null | undefined, message: string): Promise<SmsSendResult> {
  if (!isTextLkConfigured()) {
    logger.warn("[TextLK] TEXTLK_API_TOKEN is not configured; skipping SMS.");
    return { sent: false, reason: "NOT_CONFIGURED" };
  }

  const recipient = formatSriLankaPhone(phone);
  if (!recipient) {
    logger.warn({ rawPhone: phone }, "[TextLK] Invalid or missing recipient phone number; skipping SMS.");
    return { sent: false, reason: "INVALID_PHONE" };
  }

  const senderId = env.TEXTLK_SENDER_ID || "TrincoHW";
  const url = env.TEXTLK_API_URL || "https://app.text.lk/api/v3/sms/send";

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TEXTLK_API_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        recipient,
        sender_id: senderId,
        type: "plain",
        message,
      }),
    });

    const body = await res.json().catch(() => null);
    if (!res.ok || (body && body.status === "error")) {
      logger.warn(
        { status: res.status, recipient, senderId, body },
        "[TextLK] Failed to send SMS",
      );
      return { sent: false, recipient, reason: body?.message || `HTTP_${res.status}`, response: body };
    }

    logger.info({ recipient, senderId }, "[TextLK] SMS sent successfully");
    return { sent: true, recipient, response: body };
  } catch (err: any) {
    logger.error({ err: err?.message, recipient }, "[TextLK] Network error sending SMS");
    return { sent: false, recipient, reason: err?.message || "NETWORK_ERROR" };
  }
}

// ───────────────────────── Standard SmartGen Auth Templates ─────────────────────────

export async function sendVerificationOtpSms(
  phone: string | null | undefined,
  opts: { name?: string; otp: string; expiresInMinutes?: number },
): Promise<SmsSendResult> {
  const mins = opts.expiresInMinutes ?? 10;
  const greeting = opts.name ? `Hi ${opts.name}, ` : "";
  const message = `${greeting}your SmartGen verification code is ${opts.otp}. It expires in ${mins} minutes. Do not share this code with anyone.`;
  return sendTextLkSms(phone, message);
}

export async function sendPasswordResetSms(
  phone: string | null | undefined,
  opts: { name?: string; resetUrl: string; expiresInMinutes?: number },
): Promise<SmsSendResult> {
  const mins = opts.expiresInMinutes ?? 30;
  const greeting = opts.name ? `Hi ${opts.name}, ` : "";
  const message = `${greeting}reset your SmartGen password using this link (valid for ${mins} mins): ${opts.resetUrl} . Ignore if you did not request this.`;
  return sendTextLkSms(phone, message);
}

export async function sendPasswordChangedSms(
  phone: string | null | undefined,
  opts: { name?: string },
): Promise<SmsSendResult> {
  const greeting = opts.name ? `Hi ${opts.name}, ` : "";
  const message = `${greeting}your SmartGen password was just changed and you were signed out on all devices. If this wasn't you, reset it immediately or contact your admin.`;
  return sendTextLkSms(phone, message);
}

export async function sendRegistrationResultSms(
  phone: string | null | undefined,
  opts:
    | { name?: string; approved: true; role: string; branchName: string }
    | { name?: string; approved: false; reason: string; branchName: string },
): Promise<SmsSendResult> {
  const greeting = opts.name ? `Hi ${opts.name}, ` : "";
  const message = opts.approved
    ? `${greeting}your SmartGen account for ${opts.branchName} is approved as ${opts.role}. Sign in at ${env.FRONTEND_URL}/login`
    : `${greeting}your SmartGen request for ${opts.branchName} was not approved. Reason: ${opts.reason}.`;
  return sendTextLkSms(phone, message);
}

export async function sendAdminNewRequestSms(
  phone: string | null | undefined,
  opts: { requesterName: string; role: string; branchName: string },
): Promise<SmsSendResult> {
  const message = `SmartGen: New ${opts.role} access request from ${opts.requesterName} for ${opts.branchName}. Review at ${env.FRONTEND_URL}/admin/users`;
  return sendTextLkSms(phone, message);
}
