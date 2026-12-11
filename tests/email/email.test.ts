/**
 * BE-11 email templates and delivery.
 *  - every template renders in English, Sinhala and Tamil, with an HTML and a plain-text part,
 *    escaped variables, links on APP_URL and nothing secret in the subject;
 *  - the flows queue the right email in the user's language, and the links work;
 *  - when the provider is down the API still answers, the email is retried after 1, 5 and 30
 *    minutes, then marked failed and logged; nothing secret stays in the outbox;
 *  - the Resend provider sends what Resend expects.
 * The worker is run by hand here (EMAIL_AUTOSEND=false), so each step is deterministic.
 */
process.env.EMAIL_AUTOSEND = "false";

import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { branchActor, shopId, T1, userId } from "../rls/fixtures";
import { accessToken, addBe12User, api, db, emailOf, hashCode, idemKey, jwt, PASSWORD, startApp, stopApp } from "../auth/harness";
import type * as MailerModule from "@/services/email/mailer";
import type * as RenderModule from "@/services/email/templates/render";
import { LANGUAGES, TEMPLATES } from "@/services/email/templates/strings";

let mailer: typeof MailerModule;
let render: typeof RenderModule;
let sent: MailerModule.OutgoingEmail[];

before(async () => {
  await startApp();
  mailer = await import("@/services/email/mailer");
  render = await import("@/services/email/templates/render");
  sent = mailer.memoryProvider.sent;
});
after(stopApp);
afterEach(() => {
  mailer.setEmailProvider(null);
  sent.length = 0;
});

const SINHALA = /[඀-෿]/;
const TAMIL = /[஀-௿]/;

function sampleVars(t: string): RenderModule.EmailVars {
  const link = render.appLink("/x", { token: "SECRET-TOKEN-123" });
  const base = { name: "Kasun <script>alert(1)</script>", link };
  switch (t) {
    case "RESET_PASSWORD": return { ...base, expires_in: 30 };
    case "VERIFY_EMAIL": return { ...base, code: "482913", expires_in: 10 };
    case "REQUEST_RECEIVED":
    case "REQUEST_APPROVED": return { ...base, branch: "Kandy", role: "technician" };
    case "REQUEST_REJECTED": return { ...base, branch: "Kandy", reason: "Not <b>hiring</b>" };
    case "ADMIN_NEW_REQUEST": return { ...base, requester: "Nimal", requester_email: "nimal@example.com", branch: "Kandy", role: "front_desk", note: "Hi" };
    case "INVITATION": return { link, inviter: "Nimal", company: "Fix It", branch: "Kandy", role: "admin", expires_at: "2026-12-20T10:00:00Z" };
    default: return base;
  }
}

