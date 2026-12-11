import type { EmailVars } from "@/services/email/templates/render";

/** Sample variables for previews and staging test sends (no real tokens). */
export function SAMPLE_VARS(template: string, link: (path: string, q?: Record<string, string>) => string): EmailVars {
  const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  switch (template) {
    case "RESET_PASSWORD":
      return { name: "Kasun Perera", link: link("/auth/reset-password", { token: "sample-token" }), expires_in: 30 };
    case "PASSWORD_CHANGED":
      return { name: "Kasun Perera", link: link("/auth/forgot-password") };
    case "VERIFY_EMAIL":
      return { name: "Kasun Perera", code: "482913", expires_in: 10, link: link("/auth/verify-email", { user_id: "sample" }) };
    case "REQUEST_RECEIVED":
      return { name: "Kasun Perera", branch: "Kandy", role: "technician", link: link("/sign-in") };
    case "REQUEST_APPROVED":
      return { name: "Kasun Perera", branch: "Kandy", role: "technician", link: link("/sign-in") };
    case "REQUEST_REJECTED":
      return { name: "Kasun Perera", branch: "Kandy", reason: "We are not hiring technicians at this branch right now.", link: link("/sign-in") };
    case "ADMIN_NEW_REQUEST":
      return { name: "Nimal Silva", requester: "Kasun Perera", requester_email: "kasun@example.com", branch: "Kandy", role: "technician", note: "I can start on Monday.", link: link("/staff/requests") };
    case "INVITATION":
      return { inviter: "Nimal Silva", company: "Fix It Ltd", branch: "Kandy", role: "manager", link: link("/auth/accept-invite", { token: "sample-token" }), expires_at: expires };
    default:
      return {};
  }
}
