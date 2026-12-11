/**
 * BE-11: turns a template + language + variables into { subject, html, text }.
 * HTML is built with MJML (responsive, table-based, inlined styles) so it renders in Gmail, Outlook
 * and on mobile. Every variable is HTML-escaped. A plain-text version is always included.
 */
import mjml2html from "mjml";
import { COMMON, LANGUAGES, STRINGS, type Language, type TemplateKey } from "./strings";

export type EmailVars = {
  name?: string | null;
  link?: string;
  code?: string;
  expires_in?: number | string;
  branch?: string;
  support_contact?: string;
  /** Role key (admin, manager, technician, front_desk); shown translated. */
  role?: string;
  reason?: string;
  note?: string | null;
  requester?: string;
  requester_email?: string;
  inviter?: string;
  company?: string;
  /** ISO date-time; shown as a local date in Asia/Colombo. */
  expires_at?: string;
};

export type RenderedEmail = { subject: string; html: string; text: string };

/** Variables each template cannot do without. A missing one is a bug: the email is not sent. */
const REQUIRED: Record<TemplateKey, Array<keyof EmailVars>> = {
  RESET_PASSWORD: ["link", "expires_in"],
  PASSWORD_CHANGED: ["link"],
  VERIFY_EMAIL: [], // code or link, checked below
  REQUEST_RECEIVED: ["branch", "role", "link"],
  REQUEST_APPROVED: ["branch", "role", "link"],
  REQUEST_REJECTED: ["branch", "reason", "link"],
  ADMIN_NEW_REQUEST: ["requester", "requester_email", "branch", "role", "link"],
  INVITATION: ["inviter", "company", "branch", "role", "link", "expires_at"],
};

const BRAND = "#1F5FAD";
const TEXT = "#1F2937";
const MUTED = "#6B7280";
const FONTS: Record<Language, string> = {
  en: "Helvetica, Arial, sans-serif",
  si: "'Noto Sans Sinhala', 'Iskoola Pota', 'Nirmala UI', Helvetica, Arial, sans-serif",
  ta: "'Noto Sans Tamil', 'Latha', 'Nirmala UI', Helvetica, Arial, sans-serif",
};

export function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function normaliseLanguage(lang: string | null | undefined): Language {
  const l = (lang ?? "").toLowerCase().slice(0, 2);
  return (LANGUAGES as readonly string[]).includes(l) ? (l as Language) : "en";
}

/** The base every email link must start with (APP_URL, the frontend). */
export function appBaseUrl(): string {
  const base = (process.env.APP_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) {
    if (process.env.NODE_ENV === "production") throw new Error("APP_URL is not set: email links would be broken");
    return "http://localhost:3000";
  }
  if (process.env.NODE_ENV === "production" && !base.startsWith("https://")) {
    throw new Error("APP_URL must start with https:// in production");
  }
  return base;
}

/**
 * The API's own public base (API_URL, falling back to APP_URL), for the few links that must hit
 * the API directly (legacy email-verification link, which redirects to the frontend).
 */
export function apiBaseUrl(): string {
  const base = (process.env.API_URL ?? "").trim().replace(/\/+$/, "");
  return base || appBaseUrl();
}

