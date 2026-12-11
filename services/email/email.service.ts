import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { transporter } from "@/config/email.config";

/** BE-09: EmailLog is service-role only (no RLS access for app users), so log writes run as system. */
const emailLog = {
  create: (args: Parameters<typeof prisma.emailLog.create>[0]) => runAsSystem(() => prisma.emailLog.create(args)),
};

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const sendVerificationEmail = async (
  userId: string,
  email: string,
  token: string
) => {
  const verificationUrl = `${process.env.APP_URL}/api/users/verify-email?token=${token}`;

  console.log("\n-------------------------------------------");
  console.log("🛠️  [DEV] EMAIL VERIFICATION LINK GENERATED");
  console.log(`📧 To: ${email}`);
  console.log(`🔗 Link: ${verificationUrl}`);
  console.log("-------------------------------------------\n");

  let attempts = 0;
  let lastError: any = null;

  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: "Verify your email - SRM",
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
            <h2 style="color: #4F46E5; margin-bottom: 24px;">Welcome to SRM!</h2>
            <p style="color: #374151; font-size: 16px; line-height: 1.5;">Thank you for registering. Please verify your email address to activate your account.</p>
            <div style="margin: 32px 0;">
              <a href="${verificationUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">Verify Email Address</a>
            </div>
          </div>
        `,
      });
      await emailLog.create({ data: { userId, email, type: "verification", status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }

  throw lastError;
};

export const sendVerificationCodeEmail = async (
  userId: string,
  email: string,
  code: string
) => {
  // Dev only: print the code so sign-up can be tried without a mail server (never in production or tests).
  if (process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test") {
    console.log("\n-------------------------------------------");
    console.log("🛠️  [DEV] EMAIL VERIFICATION CODE GENERATED");
    console.log(`📧 To: ${email}`);
    console.log(`🔑 Code: ${code}`);
    console.log("-------------------------------------------\n");
  }

  let attempts = 0;
  let lastError: any = null;

  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: "Your verification code - SRM",
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
            <h2 style="color: #4F46E5; margin-bottom: 24px;">Verify your email address</h2>
            <p style="color: #374151; font-size: 16px; line-height: 1.5;">Use the 6-digit verification code below to confirm your email address. This code expires in 10 minutes.</p>
            <div style="margin: 32px 0; text-align: center;">
              <span style="display: inline-block; font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #111827; background: #F3F4F6; padding: 16px 28px; border-radius: 8px;">${code}</span>
            </div>
            <p style="color: #6B7280; font-size: 14px;">If you did not create an account, you can safely ignore this email.</p>
          </div>
        `,
      });
      await prisma.emailLog.create({
        data: { userId, email, type: "VERIFY_EMAIL", status: "SENT", attempts },
      });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }

  try {
    await prisma.emailLog.create({
      data: {
        userId,
        email,
        type: "VERIFY_EMAIL",
        status: "FAILED",
        attempts,
        error: String(lastError?.message ?? lastError ?? "Unknown SMTP error").slice(0, 500),
      },
    });
  } catch {
    // Ignore logging failures
  }

  throw lastError;
};

/**
 * BE-03 RESET_PASSWORD email. Sent through the existing SMTP transporter.
 * `language` is passed through for the BE-11 template system; until that exists the body is English.
 * The reset link is never printed or logged.
 */
