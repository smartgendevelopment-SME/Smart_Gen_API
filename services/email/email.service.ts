import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { transporter } from "@/config/email.config";
import { logger } from "@/config/logger.config";
import { env } from "@/config/env";
import {
  isTextLkConfigured,
  sendAdminNewRequestSms,
  sendPasswordChangedSms,
  sendPasswordResetSms,
  sendRegistrationResultSms,
} from "@/services/sms/textlk.service";

async function lookupUserPhone(userId: string): Promise<string | null> {
  try {
    const user = await runAsSystem(() =>
      prisma.user.findUnique({ where: { id: userId }, select: { phone: true } }),
    );
    return user?.phone ?? null;
  } catch {
    return null;
  }
}

/**
 * BE-09: EmailLog is service-role only (no RLS access for app users), so log writes run as system.
 * The query is awaited inside the callback because Prisma queries are lazy: they must
 * start while the system context is still active.
 */
const emailLog = {
  create: (args: Parameters<typeof prisma.emailLog.create>[0]) =>
    runAsSystem(async () => await prisma.emailLog.create(args)),
};

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const BRAND_COLOR = "#4F46E5";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────────────────── HTML helpers ─────────────────────────

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Every value that comes from a user or the database must go through this. */
const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);

const layout = (body: string) => `
  <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px; color: #374151; font-size: 16px; line-height: 1.5;">
    ${body}
  </div>`;

const heading = (text: string) => `<h2 style="color: ${BRAND_COLOR}; margin-bottom: 24px;">${text}</h2>`;

const button = (url: string, label: string) => `
  <div style="margin: 32px 0;">
    <a href="${escapeHtml(url)}" style="background-color: ${BRAND_COLOR}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">${label}</a>
  </div>`;

// ───────────────────────── Delivery ─────────────────────────

interface Mail {
  to: string;
  subject: string;
  html: string;
  headers?: Record<string, string>;
}

/** Pass this to record the outcome in email_logs. */
interface LogTarget {
  userId: string;
  type: string;
}

/**
 * Writes the email_logs row. Never throws: a failing insert must not count as a
 * failed send and trigger the same email again.
 */
async function logEmail(data: LogTarget & { email: string; status: "SENT" | "FAILED"; attempts: number; error?: string }) {
  try {
    await emailLog.create({ data });
  } catch (error: any) {
    logger.warn({ err: error?.message, type: data.type }, "[Email] could not write email log");
  }
}

/** SMTP 5xx replies are permanent (bad address, bad credentials), so retrying cannot help. */
const isPermanentError = (error: any) => Number(error?.responseCode) >= 500;

/** Sends with retries, logs the outcome, and throws the last error if it cannot be sent. */
async function deliver(mail: Mail, log?: LogTarget): Promise<void> {
  let lastError: any;
  let attempts = 0;

  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({ from: process.env.SMTP_FROM, ...mail });
      if (log) await logEmail({ ...log, email: mail.to, status: "SENT", attempts });
      return;
    } catch (error: any) {
      lastError = error;
      logger.warn({ err: error?.message, type: log?.type, attempts }, "[Email] send attempt failed");
      if (isPermanentError(error)) break;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS * attempts);
    }
  }

  if (log) {
    const error = String(lastError?.message ?? lastError).slice(0, 500);
    await logEmail({ ...log, email: mail.to, status: "FAILED", attempts, error });
  }
  throw lastError;
}

/** Links carry secret tokens, so they are only printed in local development. */
function printDevLink(label: string, to: string, url: string) {
  if (process.env.NODE_ENV !== "development") return;
  console.log(`\n[DEV] ${label}\nTo: ${to}\nLink: ${url}\n`);
}

// ───────────────────────── Emails ─────────────────────────

export const sendVerificationEmail = async (userId: string, email: string, token: string) => {
  const url = `${process.env.APP_URL}/api/users/verify-email?token=${encodeURIComponent(token)}`;
  printDevLink("Email verification", email, url);

  await deliver(
    {
      to: email,
      subject: "Verify your email - SRM",
      html: layout(`
        ${heading("Welcome to SRM!")}
        <p>Thank you for registering. Please verify your email address to activate your account.</p>
        ${button(url, "Verify Email Address")}
      `),
    },
    { userId, type: "verification" },
  );
};

/**
 * BE-03 RESET_PASSWORD email. `language` is passed through for the BE-11 template
 * system; until then the body is English. The reset link is never printed or logged.
 */