export function apiLink(path: string, query: Record<string, string> = {}): string {
  const url = new URL(apiBaseUrl() + (path.startsWith("/") ? path : `/${path}`));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/** APP_URL + path (+ query). All email links are built here. */
export function appLink(path: string, query: Record<string, string> = {}): string {
  const url = new URL(appBaseUrl() + (path.startsWith("/") ? path : `/${path}`));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/** Display values for the placeholders: role translated, dates localised, support default. */
function displayValues(lang: Language, vars: EmailVars): Record<string, string> {
  const common = COMMON[lang];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) if (v !== undefined && v !== null) out[k] = String(v);
  if (vars.role) out.role = common.roles[vars.role.toLowerCase()] ?? vars.role;
  if (vars.expires_at) {
    out.expires_at = new Intl.DateTimeFormat(common.locale, { dateStyle: "long", timeZone: "Asia/Colombo" }).format(new Date(vars.expires_at));
  }
  return out;
}

function fill(text: string, values: Record<string, string>, escape: boolean): string {
  return text.replace(/\{(\w+)\}/g, (_, k: string) => {
    if (!(k in values)) throw new Error(`missing variable {${k}}`);
    return escape ? escapeHtml(values[k]) : values[k];
  });
}

export async function renderEmail(template: TemplateKey, language: string, vars: EmailVars): Promise<RenderedEmail> {
  const lang = normaliseLanguage(language);
  const t = STRINGS[template]?.[lang];
  if (!t) throw new Error(`unknown template ${template}`);
  for (const k of REQUIRED[template]) {
    if (vars[k] === undefined || vars[k] === null || vars[k] === "") throw new Error(`${template}: missing variable ${k}`);
  }
  if (template === "VERIFY_EMAIL" && !vars.code && !vars.link) throw new Error("VERIFY_EMAIL: needs code or link");
  if (vars.code && !/^\d{4,8}$/.test(vars.code)) throw new Error(`${template}: code must be digits`);
  if (vars.link && !vars.link.startsWith(appBaseUrl() + "/") && !vars.link.startsWith(apiBaseUrl() + "/")) {
    throw new Error(`${template}: link is not on APP_URL`);
  }

  const common = COMMON[lang];
  const support = process.env.SUPPORT_CONTACT?.trim() || vars.support_contact;
  const values = displayValues(lang, { ...vars, support_contact: support });
  const h = (s: string) => fill(s, values, true);
  const p = (s: string) => fill(s, values, false);

  const intro = vars.code || !t.introLinkOnly ? t.intro : t.introLinkOnly;
  const quote = template === "REQUEST_REJECTED" ? vars.reason : template === "ADMIN_NEW_REQUEST" ? vars.note : null;
  const greeting = vars.name ? common.greeting : common.greetingNoName;
  const supportLine = support ? common.supportWithContact : common.supportDefault;
  const subject = p(t.subject);
  if (vars.code && subject.includes(vars.code)) throw new Error("code in subject");

  // ── HTML (MJML) ──
  const para = (s: string) => `<mj-text>${s}</mj-text>`;
  const parts: string[] = [];
  parts.push(`<mj-text font-size="22px" font-weight="700" color="${TEXT}" padding-bottom="16px">${h(t.heading)}</mj-text>`);
  parts.push(para(h(greeting)));
  intro.forEach((s) => parts.push(para(h(s))));
  if (quote) {
    parts.push(
      `<mj-text padding-top="4px"><div style="border-left:4px solid ${BRAND};background:#F3F6FB;padding:10px 14px;">` +
        `<div style="color:${MUTED};font-size:13px;margin-bottom:4px;">${h(t.quoteLabel ?? "")}</div>` +
        `<div>${escapeHtml(quote)}</div></div></mj-text>`,
    );
  }
  if (vars.code) {
    if (t.codeHint) parts.push(para(h(t.codeHint)));
    parts.push(
      `<mj-text align="center" padding="12px 25px 20px"><span style="display:inline-block;font-family:Menlo,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:${TEXT};background:#F3F4F6;padding:14px 24px;border-radius:8px;">${escapeHtml(vars.code)}</span></mj-text>`,
    );
  }
  if (vars.link && t.button) {
    parts.push(
      `<mj-button href="${escapeHtml(vars.link)}" background-color="${BRAND}" color="#FFFFFF" font-size="16px" font-weight="600" border-radius="8px" inner-padding="14px 28px" padding="16px 25px">${h(t.button)}</mj-button>`,
    );
  }
  (t.outro ?? []).forEach((s) => parts.push(para(h(s))));
  if (vars.link && t.button) {
    parts.push(
      `<mj-text font-size="13px" color="${MUTED}">${h(common.linkFallback)}<br/><a href="${escapeHtml(vars.link)}" style="color:${BRAND};word-break:break-all;">${escapeHtml(vars.link)}</a></mj-text>`,
    );
  }

  const mjml = `<mjml lang="${lang}">
  <mj-head>
    <mj-title>${h(subject)}</mj-title>
    <mj-preview>${h(t.preview)}</mj-preview>
    <mj-attributes>
      <mj-all font-family="${FONTS[lang]}" />
      <mj-text font-size="15px" line-height="1.6" color="${TEXT}" padding="0 25px 12px" />
    </mj-attributes>
  </mj-head>
  <mj-body background-color="#F3F4F6" width="600px">
    <mj-section padding="24px 0 12px"><mj-column>
      <mj-text align="center" font-size="24px" font-weight="700" color="${BRAND}" padding="0">SmartGen</mj-text>
    </mj-column></mj-section>
    <mj-section background-color="#FFFFFF" border-radius="12px" padding="28px 0 16px"><mj-column>
      ${parts.join("\n      ")}
    </mj-column></mj-section>
    <mj-section padding="16px 0 28px"><mj-column>
      <mj-text align="center" font-size="12px" color="${MUTED}" padding="0 25px">${h(common.footer)} ${h(supportLine)}</mj-text>
    </mj-column></mj-section>
  </mj-body>
</mjml>`;

  const result = await mjml2html(mjml, { validationLevel: "strict", minify: false });
  if (result.errors?.length) throw new Error(`MJML: ${result.errors.map((e: any) => e.formattedMessage ?? e.message).join("; ")}`);

  // ── Plain text ──
  const lines: string[] = [p(t.heading), "", p(greeting), ""];
  intro.forEach((s) => lines.push(p(s), ""));
  if (quote) lines.push(`${p(t.quoteLabel ?? "")} ${quote}`, "");
  if (vars.code) {
    if (t.codeHint) lines.push(p(t.codeHint));
    lines.push(vars.code, "");
  }
  if (vars.link && t.button) lines.push(`${p(t.button)}: ${vars.link}`, "");
  (t.outro ?? []).forEach((s) => lines.push(p(s), ""));
  lines.push("--", `${p(common.footer)} ${p(supportLine)}`);

  return { subject, html: result.html, text: lines.join("\n") };
}
