/**
 * BE-11: renders every email template in every language to reports/email-preview/ (HTML + text),
 * with an index page. Open reports/email-preview/index.html in a browser.
 *   npm run email:preview
 */
import fs from "fs";
import path from "path";
import { appLink, renderEmail } from "@/services/email/templates/render";
import { LANGUAGES, TEMPLATES } from "@/services/email/templates/strings";
import { SAMPLE_VARS } from "./email-samples";

const OUT = path.resolve(__dirname, "../reports/email-preview");

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const rows: string[] = [];
  for (const t of TEMPLATES) {
    const cells: string[] = [];
    for (const lang of LANGUAGES) {
      const r = await renderEmail(t, lang, SAMPLE_VARS(t, appLink));
      fs.writeFileSync(path.join(OUT, `${t}.${lang}.html`), r.html);
      fs.writeFileSync(path.join(OUT, `${t}.${lang}.txt`), `Subject: ${r.subject}\n\n${r.text}\n`);
      cells.push(`<td><a href="${t}.${lang}.html">${lang} HTML</a> · <a href="${t}.${lang}.txt">text</a><br><small>${r.subject.replace(/</g, "&lt;")}</small></td>`);
    }
    rows.push(`<tr><th>${t}</th>${cells.join("")}</tr>`);
  }
  fs.writeFileSync(
    path.join(OUT, "index.html"),
    `<!doctype html><meta charset="utf-8"><title>SmartGen emails</title><style>body{font-family:sans-serif}td,th{padding:8px;border:1px solid #ddd;vertical-align:top;text-align:left}</style><h1>SmartGen email templates</h1><table><tr><th></th>${LANGUAGES.map((l) => `<th>${l}</th>`).join("")}</tr>${rows.join("")}</table>`,
  );
  console.log(`Wrote ${TEMPLATES.length * LANGUAGES.length} emails to ${OUT}/index.html`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