export const sendPasswordResetEmail = async (
  userId: string,
  email: string,
  resetUrl: string,
  opts: { name: string; language: string; expiresInMinutes: number },
) => {
  const escapeHtml = (v: string) =>
    v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

  let attempts = 0;
  let lastError: any = null;

  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: "Reset your password - SRM",
        headers: { "X-Template": "RESET_PASSWORD", "Content-Language": opts.language },
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
            <h2 style="color: #4F46E5; margin-bottom: 24px;">Password reset</h2>
            <p style="color: #374151; font-size: 16px; line-height: 1.5;">Hi ${escapeHtml(opts.name)},</p>
            <p style="color: #374151; font-size: 16px; line-height: 1.5;">Click the button below to set a new password. This link expires in ${opts.expiresInMinutes} minutes and can be used once.</p>
            <div style="margin: 32px 0;">
              <a href="${resetUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">Reset Password</a>
            </div>
            <p style="color: #6B7280; font-size: 14px;">If you didn't ask for this, you can ignore this email.</p>
          </div>
        `,
      });
      await emailLog.create({ data: { userId, email, type: "RESET_PASSWORD", status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }

  await emailLog.create({
    data: { userId, email, type: "RESET_PASSWORD", status: "FAILED", attempts, error: String(lastError?.message ?? lastError).slice(0, 500) },
  });
  throw lastError;
};

export const sendAdminApprovalEmail = async (request: any) => {
  const adminEmail = process.env.ADMIN_EMAIL || "admin@futuracareers.tech";
  const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  const approveUrl = `${frontendUrl}/admin/approve-registration?token=${request.approvalToken}`;
  const fullData = request.fullData;

  console.log("\n-------------------------------------------");
  console.log("🛠️  [DEV] ADMIN APPROVAL LINK GENERATED");
  console.log(`📧 To Admin: ${adminEmail}`);
  console.log(`🔗 Approve Link: ${approveUrl}`);
  console.log("-------------------------------------------\n");

  await transporter.sendMail({
    from: process.env.SMTP_FROM,
    to: adminEmail,
    subject: `New Registration Request: ${request.shopName}`,
    html: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="color: #4F46E5;">New Shop Registration Request</h2>
        <div style="background: #f9fafb; padding: 15px; border-radius: 8px; margin: 20px 0;">
          <p><strong>Shop Name:</strong> ${request.shopName}</p>
          <p><strong>Owner Name:</strong> ${request.ownerName}</p>
          <p><strong>Owner Email:</strong> ${request.ownerEmail}</p>
          <p><strong>Location:</strong> ${fullData.city}, ${fullData.country}</p>
          <p><strong>Phone:</strong> ${fullData.phone}</p>
          <p><strong>Plan:</strong> ${fullData.plan}</p>
        </div>
        <p>Please review the details and click below to approve this registration.</p>
        <div style="margin-top: 30px;">
          <a href="${approveUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">Approve Registration</a>
        </div>
      </div>
    `,
  });
};