export const sendPasswordResetEmail = async (
  userId: string,
  email: string,
  resetUrl: string,
  opts: { name: string; language: string; expiresInMinutes: number },
) => {
  if (isTextLkConfigured()) {
    const phone = await lookupUserPhone(userId);
    const sms = await sendPasswordResetSms(phone, {
      name: opts.name,
      resetUrl,
      expiresInMinutes: opts.expiresInMinutes,
    });
    if (sms.sent) {
      await logEmail({ userId, type: "RESET_PASSWORD_SMS", email: sms.recipient ?? email, status: "SENT", attempts: 1 });
      return;
    }
    logger.warn({ userId, reason: sms.reason }, "[PasswordReset] SMS not sent, falling back to email");
  }

  await deliver(
    {
      to: email,
      subject: "Reset your password - SRM",
      headers: { "X-Template": "RESET_PASSWORD", "Content-Language": opts.language },
      html: layout(`
        ${heading("Password reset")}
        <p>Hi ${escapeHtml(opts.name)},</p>
        <p>Click the button below to set a new password. This link expires in ${opts.expiresInMinutes} minutes and can be used once.</p>
        ${button(resetUrl, "Reset Password")}
        <p style="color: #6B7280; font-size: 14px;">If you didn't ask for this, you can ignore this email.</p>
      `),
    },
    { userId, type: "RESET_PASSWORD" },
  );
};

/** BE-04 PASSWORD_CHANGED email: confirms the reset and warns if it wasn't the user. */
export const sendPasswordChangedEmail = async (userId: string, email: string, name: string) => {
  if (isTextLkConfigured()) {
    const phone = await lookupUserPhone(userId);
    const sms = await sendPasswordChangedSms(phone, { name });
    if (sms.sent) {
      await logEmail({ userId, type: "PASSWORD_CHANGED_SMS", email: sms.recipient ?? email, status: "SENT", attempts: 1 });
      return;
    }
  }

  await deliver(
    {
      to: email,
      subject: "Your password was changed - SRM",
      headers: { "X-Template": "PASSWORD_CHANGED" },
      html: layout(`
        <p>Hi ${escapeHtml(name)},</p>
        <p>Your password was just changed, and you have been signed out on all devices.</p>
        <p>If you didn't do this, reset your password straight away and contact your administrator.</p>
      `),
    },
    { userId, type: "PASSWORD_CHANGED" },
  );
};

export const sendAdminApprovalEmail = async (request: any) => {
  const adminEmail = process.env.ADMIN_EMAIL || "admin@futuracareers.tech";
  const url = `${env.FRONTEND_URL}/admin/approve-registration?token=${encodeURIComponent(request.approvalToken)}`;
  const data = request.fullData ?? {};
  printDevLink("Admin approval", adminEmail, url);

  const rows = [
    ["Shop Name", request.shopName],
    ["Owner Name", request.ownerName],
    ["Owner Email", request.ownerEmail],
    ["Location", [data.city, data.country].filter(Boolean).join(", ")],
    ["Phone", data.phone],
    ["Plan", data.plan],
  ]
    .map(([label, value]) => `<p><strong>${label}:</strong> ${escapeHtml(value || "Not provided")}</p>`)
    .join("");

  await deliver({
    to: adminEmail,
    subject: `New Registration Request: ${request.shopName}`,
    html: layout(`
      ${heading("New Shop Registration Request")}
      <div style="background: #f9fafb; padding: 15px; border-radius: 8px; margin: 20px 0;">${rows}</div>
      <p>Please review the details and click below to approve this registration.</p>
      ${button(url, "Approve Registration")}
    `),
  });
};

export const sendUserPaymentLinkEmail = async (request: any) => {
  const url = `${env.FRONTEND_URL}/registration/payment?requestId=${encodeURIComponent(request.id)}`;
  printDevLink("Payment link", request.ownerEmail, url);

  await deliver({
    to: request.ownerEmail,
    subject: "Registration Approved - Payment Required",
    html: layout(`
      ${heading("Good news! Your registration is approved.")}
      <p>To complete your registration for <strong>${escapeHtml(request.shopName)}</strong>, please proceed to the payment of 25 LKR.</p>
      ${button(url, "Proceed to Payment")}
      <p style="color: #6B7280; font-size: 14px;">Once payment is confirmed, your account will be activated immediately.</p>
    `),
  });
};

export const sendPaymentConfirmationEmail = async (userId: string, email: string, amount: number, plan: string) => {
  await deliver(
    {
      to: email,
      subject: "Payment Confirmation - SRM",
      html: layout(`
        ${heading("Payment Received")}
        <p>We have successfully received your payment of <b>LKR ${amount}</b>.</p>
        <p>Your subscription plan <b>${escapeHtml(plan)}</b> is now active.</p>
        <p>Thank you for choosing Service Repair Management System!</p>
      `),
    },
    { userId, type: "payment_confirmation" },
  );
};

