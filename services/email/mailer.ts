/**
 * BE-11 transactional email: queue, worker and provider.
 *
 *   queueEmail({ template, to, language, vars })   called by the auth / register flows
 *     -> one row in email_outbox (recipient and variables encrypted), never throws,
 *        and a send attempt starts right away in the background
 *   processOutbox()                                 the worker: claims due rows, renders, sends
 *     -> sent: payload cleared; failed: retried after 1, 5 and 30 minutes, then marked failed
 *   startEmailWorker()                              runs processOutbox every 15 s (index.ts)
 *
 * The API response never waits for, or fails because of, an email.
 *
 * Provider: Resend when RESEND_API_KEY is set; otherwise SMTP when SMTP_HOST is set; otherwise
 * (development only) the email is printed to the console. Tests use an in-memory provider.
 */
import crypto from "crypto";
import nodemailer from "nodemailer";
import { Resend } from "resend";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { logger } from "@/config/logger.config";
import { hashEmail } from "@/services/auth/loginAttempt.service";
import { renderEmail, normaliseLanguage, type EmailVars } from "./templates/render";
import type { TemplateKey } from "./templates/strings";

export { apiLink, appLink } from "./templates/render";
export type { EmailVars } from "./templates/render";
export type { TemplateKey } from "./templates/strings";

/** Delay before each retry: 1 min, 5 min, 30 min. One first attempt + 3 retries. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
export const MAX_ATTEMPTS = 1 + RETRY_DELAYS_MS.length;
const CLAIM_LEASE_SECONDS = 120; // a row stuck in "sending" longer than this (worker died) is picked up again
const BATCH = 20;
const KEEP_DAYS = 30;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// ── Provider ──────────────────────────────────────────────────────────────

export type OutgoingEmail = {
  id: string;
  template: string;
  to: string;
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  language: string;
};

/** A provider throws on failure. Set `permanent` on the error when retrying cannot help. */
export type EmailProvider = { name: string; send(email: OutgoingEmail): Promise<{ id: string | null }> };

export class PermanentEmailError extends Error {
  readonly permanent = true;
}

/** Resend errors that will fail the same way every time (bad address, bad payload). */
const RESEND_PERMANENT = new Set(["validation_error", "invalid_parameter", "missing_required_field", "invalid_attachment", "invalid_from_address"]);

export function resendProvider(apiKey: string): EmailProvider {
  const client = new Resend(apiKey);
  return {
    name: "resend",
    async send(e) {
      const { data, error } = await client.emails.send(
        {
          from: e.from,
          to: [e.to],
          ...(e.replyTo ? { replyTo: e.replyTo } : {}),
          subject: e.subject,
          html: e.html,
          text: e.text,
          headers: { "Content-Language": e.language },
          tags: [{ name: "template", value: e.template }],
        },
        // Same key on every retry: if a "failed" attempt actually went out, Resend won't send it twice.
        { idempotencyKey: `outbox-${e.id}` },
      );
      if (error) {
        const err = RESEND_PERMANENT.has(error.name) ? new PermanentEmailError(error.message) : new Error(error.message);
        (err as any).code = error.name;
        throw err;
      }
      return { id: data?.id ?? null };
    },
  };
}

function smtpProvider(): EmailProvider {
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  return {
    name: "smtp",
    async send(e) {
      const info = await transport.sendMail({
        from: e.from,
        to: e.to,
        replyTo: e.replyTo,
        subject: e.subject,
        html: e.html,
        text: e.text,
        headers: { "Content-Language": e.language, "X-Template": e.template },
      });
      return { id: info.messageId ?? null };
    },
  };
}

/** Development without a mail account: print the text version (links and codes included). */
const consoleProvider: EmailProvider = {
  name: "console",
  async send(e) {
    console.log(`\n──── [DEV EMAIL] ${e.template} (${e.language}) to ${e.to}\nSubject: ${e.subject}\n\n${e.text}\n────\n`);
    return { id: null };
  },
};

/** Tests: keeps every sent email in memory. */
export const memoryProvider = Object.assign(
  {
    name: "memory",
    async send(e: OutgoingEmail) {
      memoryProvider.sent.push(e);
      return { id: `mem-${e.id}` };
    },
  },
  { sent: [] as OutgoingEmail[] },
);

let provider: EmailProvider | null = null;

function defaultProvider(): EmailProvider {
  if (process.env.NODE_ENV === "test") return memoryProvider;
  if (process.env.RESEND_API_KEY) return resendProvider(process.env.RESEND_API_KEY);
  if (process.env.SMTP_HOST) return smtpProvider();
  if (process.env.NODE_ENV === "production") {
    return {
      name: "unconfigured",
      async send() {
        throw new Error("No email provider configured (set RESEND_API_KEY)");
      },
    };
  }
  return consoleProvider;
}