export const sendPaymentConfirmationEmail = async (
  userId: string,
  email: string,
  amount: number,
  plan: string
) => {
  let attempts = 0;
  let lastError: any = null;

  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: "Payment Confirmation - SRM",
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
            <h2 style="color: #4F46E5;">Payment Received</h2>
            <p style="color: #374151;">We have successfully received your payment of <b>LKR ${amount}</b>.</p>
            <p style="color: #374151;">Your subscription plan <b>${plan}</b> is now active.</p>
            <p style="color: #374151;">Thank you for choosing Service Repair Management System!</p>
          </div>
        `,
      });

      await emailLog.create({
        data: { userId, email, type: "payment_confirmation", status: "SENT", attempts },
      });

      return;
    } catch (error: any) {
      lastError = error;
      console.error(`Payment confirmation email attempt ${attempts} failed:`, error.message);
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }

  await emailLog.create({
    data: {
      userId,
      email,
      type: "payment_confirmation",
      status: "FAILED",
      attempts,
      error: lastError?.message ?? "Unknown error",
    },
  });

  throw lastError;
};

export const sendUserPaymentLinkEmail = async (request: any) => {
  const paymentUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/registration/payment?requestId=${request.id}`;

  console.log("\n-------------------------------------------");
  console.log("🛠️  [DEV] USER PAYMENT LINK GENERATED");
  console.log(`📧 To User: ${request.ownerEmail}`);
  console.log(`🔗 Payment Link: ${paymentUrl}`);
  console.log("-------------------------------------------\n");

  await transporter.sendMail({
    from: process.env.SMTP_FROM,
    to: request.ownerEmail,
    subject: "Registration Approved - Payment Required",
    html: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="color: #4F46E5;">Good news! Your registration is approved.</h2>
        <p style="color: #374151;">To complete your registration for <strong>${request.shopName}</strong>, please proceed to the payment of 25 LKR.</p>
        <div style="margin: 32px 0;">
          <a href="${paymentUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">Proceed to Payment</a>
        </div>
        <p style="color: #6b7280; font-size: 14px;">Once payment is confirmed, your account will be activated immediately.</p>
      </div>
    `,
  });
};
/** BE-07: tells a branch admin that a new staff registration request is waiting for review. */
export const sendAdminNewRequestEmail = async (
  admin: { id: string; email: string; name: string },
  details: { requesterName: string; requesterEmail: string; role: string; branchName: string; note: string | null },
) => {
  const escapeHtml = (v: string) =>
    v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const reviewUrl = `${process.env.FRONTEND_URL ?? ""}/staff/requests`;

  let attempts = 0;
  let lastError: any = null;
  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: admin.email,
        subject: `New registration request: ${details.requesterName} (${details.role})`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <h2 style="color: #4F46E5;">New registration request</h2>
            <p>Hi ${escapeHtml(admin.name)},</p>
            <p><strong>${escapeHtml(details.requesterName)}</strong> (${escapeHtml(details.requesterEmail)})
               asked to join <strong>${escapeHtml(details.branchName)}</strong> as <strong>${escapeHtml(details.role)}</strong>.</p>
            ${details.note ? `<p>Note: “${escapeHtml(details.note)}”</p>` : ""}
            <p><a href="${reviewUrl}">Review the request</a></p>
          </div>
        `,
      });
      await emailLog.create({ data: { userId: admin.id, email: admin.email, type: "ADMIN_NEW_REQUEST", status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  await emailLog.create({
    data: { userId: admin.id, email: admin.email, type: "ADMIN_NEW_REQUEST", status: "FAILED", attempts, error: String(lastError?.message ?? lastError).slice(0, 500) },
  });
  throw lastError;
};

/** BE-08: tells the applicant their registration request was approved or rejected. */
export const sendRegistrationResultEmail = async (
  user: { id: string; email: string; name: string },
  result: { approved: true; role: string; branchName: string } | { approved: false; reason: string; branchName: string },
) => {
  const escapeHtml = (v: string) =>
    v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const type = result.approved ? "REQUEST_APPROVED" : "REQUEST_REJECTED";
  const subject = result.approved
    ? `You're approved for ${result.branchName}`
    : `Your registration request for ${result.branchName}`;
  const bodyHtml = result.approved
    ? `<p>Your request was approved. You can now sign in to <strong>${escapeHtml(result.branchName)}</strong>
       as <strong>${escapeHtml(result.role)}</strong>.</p>
       <p><a href="${process.env.FRONTEND_URL ?? ""}/sign-in">Sign in</a></p>`
    : `<p>Your request to join <strong>${escapeHtml(result.branchName)}</strong> was not approved.</p>
       <p>Reason: “${escapeHtml(result.reason)}”</p>
       <p>You can sign in to update and resubmit your request.</p>`;

  let attempts = 0;
  let lastError: any = null;
  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: user.email,
        subject,
        html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
                 <p>Hi ${escapeHtml(user.name)},</p>${bodyHtml}</div>`,
      });
      await emailLog.create({ data: { userId: user.id, email: user.email, type, status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  await emailLog.create({
    data: { userId: user.id, email: user.email, type, status: "FAILED", attempts, error: String(lastError?.message ?? lastError).slice(0, 500) },
  });
  throw lastError;
};

/** BE-04 PASSWORD_CHANGED email: confirms the reset and warns if it wasn't the user. */
export const sendPasswordChangedEmail = async (userId: string, email: string, name: string) => {
  const escapeHtml = (v: string) =>
    v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

  let attempts = 0;
  let lastError: any = null;
  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: "Your password was changed - SRM",
        headers: { "X-Template": "PASSWORD_CHANGED" },
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <p>Hi ${escapeHtml(name)},</p>
            <p>Your password was just changed, and you have been signed out on all devices.</p>
            <p>If you didn't do this, reset your password straight away and contact your administrator.</p>
          </div>
        `,
      });
      await emailLog.create({ data: { userId, email, type: "PASSWORD_CHANGED", status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  await emailLog.create({
    data: { userId, email, type: "PASSWORD_CHANGED", status: "FAILED", attempts, error: String(lastError?.message ?? lastError).slice(0, 500) },
  });
  throw lastError;
};

/**
 * BE-13 INVITATION email. The link carries the one-time token; it is never logged or stored.
 * The EmailLog row is filed under the inviting admin (the invitee has no account yet).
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
  const escapeHtml = (v: string) =>
    v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const type = "INVITATION";

  let attempts = 0;
  let lastError: any = null;
  while (attempts < MAX_RETRIES) {
    attempts++;
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM,
        to: args.to,
        subject: `${args.inviterName} invited you to join ${args.companyName}`,
        html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
                 <p>Hi,</p>
                 <p><strong>${escapeHtml(args.inviterName)}</strong> invited you to join
                 <strong>${escapeHtml(args.companyName)}</strong> (${escapeHtml(args.branchName)})
                 as <strong>${escapeHtml(args.role)}</strong>.</p>
                 <p><a href="${args.acceptUrl}">Accept the invitation and create your account</a></p>
                 <p>The link works once and expires on ${args.expiresAt.toUTCString()}.</p>
                 <p>If you weren't expecting this, you can ignore this email.</p></div>`,
      });
      await emailLog.create({ data: { userId: args.inviterId, email: args.to, type, status: "SENT", attempts } });
      return;
    } catch (error: any) {
      lastError = error;
      if (attempts < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  await emailLog.create({
    data: { userId: args.inviterId, email: args.to, type, status: "FAILED", attempts, error: String(lastError?.message ?? lastError).slice(0, 500) },
  });
  throw lastError;
};