/** BE-07: tells a branch admin that a new staff registration request is waiting for review. */
export const sendAdminNewRequestEmail = async (
  admin: { id: string; email: string; name: string },
  details: { requesterName: string; requesterEmail: string; role: string; branchName: string; note: string | null },
) => {
  if (isTextLkConfigured()) {
    const phone = await lookupUserPhone(admin.id);
    const sms = await sendAdminNewRequestSms(phone, {
      requesterName: details.requesterName,
      role: details.role,
      branchName: details.branchName,
    });
    if (sms.sent) {
      await logEmail({ userId: admin.id, type: "ADMIN_NEW_REQUEST_SMS", email: sms.recipient ?? admin.email, status: "SENT", attempts: 1 });
      return;
    }
  }

  await deliver(
    {
      to: admin.email,
      subject: `New registration request: ${details.requesterName} (${details.role})`,
      html: layout(`
        ${heading("New registration request")}
        <p>Hi ${escapeHtml(admin.name)},</p>
        <p><strong>${escapeHtml(details.requesterName)}</strong> (${escapeHtml(details.requesterEmail)})
          asked to join <strong>${escapeHtml(details.branchName)}</strong> as <strong>${escapeHtml(details.role)}</strong>.</p>
        ${details.note ? `<p>Note: “${escapeHtml(details.note)}”</p>` : ""}
        ${button(`${env.FRONTEND_URL}/staff/requests`, "Review the request")}
      `),
    },
    { userId: admin.id, type: "ADMIN_NEW_REQUEST" },
  );
};

/** BE-08: tells the applicant their registration request was approved or rejected. */
export const sendRegistrationResultEmail = async (
  user: { id: string; email: string; name: string },
  result: { approved: true; role: string; branchName: string } | { approved: false; reason: string; branchName: string },
) => {
  if (isTextLkConfigured()) {
    const phone = await lookupUserPhone(user.id);
    const sms = await sendRegistrationResultSms(phone, { name: user.name, ...result });
    if (sms.sent) {
      await logEmail({
        userId: user.id,
        type: result.approved ? "REQUEST_APPROVED_SMS" : "REQUEST_REJECTED_SMS",
        email: sms.recipient ?? user.email,
        status: "SENT",
        attempts: 1,
      });
      return;
    }
  }

  const branch = `<strong>${escapeHtml(result.branchName)}</strong>`;
  const body = result.approved
    ? `<p>Your request was approved. You can now sign in to ${branch} as <strong>${escapeHtml(result.role)}</strong>.</p>
       ${button(`${env.FRONTEND_URL}/sign-in`, "Sign in")}`
    : `<p>Your request to join ${branch} was not approved.</p>
       <p>Reason: “${escapeHtml(result.reason)}”</p>
       <p>You can sign in to update and resubmit your request.</p>`;

  await deliver(
    {
      to: user.email,
      subject: result.approved
        ? `You're approved for ${result.branchName}`
        : `Your registration request for ${result.branchName}`,
      html: layout(`<p>Hi ${escapeHtml(user.name)},</p>${body}`),
    },
    { userId: user.id, type: result.approved ? "REQUEST_APPROVED" : "REQUEST_REJECTED" },
  );
};
/**
 * BE-13 INVITATION email. The link carries the one-time token; it is never logged or stored.
 * The email_logs row is filed under the inviting admin (the invitee has no account yet).
 * Email only: the invitee has no phone number on file until they accept.
 */
export const sendInvitationEmail = async (args: {
  inviterId: string;
  inviterName: string;
  to: string;
  companyName: string;
  branchName: string;
  role: string;
  acceptUrl: string;
  expiresAt: Date;
}) => {
  await deliver(
    {
      to: args.to,
      subject: `${args.inviterName} invited you to join ${args.companyName}`,
      headers: { "X-Template": "INVITATION" },
      html: layout(`
        ${heading("You're invited")}
        <p>Hi,</p>
        <p><strong>${escapeHtml(args.inviterName)}</strong> invited you to join
        <strong>${escapeHtml(args.companyName)}</strong> (${escapeHtml(args.branchName)})
        as <strong>${escapeHtml(args.role)}</strong>.</p>
        ${button(args.acceptUrl, "Accept the invitation and create your account")}
        <p>The link works once and expires on ${escapeHtml(args.expiresAt.toUTCString())}.</p>
        <p>If you weren't expecting this, you can ignore this email.</p>
      `),
    },
    { userId: args.inviterId, type: "INVITATION" },
  );
};
