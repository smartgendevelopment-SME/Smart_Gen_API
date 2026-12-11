/**
 * BE-11 staging check: sends every template (or one) in every language (or one) to a real inbox
 * through the configured provider (Resend when RESEND_API_KEY is set), using sample data.
 *   npm run email:send-test -- --to you@gmail.com [--template RESET_PASSWORD] [--lang si]
 * Links point at APP_URL with sample tokens, so they open the right pages but won't reset anything.
 */
import "dotenv/config";
import { appLink, getEmailProvider, processOutbox, queueEmail } from "@/services/email/mailer";
import { LANGUAGES, TEMPLATES, type TemplateKey } from "@/services/email/templates/strings";
import { prisma } from "@/db/prisma";
import { SAMPLE_VARS } from "./email-samples";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

(async () => {
  process.env.EMAIL_AUTOSEND = "false";
  const to = arg("to");
  if (!to) throw new Error("--to <email> is required");
  const templates = (arg("template") ? [arg("template")] : TEMPLATES) as TemplateKey[];
  const langs = arg("lang") ? [arg("lang")!] : [...LANGUAGES];
  console.log(`Provider: ${getEmailProvider().name}; sending ${templates.length * langs.length} emails to ${to}`);
  for (const t of templates) for (const l of langs) await queueEmail({ template: t, to, language: l, vars: SAMPLE_VARS(t, appLink) });
  console.log(await processOutbox());
  await prisma.$disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