export function getEmailProvider(): EmailProvider {
  return (provider ??= defaultProvider());
}

/** Tests only: swap the provider (pass null to go back to the default). */
export function setEmailProvider(p: EmailProvider | null) {
  provider = p;
}

function mailFrom(): string {
  return process.env.MAIL_FROM?.trim() || process.env.SMTP_FROM?.trim() || "SmartGen <no-reply@localhost>";
}
function replyTo(): string | undefined {
  const s = process.env.SUPPORT_CONTACT?.trim();
  return s && /^[^\s@]+@[^\s@]+$/.test(s) ? s : undefined;
}

// ── Payload encryption ────────────────────────────────────────────────────

type Payload = { to: string; vars: EmailVars };

function outboxKey(): Buffer {
  const explicit = process.env.EMAIL_OUTBOX_KEY;
  if (explicit) {
    const key = Buffer.from(explicit, "base64");
    if (key.length !== 32) throw new Error("EMAIL_OUTBOX_KEY must be 32 bytes, base64");
    return key;
  }
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret) throw new Error("Set EMAIL_OUTBOX_KEY (or ACCESS_TOKEN_SECRET) to encrypt the email outbox");
  return Buffer.from(crypto.hkdfSync("sha256", secret, "smartgen", "email-outbox-v1", 32));
}

export function encryptPayload(p: Payload): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", outboxKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(p), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

