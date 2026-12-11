/**
 * The emails the app sends, one function per email. Since BE-11 each one only queues the email
 * (services/email/mailer.ts): it returns as soon as the email is in the outbox, never throws, and
 * the worker sends it with retries. Templates live in services/email/templates.
 *
 * Every link is APP_URL + one of the paths below, so the frontend routes are in one place.
 */
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { apiLink, appLink, queueEmail, queueRawEmail } from "@/services/email/mailer";
import { escapeHtml } from "@/services/email/templates/render";

/** Frontend routes used in email links (APP_URL + path). Confirm with the FE when routes change. */
export const EMAIL_PATHS = {
  resetPassword: "/auth/reset-password",
  forgotPassword: "/auth/forgot-password",
  verifyEmail: "/auth/verify-email",
  signIn: "/sign-in",
  reviewRequests: "/staff/requests",
  acceptInvite: "/auth/accept-invite",
} as const;

/** BE-05 code lifetime (minutes), shown in the email. Must match accountRegistration.service. */
const VERIFY_CODE_MINUTES = 10;

/** The user's preferred language (en / si / ta); English when unknown. */
async function languageOf(userId: string | null | undefined): Promise<string> {
  if (!userId) return "en";
  const u = await runAsSystem(() =>
    prisma.user.findUnique({ where: { id: userId }, select: { preferredLanguage: true } }),
  ).catch(() => null);
  return u?.preferredLanguage ?? "en";
}

/** Role enum or label ("FRONT_DESK", "front desk") -> template key ("front_desk"). */
const roleKey = (role: string) => role.trim().toLowerCase().replace(/\s+/g, "_");

// ── Auth and Register emails (BE-11 templates, EN / SI / TA) ─────────────────

/** VERIFY_EMAIL with a link: legacy shop-owner verification (the API verifies and redirects). */
export const sendVerificationEmail = async (userId: string, email: string, token: string) => {
  await queueEmail({
    template: "VERIFY_EMAIL",
    to: email,
    userId,
    language: await languageOf(userId),
    vars: { link: apiLink("/api/v1/users/verify-email", { token }) },
  });
};

/** VERIFY_EMAIL with the 6-digit code (BE-05). */
export const sendVerificationCodeEmail = async (userId: string, email: string, code: string) => {
  const user = await runAsSystem(() =>
    prisma.user.findUnique({ where: { id: userId }, select: { fullName: true, preferredLanguage: true } }),
  ).catch(() => null);
  await queueEmail({
    template: "VERIFY_EMAIL",
    to: email,
    userId,
    language: user?.preferredLanguage,
    vars: {
      name: user?.fullName || null,
      code,
      expires_in: VERIFY_CODE_MINUTES,
      link: appLink(EMAIL_PATHS.verifyEmail, { user_id: userId }),
    },
  });
};

/** RESET_PASSWORD (BE-03). The token only travels inside the link; it is never logged. */
export const sendPasswordResetEmail = async (
  userId: string,
  email: string,
  token: string,
  opts: { name: string; language: string; expiresInMinutes: number },
) => {
  await queueEmail({
    template: "RESET_PASSWORD",
    to: email,
    userId,
    language: opts.language,
    vars: { name: opts.name, link: appLink(EMAIL_PATHS.resetPassword, { token }), expires_in: opts.expiresInMinutes },
  });
};

/** PASSWORD_CHANGED (BE-04): confirms the reset and says what to do if it wasn't the user. */
export const sendPasswordChangedEmail = async (userId: string, email: string, name: string) => {
  await queueEmail({
    template: "PASSWORD_CHANGED",
    to: email,
    userId,
    language: await languageOf(userId),
    vars: { name, link: appLink(EMAIL_PATHS.forgotPassword) },
  });
};

/** REQUEST_RECEIVED (BE-07): tells the applicant their request is waiting for review. */
export const sendRequestReceivedEmail = async (
  user: { id: string; email: string; name: string },
  details: { role: string; branchName: string },
) => {
  await queueEmail({
    template: "REQUEST_RECEIVED",
    to: user.email,
    userId: user.id,
    language: await languageOf(user.id),
    vars: { name: user.name, role: roleKey(details.role), branch: details.branchName, link: appLink(EMAIL_PATHS.signIn) },
  });
};

/** ADMIN_NEW_REQUEST (BE-07): tells a branch admin that a request is waiting for review. */
export const sendAdminNewRequestEmail = async (
  admin: { id: string; email: string; name: string },
  details: { requesterName: string; requesterEmail: string; role: string; branchName: string; note: string | null },
) => {
  await queueEmail({
    template: "ADMIN_NEW_REQUEST",
    to: admin.email,
    userId: admin.id,
    language: await languageOf(admin.id),
    vars: {
      name: admin.name,
      requester: details.requesterName,
      requester_email: details.requesterEmail,
      role: roleKey(details.role),
      branch: details.branchName,
      note: details.note,
      link: appLink(EMAIL_PATHS.reviewRequests),
    },
  });
};