describe("Templates (7 + invitation) x 3 languages", () => {
  for (const t of TEMPLATES) {
    for (const lang of LANGUAGES) {
      test(`${t} / ${lang}`, async () => {
        const vars = sampleVars(t);
        const r = await render.renderEmail(t, lang, vars);
        assert.ok(r.subject.length > 0);
        assert.ok(!r.subject.includes("SECRET-TOKEN-123") && !r.subject.includes("482913"), "no token or code in the subject");
        assert.ok(!/\{\w+\}/.test(r.subject + r.html + r.text), "every placeholder filled");
        assert.match(r.html, new RegExp(`<html lang="${lang}"`));
        assert.match(r.html, /name="viewport"/, "mobile viewport");
        assert.ok(r.html.includes(vars.link!.replace(/&/g, "&amp;")), "link in the HTML");
        assert.ok(r.text.includes(vars.link!), "link in the plain text");
        assert.ok(!r.html.includes("<script>"), "variables are escaped");
        if (lang === "si") assert.match(r.subject + r.text, SINHALA);
        if (lang === "ta") assert.match(r.subject + r.text, TAMIL);
        if (lang === "en") assert.ok(!SINHALA.test(r.text) && !TAMIL.test(r.text));
        if (vars.code) assert.ok(r.html.includes(vars.code) && r.text.includes(vars.code));
      });
    }
  }

  test("an unknown language falls back to English; roles are translated", async () => {
    const r = await render.renderEmail("REQUEST_APPROVED", "fr", sampleVars("REQUEST_APPROVED"));
    assert.match(r.subject, /You're approved/);
    const si = await render.renderEmail("REQUEST_APPROVED", "si", sampleVars("REQUEST_APPROVED"));
    assert.ok(si.text.includes("කාර්මික ශිල්පී"), "technician in Sinhala");
  });

  test("a missing variable or a link off APP_URL is refused", async () => {
    await assert.rejects(render.renderEmail("RESET_PASSWORD", "en", { link: render.appLink("/x") }), /expires_in/);
    await assert.rejects(render.renderEmail("RESET_PASSWORD", "en", { link: "https://evil.example/x", expires_in: 30 }), /APP_URL/);
  });
});

/** Runs the worker until nothing is due. */
const work = () => mailer.processOutbox();
async function outboxRows(where = "true", values: unknown[] = []) {
  return (await db.query(`SELECT * FROM email_outbox WHERE ${where} ORDER BY created_at`, values)).rows;
}
const tokenFrom = (link: string) => new URL(link).searchParams.get("token")!;
const linkIn = (text: string) => text.match(/https?:\/\/\S+/)![0];

describe("Scenario: a Sinhala user resets their password", () => {
  test("the reset email is sent in Sinhala, and its link works", async () => {
    const id = "be12_em_si";
    await addBe12User(id);
    await db.query(`UPDATE "User" SET preferred_language = 'si' WHERE id = $1`, [id]);

    const r = await api("POST", "/v1/auth/forgot-password", { body: { email: emailOf(id) }, headers: { "x-forwarded-for": "198.18.1.1" } });
    assert.equal(r.status, 200);
    // The reset is prepared after the response; wait for its outbox row.
    for (let i = 0; i < 100 && (await outboxRows("template = 'RESET_PASSWORD' AND user_id = $1", [id])).length === 0; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    await work();

    const mail = sent.find((m) => m.template === "RESET_PASSWORD" && m.to === emailOf(id))!;
    assert.ok(mail, "email sent");
    assert.equal(mail.language, "si");
    assert.match(mail.subject, SINHALA);
    assert.match(mail.html, /<html lang="si"/);
    const link = linkIn(mail.text);
    assert.ok(link.startsWith(`${render.appBaseUrl()}/auth/reset-password?token=`), link);
    const valid = await api("GET", `/v1/auth/reset/validate?token=${encodeURIComponent(tokenFrom(link))}`);
    assert.equal(valid.status, 200, "the link in the email works");

    const [row] = await outboxRows("user_id = $1 AND template = 'RESET_PASSWORD'", [id]);
    assert.equal(row.status, "sent");
    assert.equal(row.payload, null, "recipient and link removed once sent");
    assert.equal(row.attempts, 1);

    // Using the link: PASSWORD_CHANGED follows, also in Sinhala.
    const done = await api("POST", "/v1/auth/reset", { body: { token: tokenFrom(link), new_password: "Nava!Mura#2027" } });
    assert.equal(done.status, 204);
    for (let i = 0; i < 100 && !(await outboxRows("template = 'PASSWORD_CHANGED' AND user_id = $1", [id])).length; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    await work();
    const changed = sent.find((m) => m.template === "PASSWORD_CHANGED" && m.to === emailOf(id))!;
    assert.equal(changed.language, "si");
    assert.equal(linkIn(changed.text), `${render.appBaseUrl()}/auth/forgot-password`);
  });
});

describe("Scenario: the provider is down", () => {
  test("the API answers at once; retries after 1, 5 and 30 min; then failed and logged", async () => {
    let calls = 0;
    mailer.setEmailProvider({
      name: "down",
      async send() {
        calls++;
        throw new Error("connect ECONNREFUSED api.resend.com for nobody@be12.test");
      },
    });
    const id = "be12_em_down";
    await addBe12User(id);

    const started = Date.now();
    const r = await api("POST", "/v1/auth/forgot-password", { body: { email: emailOf(id) }, headers: { "x-forwarded-for": "198.18.1.2" } });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - started < 2000, "response not held up by the email");

    let rows: any[] = [];
    for (let i = 0; i < 100 && rows.length === 0; i++) {
      rows = await outboxRows("user_id = $1", [id]);
      if (!rows.length) await new Promise((res) => setTimeout(res, 20));
    }
    const rowId = rows[0].id;
    const row = async () => (await outboxRows("id = $1", [rowId]))[0];
    const dueNow = () => db.query(`UPDATE email_outbox SET next_attempt_at = next_attempt_at - interval '1 hour' WHERE id = $1`, [rowId]);
    const delayMin = (x: any) => Math.round((x.next_attempt_at.getTime() - x.updated_at.getTime()) / 60_000);

    await work();
    let x = await row();
    assert.equal(x.status, "pending");
    assert.equal(x.attempts, 1);
    assert.equal(delayMin(x), 1, "first retry after 1 minute");
    assert.ok(!x.last_error.includes("@"), "no email address in the stored error");
    assert.match(x.last_error, /ECONNREFUSED/);

    await work();
    assert.equal(calls, 1, "not retried before it is due");

    await dueNow();
    await work();
    x = await row();
    assert.equal(x.attempts, 2);
    assert.equal(delayMin(x), 5, "second retry after 5 minutes");

    await dueNow();
    await work();
    x = await row();
    assert.equal(x.attempts, 3);
    assert.equal(delayMin(x), 30, "third retry after 30 minutes");

    await dueNow();
    await work();
    x = await row();
    assert.equal(x.status, "failed");
    assert.equal(x.attempts, 4);
    assert.equal(x.payload, null, "nothing secret kept for a failed email");

    await dueNow();
    await work();
    assert.equal(calls, 4, "1 attempt + 3 retries, then no more");
  });

  test("an error that retrying cannot fix fails at once", async () => {
    mailer.setEmailProvider({
      name: "bad",
      async send() {
        throw new mailer.PermanentEmailError("Invalid `to` field");
      },
    });
    const outboxId = await mailer.queueEmail({ template: "PASSWORD_CHANGED", to: "be12_x@be12.test", vars: { link: mailer.appLink("/auth/forgot-password") } });
    await work();
    const [x] = await outboxRows("id = $1", [outboxId]);
    assert.equal(x.status, "failed");
    assert.equal(x.attempts, 1);
  });

  test("a send that died mid-way (worker crash) is picked up again after the lease", async () => {
    const outboxId = await mailer.queueEmail({ template: "PASSWORD_CHANGED", to: "be12_y@be12.test", vars: { link: mailer.appLink("/auth/forgot-password") } });
    await db.query(`UPDATE email_outbox SET status = 'sending', attempts = 1, locked_until = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE id = $1`, [outboxId]);
    await work();
    const [x] = await outboxRows("id = $1", [outboxId]);
    assert.equal(x.status, "sent");
    assert.equal(sent.filter((m) => m.id === outboxId).length, 1);
  });

  test("queueing never throws, and the stored payload is encrypted", async () => {
    const outboxId = await mailer.queueEmail({
      template: "RESET_PASSWORD",
      to: "be12_z@be12.test",
      vars: { link: mailer.appLink("/auth/reset-password", { token: "PLAIN-TOKEN-XYZ" }), expires_in: 30 },
    });
    const [x] = await outboxRows("id = $1", [outboxId]);
    assert.ok(!x.payload.includes("PLAIN-TOKEN-XYZ") && !x.payload.includes("be12_z"), "encrypted at rest");
    assert.equal(mailer.decryptPayload(x.payload).to, "be12_z@be12.test");
    assert.equal(x.to_hash.length > 20, true);
    // An unknown template still queues (no throw); the worker fails it without sending.
    assert.ok(await mailer.queueEmail({ template: "NOPE" as any, to: "be12_n@be12.test", vars: {} }));
    await work();
    assert.equal((await outboxRows("template = 'NOPE'"))[0].status, "failed");
  });
});

describe("Each Auth / Register step queues its email in the user's language", () => {
  test("sign-up (VERIFY_EMAIL with the code), request (REQUEST_RECEIVED + ADMIN_NEW_REQUEST), approval", async () => {
    // BE-05 sign-up in Tamil
    const signUp = await api("POST", "/v1/register/account", {
      body: { full_name: "Tamil User", email: emailOf("be12_em_ta"), phone: "+94 71 555 0101", password: PASSWORD, role: "technician", language: "ta" },
      headers: { "idempotency-key": idemKey() },
    });
    assert.equal(signUp.status, 201);
    const userIdTa = signUp.body.user_id;
    await work();
    const verify = sent.find((m) => m.template === "VERIFY_EMAIL" && m.to === emailOf("be12_em_ta"))!;
    assert.equal(verify.language, "ta");
    const code = verify.text.match(/\b\d{6}\b/)![0];
    assert.equal((await db.query(`SELECT code_hash FROM email_verifications WHERE user_id = $1`, [userIdTa])).rows[0].code_hash, hashCode(code), "the emailed code is the stored one");
    assert.equal((await api("POST", "/v1/register/verify", { body: { user_id: userIdTa, code } })).status, 200, "and it works");

    // BE-07 request, choosing Sinhala this time: the account's email language follows.
    const req = await api("POST", "/v1/register/request", {
      token: jwt.signRegistrationToken(userIdTa),
      headers: { "idempotency-key": idemKey() },
      body: { role: "technician", company_id: T1, branch_id: shopId("b"), job_title: "Tech", preferred_language: "si" },
    });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    await new Promise((res) => setTimeout(res, 50)); // admin notification is queued after the response
    await work();
    const received = sent.find((m) => m.template === "REQUEST_RECEIVED" && m.to === emailOf("be12_em_ta"))!;
    assert.equal(received.language, "si");
    assert.ok(received.text.includes("Branch b"));
    const adminMails = sent.filter((m) => m.template === "ADMIN_NEW_REQUEST");
    assert.ok(adminMails.some((m) => m.to === `${userId("b", "ADMIN")}@rls.test`), "branch admins told");
    assert.ok(adminMails.every((m) => linkIn(m.text).startsWith(`${render.appBaseUrl()}/staff/requests`)));

    // BE-08 approval
    sent.length = 0;
    const approve = await api("POST", `/v1/admin/registrations/${req.body.request_id}/approve`, { token: accessToken(branchActor("b", "ADMIN")), body: {} });
    assert.equal(approve.status, 200);
    for (let i = 0; i < 100 && !(await outboxRows("template = 'REQUEST_APPROVED'")).length; i++) await new Promise((res) => setTimeout(res, 20));
    await work();
    const approved = sent.find((m) => m.template === "REQUEST_APPROVED")!;
    assert.equal(approved.language, "si");
    assert.equal(linkIn(approved.text), `${render.appBaseUrl()}/sign-in`);
  });
});

describe("Resend provider", () => {
  const email: MailerModule.OutgoingEmail = {
    id: "outbox1", template: "RESET_PASSWORD", to: "a@example.com", from: "SmartGen <no-reply@smartgen.lk>",
    subject: "Reset", html: "<p>x</p>", text: "x", language: "si",
  };
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("sends from, to, subject, HTML, plain text, language header and a stable idempotency key", async () => {
    let req: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = (async (url: any, init: any) => {
      req = { url: String(url), init };
      return new Response(JSON.stringify({ id: "re_123" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as any;
    const r = await mailer.resendProvider("re_test_key").send(email);
    assert.equal(r.id, "re_123");
    assert.equal(req!.url, "https://api.resend.com/emails");
    const headers = new Headers(req!.init.headers as any);
    assert.equal(headers.get("authorization"), "Bearer re_test_key");
    assert.equal(headers.get("idempotency-key"), "outbox-outbox1");
    const body = JSON.parse(String(req!.init.body));
    assert.deepEqual(body.to, ["a@example.com"]);
    assert.equal(body.from, email.from);
    assert.equal(body.subject, "Reset");
    assert.equal(body.text, "x");
    assert.equal(body.headers["Content-Language"], "si");
  });

  test("a validation error is permanent; a server error is retried", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ name: "validation_error", message: "Invalid `to` field", statusCode: 422 }), {
        status: 422,
        headers: { "content-type": "application/json" },
      })) as any;
    await assert.rejects(mailer.resendProvider("k").send(email), (e: any) => e.permanent === true);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ name: "internal_server_error", message: "boom", statusCode: 500 }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as any;
    await assert.rejects(mailer.resendProvider("k").send(email), (e: any) => e.permanent !== true);
  });
});
