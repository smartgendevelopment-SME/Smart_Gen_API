/**
 * BE-13 admin setup and company configuration: the ticket scenarios end to end, through the real
 * Express app and Prisma client running under RLS.
 *
 * Uses the BE-09 fixtures (companies T1 with branches a/b/c and T2 with branch x) plus a brand
 * new company T3 with no branches, departments or settings, for the derived setup status.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import sharp from "sharp";
import { addUser, branchActor, cleanup, insert, OWNER_T1, OWNER_T2, seed, shopId, T1, T2, testDatabaseUrl, userId, type Actor } from "../rls/fixtures";

const T3 = "rlsa_t3";
const OWNER_T3: Actor = { id: "rlsa_u_t3_owner", label: "T3 owner", tenant: T3, branchRoles: {} };
const ADMIN_A = branchActor("a", "ADMIN");
const TECH_A = branchActor("a", "TECHNICIAN");
const PASSWORD = "Str0ng!Invite#Pass";

const db = new Client({ connectionString: testDatabaseUrl() });
let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;
let signAccessToken: typeof import("@/utils/jwt.util").signAccessToken;
const mails: Array<{ to: string; html: string }> = [];

async function cleanupT3() {
  await db.query(`DELETE FROM admin_audit_logs WHERE company_id = $1`, [T3]);
  await db.query(`DELETE FROM invitations WHERE tenant_id = $1`, [T3]);
  await db.query(`DELETE FROM "Tenant" WHERE id = $1`, [T3]);
}

before(async () => {
  await db.connect();
  await seed(db);
  await cleanupT3();
  await insert(db, "Tenant", { id: T3, name: "Fresh Co", updatedAt: { sql: "now()" } });
  await addUser(db, { id: OWNER_T3.id, tenant: T3, shop: null, role: "ADMIN", superAdmin: true });

  const app = (await import("@/app")).default;
  ({ prisma } = await import("@/db/prisma"));
  ({ signAccessToken } = await import("@/utils/jwt.util"));
  const { transporter } = await import("@/config/email.config");
  const send = transporter.sendMail.bind(transporter);
  (transporter as any).sendMail = (msg: any) => {
    mails.push({ to: String(msg.to), html: String(msg.html ?? "") });
    return send(msg);
  };
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${origin}/api/v1`;
  process.env.APP_URL = origin; // signed file URLs point back at this server
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  await cleanupT3();
  await cleanup(db);
  await db.end();
  const { deleteObject } = await import("@/services/storage/storage.service");
  await deleteObject("company-assets", `company/${T1}/logo.png`).catch(() => undefined);
});

function token(actor: Actor) {
  const branch = Object.keys(actor.branchRoles)[0];
  return signAccessToken({
    sub: actor.id,
    email: `${actor.id}@rls.test`,
    role: (Object.values(actor.branchRoles)[0] ?? "ADMIN") as any,
    tenantId: actor.tenant,
    shopId: branch ? shopId(branch as any) : (null as any),
  });
}

async function call(actor: Actor | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (actor) headers.authorization = `Bearer ${token(actor)}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function upload(actor: Actor, bytes: Buffer, type = "image/png", name = "logo.png") {
  const form = new FormData();
  form.append("logo", new Blob([new Uint8Array(bytes)], { type }), name);
  const res = await fetch(`${base}/admin/company/logo`, { method: "POST", headers: { authorization: `Bearer ${token(actor)}` }, body: form });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const step = (setup: any, key: string) => setup.steps.find((s: any) => s.key === key);
const audits = async (company: string, action: string) =>
  (await db.query(`SELECT * FROM admin_audit_logs WHERE company_id = $1 AND action = $2`, [company, action])).rows;

/** The token from the newest invitation email sent to `to` (emails go out in the background). */
async function inviteToken(to: string, after = 0): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const mail = mails.slice(after).reverse().find((m) => m.to === to);
    const match = mail?.html.match(/accept-invite\?token=([A-Za-z0-9_\-%]+)/);
    if (match) return decodeURIComponent(match[1]);
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no invitation email to ${to}`);
}

describe("Setup status is derived from the data", () => {
  test("Given a new company with no branches, Then branches = todo; after the first branch it is done", async () => {
    let r = await call(OWNER_T3, "GET", "/admin/setup");
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ["admin", "company", "dismissed", "done_count", "next_step_key", "steps", "total"]);
    assert.equal(r.body.total, 5);
    assert.equal(r.body.done_count, 0);
    assert.equal(r.body.next_step_key, "company_profile");
    assert.equal(step(r.body, "branches").status, "todo");

    const b = await call(OWNER_T3, "POST", "/admin/branches", { name: "Kandy", code: "kdy", invoice_code: "k1", address: "1 Hill St" });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(b.body.code, "KDY");

    r = await call(OWNER_T3, "GET", "/admin/setup");
    assert.equal(step(r.body, "branches").status, "done");
    assert.ok(step(r.body, "branches").completed_at);
    assert.equal((await audits(T3, "SETUP_STEP_COMPLETED")).length, 1);
    assert.equal((await audits(T3, "BRANCH_CREATED")).length, 1);

    // PR #8 review: SETUP_STEP_COMPLETED is written once, when the step flips, not on every GET.
    await call(OWNER_T3, "GET", "/admin/setup");
    await call(OWNER_T3, "GET", "/admin/setup");
    assert.equal((await audits(T3, "SETUP_STEP_COMPLETED")).length, 1);
  });

  test("A step goes back to todo when its data is removed (departments)", async () => {
    const d = await call(OWNER_T3, "POST", "/admin/departments", { name: "Repair" });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    assert.equal(step((await call(OWNER_T3, "GET", "/admin/setup")).body, "departments").status, "done");

    assert.equal((await call(OWNER_T3, "DELETE", `/admin/departments/${d.body.id}`)).status, 204);
    const s = step((await call(OWNER_T3, "GET", "/admin/setup")).body, "departments");
    assert.equal(s.status, "todo");
    assert.equal(s.completed_at, null);
    assert.equal((await audits(T3, "SETUP_STEP_REOPENED")).length, 1);
  });

  test("company_profile needs name + address; business_settings needs a saved row; team can be skipped", async () => {
    const company = (await call(OWNER_T3, "GET", "/admin/company")).body;
    const put = await call(OWNER_T3, "PUT", "/admin/company", { name: "Fresh Co", address: "1 Main St, Kandy", vat_registered: false, updated_at: company.updated_at });
    assert.equal(put.status, 200, JSON.stringify(put.body));

    const settings = await call(OWNER_T3, "PUT", "/admin/business-settings", { vat_rate: 18, invoice_numbering: "per_branch", invoice_prefix: "inv" });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal(settings.body.currency, "LKR");
    assert.equal(settings.body.timezone, "Asia/Colombo");

    assert.equal((await call(OWNER_T3, "POST", "/admin/setup/steps/branches/skip")).status, 422);
    const skipped = await call(OWNER_T3, "POST", "/admin/setup/steps/team/skip");
    assert.equal(skipped.status, 200);
    assert.equal(step(skipped.body, "team").skipped, true);

    const r = (await call(OWNER_T3, "GET", "/admin/setup")).body;
    assert.deepEqual(
      Object.fromEntries(r.steps.map((s: any) => [s.key, s.status])),
      { company_profile: "done", branches: "done", departments: "todo", team: "done", business_settings: "done" },
    );
    assert.equal(r.next_step_key, "departments");
    assert.equal(r.dismissed, false);
    const dismissed = await call(OWNER_T3, "POST", "/admin/setup/dismiss");
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.dismissed, true);
    assert.equal((await call(OWNER_T3, "GET", "/admin/setup")).body.dismissed, true);
    assert.equal((await audits(T3, "SETUP_DISMISSED")).length, 1);
  });
});

describe("Company profile and business settings", () => {
  test("Given vat_registered = true and TIN missing, Then 422 TIN_REQUIRED", async () => {
    const company = (await call(OWNER_T1, "GET", "/admin/company")).body;
    const r = await call(OWNER_T1, "PUT", "/admin/company", { name: "T1 Co", address: "x", vat_registered: true, updated_at: company.updated_at });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "TIN_REQUIRED");
  });

  test("An update based on an old updated_at is refused with 409 STALE_UPDATE", async () => {
    const company = (await call(OWNER_T1, "GET", "/admin/company")).body;
    const ok = await call(OWNER_T1, "PUT", "/admin/company", { name: "T1 Co", address: "2 Lake Rd", tin: "TIN-12345", vat_registered: true, updated_at: company.updated_at });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const stale = await call(OWNER_T1, "PUT", "/admin/company", { name: "T1 Other", address: "x", vat_registered: false, updated_at: company.updated_at });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "STALE_UPDATE");
    const [audit] = await audits(T1, "COMPANY_UPDATED");
    assert.equal(audit.actor_id, OWNER_T1.id);
    assert.deepEqual(audit.changes.address, [null, "2 Lake Rd"]);
  });

  test("Business settings reject an unknown invoice numbering mode", async () => {
    const r = await call(OWNER_T1, "PUT", "/admin/business-settings", { vat_rate: 18, invoice_numbering: "random", invoice_prefix: "INV" });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "VALIDATION_ERROR");
  });
});

describe("Invoice numbering lock (PR #8 review)", () => {
  test("once invoices exist, numbering, prefix, next number and branch invoice codes can't change; other settings can", async () => {
    let cur = (await call(OWNER_T2, "GET", "/admin/business-settings")).body;
    const base = { vat_rate: 18, invoice_numbering: "per_branch", invoice_prefix: "INV", next_invoice_no: 100, currency: "LKR", default_language: "en", timezone: "Asia/Colombo" };
    const first = await call(OWNER_T2, "PUT", "/admin/business-settings", { ...base, ...(cur.updated_at ? { updated_at: cur.updated_at } : {}) });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.invoice_settings_locked, false);

    const { markInvoicingStarted } = await import("@/services/admin/company.service");
    await prisma.$transaction((tx) => markInvoicingStarted(tx, T2));
    cur = (await call(OWNER_T2, "GET", "/admin/business-settings")).body;
    assert.equal(cur.invoice_settings_locked, true);

    for (const change of [{ invoice_numbering: "company" }, { invoice_prefix: "BILL" }, { next_invoice_no: 1 }]) {
      const r = await call(OWNER_T2, "PUT", "/admin/business-settings", { ...base, ...change, updated_at: cur.updated_at });
      assert.equal(r.status, 409, JSON.stringify(change));
      assert.equal(r.body.code, "INVOICE_SETTINGS_LOCKED");
      assert.deepEqual(r.body.fields, Object.keys(change));
    }
    const vat = await call(OWNER_T2, "PUT", "/admin/business-settings", { ...base, vat_rate: 15, updated_at: cur.updated_at });
    assert.equal(vat.status, 200, "VAT and the other settings stay editable");

    const branch = (await call(OWNER_T2, "GET", "/admin/branches")).body.items.find((b: any) => b.id === shopId("x"));
    const inv = await call(OWNER_T2, "PATCH", `/admin/branches/${branch.id}`, { invoice_code: "ZZ9", updated_at: branch.updated_at });
    assert.equal(inv.status, 409);
    assert.equal(inv.body.code, "INVOICE_SETTINGS_LOCKED");
    const name = await call(OWNER_T2, "PATCH", `/admin/branches/${branch.id}`, { name: "Renamed X", updated_at: branch.updated_at });
    assert.equal(name.status, 200, "the branch name stays editable");
  });

  test("settings validation: VAT 0-100, 3-letter currency, IANA time zone, allowed language", async () => {
    const base = { vat_rate: 18, invoice_numbering: "per_branch", invoice_prefix: "INV" };
    for (const bad of [{ vat_rate: 100.01 }, { vat_rate: -1 }, { currency: "LK" }, { currency: "LKR1" }, { timezone: "Mars/Olympus" }, { default_language: "fr" }]) {
      const r = await call(OWNER_T1, "PUT", "/admin/business-settings", { ...base, ...bad });
      assert.equal(r.status, 422, JSON.stringify(bad));
      assert.equal(r.body.code, "VALIDATION_ERROR");
    }
  });
});

describe("Company logo", () => {
  test("Given a 3 MB file, Then 413 FILE_TOO_LARGE", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big);
    const r = await upload(OWNER_T1, big);
    assert.equal(r.status, 413);
    assert.equal(r.body.code, "FILE_TOO_LARGE");
  });

  test("Given a non-image (even when it claims image/png), Then 415 UNSUPPORTED_TYPE", async () => {
    const r = await upload(OWNER_T1, Buffer.from("<svg onload=alert(1)>"), "image/png");
    assert.equal(r.status, 415);
    assert.equal(r.body.code, "UNSUPPORTED_TYPE");
  });

  test("An SVG is refused with 415, whatever type it claims", async () => {
    const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    for (const type of ["image/svg+xml", "image/png"]) {
      const r = await upload(OWNER_T1, svg, type, "logo.svg");
      assert.equal(r.status, 415, type);
      assert.equal(r.body.code, "UNSUPPORTED_TYPE");
    }
  });

  test("A JPEG with EXIF is stored as company/{id}/logo.png without metadata, behind a 1 h signed URL", async () => {
    const jpeg = await sharp({ create: { width: 64, height: 32, channels: 3, background: "#c00" } })
      .withExif({ IFD0: { Copyright: "secret-gps" } })
      .jpeg()
      .toBuffer();
    assert.ok((await sharp(jpeg).metadata()).exif, "fixture should carry EXIF");

    const r = await upload(OWNER_T1, jpeg, "image/jpeg", "logo.jpg");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const expiresIn = new Date(r.body.expires_at).getTime() - Date.now();
    assert.ok(expiresIn > 3500_000 && expiresIn <= 3600_000);

    const { rows } = await db.query(`SELECT "logoPath" FROM "Tenant" WHERE id = $1`, [T1]);
    assert.equal(rows[0].logoPath, `company/${T1}/logo.png`);

    const file = await fetch(r.body.logo_url);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "image/png");
    const meta = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.exif, undefined);

    const tampered = await fetch(r.body.logo_url.replace(T1, T2));
    assert.equal(tampered.status, 403);
  });
});

describe("Branches", () => {
  test("Given a branch with open jobs, When an Admin deactivates it, Then 409 BRANCH_IN_USE", async () => {
    const list = await call(OWNER_T1, "GET", "/admin/branches");
    const a = list.body.items.find((b: any) => b.id === shopId("a"));
    const r = await call(OWNER_T1, "PATCH", `/admin/branches/${shopId("a")}`, { status: "inactive", updated_at: a.updated_at });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "BRANCH_IN_USE");
    assert.ok(r.body.open_jobs >= 1);
  });

  test("Duplicate branch and invoice codes are refused per company", async () => {
    const first = await call(OWNER_T1, "POST", "/admin/branches", { name: "Galle", code: "GAL", invoice_code: "G" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const code = await call(OWNER_T1, "POST", "/admin/branches", { name: "Galle 2", code: "gal", invoice_code: "G2" });
    assert.equal(code.body.code, "BRANCH_CODE_TAKEN");
    // PR #8 review: trimmed and case-insensitive.
    const spaced = await call(OWNER_T1, "POST", "/admin/branches", { name: "Galle 4", code: "  Gal ", invoice_code: " g4 " });
    assert.equal(spaced.status, 409);
    assert.equal(spaced.body.code, "BRANCH_CODE_TAKEN");
    const invSpaced = await call(OWNER_T1, "POST", "/admin/branches", { name: "Galle 5", code: "GAL5", invoice_code: " g " });
    assert.equal(invSpaced.body.code, "INVOICE_CODE_TAKEN");
    const inv = await call(OWNER_T1, "POST", "/admin/branches", { name: "Galle 3", code: "GAL3", invoice_code: "g" });
    assert.equal(inv.body.code, "INVOICE_CODE_TAKEN");
    // Another company may use the same codes.
    assert.equal((await call(OWNER_T2, "POST", "/admin/branches", { name: "Galle", code: "GAL", invoice_code: "G" })).status, 201);
  });

  test("A branch admin sees only their own branches; a company owner only their company", async () => {
    const mine = await call(ADMIN_A, "GET", "/admin/branches");
    assert.deepEqual(mine.body.items.map((b: any) => b.id), [shopId("a")]);
    const other = (await call(OWNER_T1, "GET", "/admin/branches")).body.items.find((b: any) => b.id === shopId("b"));
    assert.equal((await call(ADMIN_A, "PATCH", `/admin/branches/${shopId("b")}`, { name: "Mine now", updated_at: other.updated_at })).status, 403);
    assert.equal((await call(OWNER_T2, "PATCH", `/admin/branches/${shopId("b")}`, { name: "Mine now", updated_at: other.updated_at })).status, 404);
  });

  test("GET /me/branches lists a non-admin's own branches", async () => {
    const r = await call(TECH_A, "GET", "/me/branches");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items.map((b: any) => b.id), [shopId("a")]);
  });
});

describe("Invitations", () => {
  const email = "new.tech@rlsa.test";
  let inviteId = "";
  let departmentId = "";

  test("Given an Admin invites a Technician and the invitee registers with the link, Then the account is active without approval", async () => {
    const dep = await call(OWNER_T1, "GET", "/admin/departments");
    departmentId = dep.body.items[0].id;
    const sent = mails.length;
    const inv = await call(ADMIN_A, "POST", "/admin/invitations", { email, role: "technician", branch_id: shopId("a"), department_id: departmentId });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    inviteId = inv.body.id;
    const tok = await inviteToken(email, sent);

    const { rows } = await db.query(`SELECT token_hash FROM invitations WHERE id = $1`, [inviteId]);
    assert.notEqual(rows[0].token_hash, tok, "only the hash is stored");

    const preview = await call(null, "GET", `/invitations/${encodeURIComponent(tok)}`);
    assert.equal(preview.status, 200);

    const acc = await call(null, "POST", "/invitations/accept", { token: tok, full_name: "New Tech", password: PASSWORD });
    assert.equal(acc.status, 201, JSON.stringify(acc.body));
    assert.equal(acc.body.status, "approved");
    const user = (await db.query(`SELECT * FROM "User" WHERE email = $1`, [email])).rows[0];
    assert.equal(user.status, "APPROVED");
    assert.equal(user.isActive, true);
    assert.equal(user.role, "TECHNICIAN");
    assert.equal(user.shopId, shopId("a"));
    assert.equal(user.tenantId, T1);
    const ud = await db.query(`SELECT 1 FROM user_departments WHERE user_id = $1 AND department_id = $2 AND branch_id = $3`, [user.id, departmentId, shopId("a")]);
    assert.equal(ud.rowCount, 1);
    assert.equal((await audits(T1, "INVITE_ACCEPTED")).length, 1);

    // The invite cannot be used again.
    const again = await call(null, "POST", "/invitations/accept", { token: tok, full_name: "Someone Else", password: PASSWORD });
    assert.equal(again.status, 410);
    assert.equal(again.body.code, "INVITE_INVALID");
  });

  test("Accept takes role, branch and email only from the invitation; two parallel accepts: exactly one succeeds", async () => {
    const to = "kandy.tech@rlsa.test";
    const sent = mails.length;
    const inv = await call(ADMIN_A, "POST", "/admin/invitations", { email: to, role: "technician", branch_id: shopId("a") });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    const tok = await inviteToken(to, sent);

    for (const extra of [{ role: "admin" }, { branch_id: shopId("b") }, { email: "someone@else.test" }]) {
      const r = await call(null, "POST", "/invitations/accept", { token: tok, full_name: "Kandy Tech", password: PASSWORD, ...extra });
      assert.equal(r.status, 422, JSON.stringify(extra));
    }

    const [a, b] = await Promise.all([
      call(null, "POST", "/invitations/accept", { token: tok, full_name: "Kandy Tech", password: PASSWORD }),
      call(null, "POST", "/invitations/accept", { token: tok, full_name: "Kandy Tech", password: PASSWORD }),
    ]);
    assert.equal([a, b].filter((r) => r.status === 201).length, 1, `${a.status} ${b.status}`);
    const loser = a.status === 201 ? b : a;
    assert.ok(["INVITE_INVALID", "USER_EXISTS"].includes(loser.body.code), JSON.stringify(loser.body));
    const users = (await db.query(`SELECT role, "shopId", status FROM "User" WHERE email = $1`, [to])).rows;
    assert.deepEqual(users, [{ role: "TECHNICIAN", shopId: shopId("a"), status: "APPROVED" }]);
  });

  test("One open invite per email + branch; revoke and resend invalidate the old link", async () => {
    const to = "second@rlsa.test";
    const sent = mails.length;
    const first = await call(OWNER_T1, "POST", "/admin/invitations", { email: to, role: "front_desk", branch_id: shopId("b") });
    assert.equal(first.status, 201);
    const tok1 = await inviteToken(to, sent);
    const dup = await call(OWNER_T1, "POST", "/admin/invitations", { email: to.toUpperCase(), role: "front_desk", branch_id: shopId("b") });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "INVITE_EXISTS");

    const sent2 = mails.length;
    assert.equal((await call(OWNER_T1, "POST", `/admin/invitations/${first.body.id}/resend`)).status, 200);
    const tok2 = await inviteToken(to, sent2);
    assert.notEqual(tok1, tok2);
    assert.equal((await call(null, "GET", `/invitations/${encodeURIComponent(tok1)}`)).status, 410);
    assert.equal((await call(null, "GET", `/invitations/${encodeURIComponent(tok2)}`)).status, 200);

    const revoked = await call(OWNER_T1, "DELETE", `/admin/invitations/${first.body.id}`);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.status, "revoked");
    assert.equal((await call(null, "GET", `/invitations/${encodeURIComponent(tok2)}`)).status, 410);
    assert.equal((await call(OWNER_T1, "DELETE", `/admin/invitations/${first.body.id}`)).body.code, "INVITE_NOT_OPEN");
    for (const action of ["INVITE_CREATED", "INVITE_RESENT", "INVITE_REVOKED"]) assert.ok((await audits(T1, action)).length >= 1, action);
  });

  test("A branch admin cannot invite into another branch; an existing account is refused", async () => {
    assert.equal((await call(ADMIN_A, "POST", "/admin/invitations", { email: "x@rlsa.test", role: "technician", branch_id: shopId("b") })).status, 403);
    const dup = await call(OWNER_T1, "POST", "/admin/invitations", { email: `${userId("a", "TECHNICIAN")}@rls.test`, role: "technician", branch_id: shopId("a") });
    assert.equal(dup.body.code, "USER_EXISTS");
  });

  test("At most 50 invitation emails per company per day: 429 INVITE_LIMIT_REACHED", async () => {
    for (let i = 0; i < 50; i++) {
      await insert(db, "admin_audit_logs", { id: `rlsa_lim_${i}`, company_id: T2, action: "INVITE_CREATED", entity_type: "invitation" });
    }
    const r = await call(OWNER_T2, "POST", "/admin/invitations", { email: "limit@rlsa.test", role: "technician", branch_id: shopId("x") });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, "INVITE_LIMIT_REACHED");
  });
});

describe("Given a non-admin calls any admin setup endpoint, Then 403", () => {
  const endpoints: Array<[string, string]> = [
    ["GET", "/admin/setup"], ["POST", "/admin/setup/dismiss"], ["POST", "/admin/setup/steps/team/skip"],
    ["GET", "/admin/company"], ["PUT", "/admin/company"], ["POST", "/admin/company/logo"],
    ["GET", "/admin/business-settings"], ["PUT", "/admin/business-settings"],
    ["GET", "/admin/branches"], ["POST", "/admin/branches"], ["PATCH", "/admin/branches/x"],
    ["GET", "/admin/departments"], ["POST", "/admin/departments"], ["PATCH", "/admin/departments/x"], ["DELETE", "/admin/departments/x"],
    ["GET", "/admin/invitations"], ["POST", "/admin/invitations"], ["DELETE", "/admin/invitations/x"], ["POST", "/admin/invitations/x/resend"],
  ];
  for (const actor of [TECH_A, branchActor("a", "MANAGER"), branchActor("a", "FRONT_DESK")]) {
    test(`as ${actor.label}`, async () => {
      for (const [method, path] of endpoints) {
        const r = await call(actor, method, path, method === "GET" || method === "DELETE" ? undefined : {});
        assert.equal(r.status, 403, `${method} ${path} -> ${r.status}`);
      }
    });
  }

  test("A branch admin is refused on the company-level endpoints", async () => {
    for (const [method, path] of [["GET", "/admin/setup"], ["PUT", "/admin/company"], ["POST", "/admin/branches"], ["POST", "/admin/departments"]]) {
      const r = await call(ADMIN_A, method, path, method === "GET" ? undefined : {});
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.equal(r.body.code, "NOT_COMPANY_ADMIN");
    }
  });

  test("Without a token: 401", async () => {
    assert.equal((await call(null, "GET", "/admin/setup")).status, 401);
  });
});