/** REQUEST_APPROVED / REQUEST_REJECTED (BE-08). */
export const sendRegistrationResultEmail = async (
  user: { id: string; email: string; name: string },
  result: { approved: true; role: string; branchName: string } | { approved: false; reason: string; branchName: string },
) => {
  await queueEmail({
    template: result.approved ? "REQUEST_APPROVED" : "REQUEST_REJECTED",
    to: user.email,
    userId: user.id,
    language: await languageOf(user.id),
    vars: result.approved
      ? { name: user.name, role: roleKey(result.role), branch: result.branchName, link: appLink(EMAIL_PATHS.signIn) }
      : { name: user.name, reason: result.reason, branch: result.branchName, link: appLink(EMAIL_PATHS.signIn) },
  });
};

/**
 * INVITATION (BE-13). The invitee has no account yet, so the email uses the company's default
 * language (business settings). The link carries the one-time token; it is never logged.
 */
export const sendInvitationEmail = async (args: {
  inviterId: string;
  inviterName: string;
  to: string;
  companyId?: string;
  companyName: string;
  branchName: string;
  role: string;
  token: string;
  expiresAt: Date;
}) => {
  const settings = args.companyId
    ? await runAsSystem(() =>
        prisma.businessSettings.findUnique({ where: { companyId: args.companyId! }, select: { defaultLanguage: true } }),
      ).catch(() => null)
    : null;
  await queueEmail({
    template: "INVITATION",
    to: args.to,
    language: settings?.defaultLanguage ?? "en",
    vars: {
      inviter: args.inviterName,
      company: args.companyName,
      branch: args.branchName,
      role: roleKey(args.role),
      link: appLink(EMAIL_PATHS.acceptInvite, { token: args.token }),
      expires_at: args.expiresAt.toISOString(),
    },
  });
};

// ── Legacy shop onboarding and payment emails (English only, outside BE-11's scope) ──

const legacyBox = (inner: string) =>
  `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">${inner}</div>`;

export const sendAdminApprovalEmail = async (request: any) => {
  const adminEmail = process.env.ADMIN_EMAIL || "admin@futuracareers.tech";
  const approveUrl = appLink("/admin/approve-registration", { token: String(request.approvalToken) });
  const d = request.fullData ?? {};
  const e = (v: unknown) => escapeHtml(String(v ?? ""));
  await queueRawEmail({
    tag: "ONBOARDING_ADMIN_APPROVAL",
    to: adminEmail,
    subject: `New Registration Request: ${String(request.shopName ?? "").slice(0, 100)}`,
    html: legacyBox(`
      <h2 style="color: #1F5FAD;">New Shop Registration Request</h2>
      <p><strong>Shop Name:</strong> ${e(request.shopName)}</p>
      <p><strong>Owner Name:</strong> ${e(request.ownerName)}</p>
      <p><strong>Owner Email:</strong> ${e(request.ownerEmail)}</p>
      <p><strong>Location:</strong> ${e(d.city)}, ${e(d.country)}</p>
      <p><strong>Phone:</strong> ${e(d.phone)}</p>
      <p><strong>Plan:</strong> ${e(d.plan)}</p>
      <p><a href="${e(approveUrl)}">Approve Registration</a></p>`),
    text: `New shop registration request: ${request.shopName}\nOwner: ${request.ownerName} (${request.ownerEmail})\nApprove: ${approveUrl}`,
  });
};

export const sendUserPaymentLinkEmail = async (request: any) => {
  const paymentUrl = appLink("/registration/payment", { requestId: String(request.id) });
  await queueRawEmail({
    tag: "ONBOARDING_PAYMENT_LINK",
    to: request.ownerEmail,
    subject: "Registration Approved - Payment Required",
    html: legacyBox(`
      <h2 style="color: #1F5FAD;">Good news! Your registration is approved.</h2>
      <p>To complete your registration for <strong>${escapeHtml(String(request.shopName ?? ""))}</strong>, please proceed to the payment.</p>
      <p><a href="${escapeHtml(paymentUrl)}">Proceed to Payment</a></p>
      <p style="color: #6b7280; font-size: 14px;">Once payment is confirmed, your account will be activated immediately.</p>`),
    text: `Your registration for ${request.shopName} is approved. Complete the payment: ${paymentUrl}`,
  });
};

export const sendPaymentConfirmationEmail = async (userId: string, email: string, amount: number, plan: string) => {
  await queueRawEmail({
    tag: "PAYMENT_CONFIRMATION",
    to: email,
    userId,
    subject: "Payment Confirmation - SmartGen",
    html: legacyBox(`
      <h2 style="color: #1F5FAD;">Payment Received</h2>
      <p>We have successfully received your payment of <b>LKR ${escapeHtml(String(amount))}</b>.</p>
      <p>Your subscription plan <b>${escapeHtml(plan)}</b> is now active.</p>`),
    text: `We received your payment of LKR ${amount}. Your plan ${plan} is now active.`,
  });
};