export function decryptPayload(s: string): Payload {
  const [iv, tag, body] = s.split(".").map((x) => Buffer.from(x, "base64url"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", outboxKey(), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
}

// ── Queue ─────────────────────────────────────────────────────────────────

/** Legacy onboarding and payment emails: already-built HTML, sent through the same queue. */
export async function queueRawEmail(input: { tag: string; to: string; subject: string; html: string; text: string; userId?: string | null }) {
  return queueEmail({
    template: "RAW" as TemplateKey,
    to: input.to,
    language: "en",
    vars: { raw: { tag: input.tag, subject: input.subject, html: input.html, text: input.text } } as any,
    userId: input.userId,
  });
}

export type QueueEmailInput = {
  template: TemplateKey;
  to: string;
  language?: string | null;
  vars: EmailVars;
  /** The user the email is about, for support lookups (not a foreign key). */
  userId?: string | null;
};

/**
 * Queues an email and starts sending it in the background. Never throws: a queue failure is
 * logged and returns null, so the caller's request still succeeds.
 */
export async function queueEmail(input: QueueEmailInput): Promise<string | null> {
  try {
    const to = input.to.trim();
    const row = await runAsSystem(() =>
      prisma.emailOutbox.create({
        data: {
          toHash: hashEmail(to),
          template: input.template,
          language: normaliseLanguage(input.language),
          payload: encryptPayload({ to, vars: input.vars }),
          userId: input.userId ?? null,
          nextAttemptAt: new Date(),
        },
        select: { id: true },
      }),
    );
    kick();
    return row.id;
  } catch (e: any) {
    logger.error({ err: e?.message, template: input.template, userId: input.userId }, "[Mailer] could not queue email");
    return null;
  }
}

/** Starts a worker pass soon, without waiting for it (the first attempt is immediate). */
let kickScheduled = false;
function kick() {
  if (kickScheduled || process.env.EMAIL_AUTOSEND === "false") return;
  kickScheduled = true;
  setImmediate(() => {
    kickScheduled = false;
    runAsSystem(() => processOutbox()).catch((e) => logger.error({ err: e?.message }, "[Mailer] worker pass failed"));
  });
}

// ── Worker ────────────────────────────────────────────────────────────────

type Claimed = { id: string; template: string; language: string; payload: string | null; attempts: number };

/** Removes anything that looks like an email address, so errors can be stored and logged. */
function cleanError(e: any): string {
  const code = e?.code ? `${e.code}: ` : "";
  return (code + String(e?.message ?? e ?? "unknown error")).replace(/[^\s@<>"']+@[^\s@<>"']+/g, "<email>").slice(0, 500);
}

let running: Promise<{ sent: number; retried: number; failed: number }> | null = null;
let rerun = false;

/**
 * One worker pass over every due email. A call during a pass joins it, and another pass follows,
 * so an email queued mid-pass is not left for the next interval.
 */
export function processOutbox(): Promise<{ sent: number; retried: number; failed: number }> {
  if (running) {
    rerun = true;
    return running;
  }
  running = runAsSystem(() => drain()).finally(() => {
    running = null;
    if (rerun) {
      rerun = false;
      kick();
    }
  });
  return running;
}

async function drain() {
  const totals = { sent: 0, retried: 0, failed: 0 };
  for (;;) {
    // Rows claimed here are invisible to other workers (SKIP LOCKED + lease), so each email is sent once.
    const rows = await prisma.$queryRawUnsafe<Claimed[]>(
      `UPDATE email_outbox o
          SET status = 'sending', attempts = o.attempts + 1,
              locked_until = ${NOW_UTC} + interval '${CLAIM_LEASE_SECONDS} seconds', updated_at = ${NOW_UTC}
        WHERE o.id IN (
          SELECT id FROM email_outbox
           WHERE (status = 'pending' AND next_attempt_at <= ${NOW_UTC})
              OR (status = 'sending' AND locked_until < ${NOW_UTC})
           ORDER BY next_attempt_at
           LIMIT ${BATCH}
           FOR UPDATE SKIP LOCKED)
      RETURNING o.id, o.template, o.language, o.payload, o.attempts`,
    );
    if (rows.length === 0) break;
    for (const row of rows) totals[await deliver(row)]++;
  }
  await prisma.$executeRawUnsafe(
    `DELETE FROM email_outbox WHERE status IN ('sent', 'failed') AND updated_at < ${NOW_UTC} - interval '${KEEP_DAYS} days'`,
  );
  return totals;
}

async function deliver(row: Claimed): Promise<"sent" | "retried" | "failed"> {
  try {
    if (!row.payload) throw new PermanentEmailError("payload missing");
    const { to, vars } = decryptPayload(row.payload);
    let rendered: { subject: string; html: string; text: string };
    try {
      const raw = (vars as any).raw;
      rendered = row.template === "RAW" && raw ? raw : await renderEmail(row.template as TemplateKey, row.language, vars);
    } catch (e: any) {
      throw new PermanentEmailError(`render: ${e?.message}`);
    }
    const result = await getEmailProvider().send({
      id: row.id,
      template: row.template === "RAW" ? `RAW:${(vars as any).raw?.tag ?? ""}` : row.template,
      to,
      from: mailFrom(),
      replyTo: replyTo(),
      language: row.language,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    await prisma.$executeRawUnsafe(
      `UPDATE email_outbox SET status = 'sent', payload = NULL, sent_at = ${NOW_UTC}, locked_until = NULL,
              last_error = NULL, provider_message_id = $2, updated_at = ${NOW_UTC} WHERE id = $1`,
      row.id,
      result.id,
    );
    return "sent";
  } catch (e: any) {
    const error = cleanError(e);
    const final = e?.permanent === true || row.attempts >= MAX_ATTEMPTS;
    if (final) {
      await prisma.$executeRawUnsafe(
        `UPDATE email_outbox SET status = 'failed', payload = NULL, locked_until = NULL, last_error = $2, updated_at = ${NOW_UTC} WHERE id = $1`,
        row.id,
        error,
      );
      logger.error({ outboxId: row.id, template: row.template, attempts: row.attempts, err: error }, "[Mailer] email failed for good");
      return "failed";
    }
    const delayMs = RETRY_DELAYS_MS[row.attempts - 1];
    await prisma.$executeRawUnsafe(
      `UPDATE email_outbox SET status = 'pending', locked_until = NULL, last_error = $2,
              next_attempt_at = ${NOW_UTC} + ($3::int * interval '1 millisecond'), updated_at = ${NOW_UTC} WHERE id = $1`,
      row.id,
      error,
      delayMs,
    );
    logger.warn({ outboxId: row.id, template: row.template, attempts: row.attempts, retryInMs: delayMs, err: error }, "[Mailer] send failed, will retry");
    return "retried";
  }
}

/** Starts the background worker (index.ts). Returns a stop function. */
export function startEmailWorker(intervalMs = 15_000): () => void {
  const p = getEmailProvider();
  logger.info(`[Mailer] worker started (provider: ${p.name})`);
  if (p.name === "unconfigured") logger.error("[Mailer] RESEND_API_KEY is not set: emails will fail");
  if (process.env.NODE_ENV === "production" && !process.env.MAIL_FROM) logger.error("[Mailer] MAIL_FROM is not set");
  const timer = setInterval(() => {
    processOutbox().catch((e) => logger.error({ err: e?.message }, "[Mailer] worker pass failed"));
  }, intervalMs);
  timer.unref();
  kick();
  return () => clearInterval(timer);
}
