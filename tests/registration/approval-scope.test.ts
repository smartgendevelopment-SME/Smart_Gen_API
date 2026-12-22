/**
 * PR #7 review: an approver can only assign roles and branches within their own scope.
 *
 * Runs against the real Express app (authenticated requests go through BE-09 RLS) and a disposable
 * database (TEST_DATABASE_URL, see tests/setup.ts). Company 1 has branches A and B; company 2 has
 * branch C. Everything this suite creates uses ids starting with `pr7t_` and emails at
 * `@pr7.test`, and is removed before and after the run. Emails are recorded, not sent.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import type { Server } from "http";
import type { AddressInfo } from "net";

const PASSWORD = "Admin#Passw0rd!";
const T1 = "pr7t_tenant1";
const T2 = "pr7t_tenant2";
const A = "pr7t_shopA";
const B = "pr7t_shopB";
const C = "pr7t_shopC";

let server: Server;
let base = "";
let prisma: typeof import("@/db/prisma").prisma;

type Res = { status: number; body: any };

async function api(method: string, path: string, token: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const emailOf = (id: string) => `${id.toLowerCase()}@pr7.test`;

async function addStaff(id: string, tenantId: string, shopId: string, role: string, opts: { superAdmin?: boolean } = {}) {
  await prisma.user.create({
    data: {
      id,
      tenantId,
      shopId,
      fullName: id,
      email: emailOf(id),
      password: await bcrypt.hash(PASSWORD, 4),
      role: role as any,
      status: "APPROVED" as any,
      isActive: true,
      isEmailVerified: true,
      isSuperAdmin: opts.superAdmin ?? false,
    } as any,
  });
  if (role === "ADMIN") {
    await prisma.userBranchRole.create({ data: { userId: id, tenantId, shopId, role: "ADMIN" as any } });
  }
}

/** A pending applicant with a pending request for the given branch. */
async function addRequest(id: string, tenantId: string, shopId: string, role = "TECHNICIAN") {
  await prisma.user.create({
    data: {
      id,
      tenantId,
      fullName: id,
      email: emailOf(id),
      password: await bcrypt.hash(PASSWORD, 4),
      role: role as any,
      status: "PENDING" as any,
      isActive: false,
      isEmailVerified: true,
    } as any,
  });
  const req = await prisma.staffRegistrationRequest.create({
    data: { userId: id, tenantId, shopId, role: role as any, jobTitle: "Technician" },
  });
  return req.id;
}

async function signIn(id: string): Promise<string> {
  const res = await fetch(`${base}/v1/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: emailOf(id), password: PASSWORD }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.session.access_token;
}

async function stateOf(requestId: string) {
  const r = await prisma.staffRegistrationRequest.findUniqueOrThrow({ where: { id: requestId }, include: { user: true } });
  const roles = await prisma.userBranchRole.findMany({ where: { userId: r.userId } });
  return { request: r.status, user: r.user.status, role: r.user.role, branchRoles: roles.map((x) => `${x.shopId}:${x.role}`) };
}

async function purge() {
  const users = await prisma.user.findMany({ where: { id: { startsWith: "pr7t_" } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.authAuditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { actorId: { in: ids } }] } });
  await prisma.emailLog.deleteMany({ where: { userId: { in: ids } } });
  const { hashEmail } = await import("@/services/auth/loginAttempt.service");
  await prisma.loginAttempt.deleteMany({ where: { emailHash: { in: ids.map((id) => hashEmail(emailOf(id))) } } });
  await prisma.staffRegistrationRequest.deleteMany({ where: { userId: { in: ids } } });
  await prisma.userBranchRole.deleteMany({ where: { userId: { in: ids } } });
  await prisma.refreshToken.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.shop.deleteMany({ where: { id: { in: [A, B, C] } } });
  await prisma.tenant.deleteMany({ where: { id: { in: [T1, T2] } } });
}

let adminA = "";
let owner = "";

before(async () => {
  process.env.SIGN_IN_IP_LIMIT = "100000";
  ({ prisma } = await import("@/db/prisma"));
  const { transporter } = await import("@/config/email.config");
  (transporter as any).sendMail = async () => ({ messageId: "test" });
  await purge();
  await prisma.tenant.create({ data: { id: T1, name: "PR7 company 1" } });
  await prisma.tenant.create({ data: { id: T2, name: "PR7 company 2" } });
  await prisma.shop.create({ data: { id: A, tenantId: T1, shopCode: "PR7TA", name: "PR7 A" } as any });
  await prisma.shop.create({ data: { id: B, tenantId: T1, shopCode: "PR7TB", name: "PR7 B" } as any });
  await prisma.shop.create({ data: { id: C, tenantId: T2, shopCode: "PR7TC", name: "PR7 C" } as any });
  await addStaff("pr7t_adminA", T1, A, "ADMIN");
  await addStaff("pr7t_owner", T1, A, "ADMIN", { superAdmin: true });

  const app = (await import("@/app")).default;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  adminA = await signIn("pr7t_adminA");
  owner = await signIn("pr7t_owner");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((r) => setTimeout(r, 200)); // let the background result emails finish
  await purge();
  await prisma.$disconnect();
});

const PENDING = { request: "PENDING", user: "PENDING" };

describe("approve: the approver's own scope", () => {
  test("a branch admin can't approve or reject a request for another branch (403), nothing changes", async () => {
    const id = await addRequest("pr7t_appB", T1, B);
    const approve = await api("POST", `/v1/admin/registrations/${id}/approve`, adminA, {});
    assert.equal(approve.status, 403);
    assert.equal(approve.body.code, "NOT_BRANCH_ADMIN");
    const reject = await api("POST", `/v1/admin/registrations/${id}/reject`, adminA, { reason: "Not one of ours, sorry" });
    assert.equal(reject.status, 403);
    assert.equal(reject.body.code, "NOT_BRANCH_ADMIN");
    assert.deepEqual(await stateOf(id), { ...PENDING, role: "TECHNICIAN", branchRoles: [] });
  });

  test("a request in another company is not found (404)", async () => {
    const id = await addRequest("pr7t_appC", T2, C);
    const r = await api("POST", `/v1/admin/registrations/${id}/approve`, adminA, {});
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "REQUEST_NOT_FOUND");
    assert.equal((await stateOf(id)).request, "PENDING");
  });

  test("the branch can't be chosen: an extra branch_id in the body is refused (422)", async () => {
    const id = await addRequest("pr7t_appA1", T1, A);
    const r = await api("POST", `/v1/admin/registrations/${id}/approve`, adminA, { role_key: "technician", branch_id: B });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "VALIDATION_ERROR");
    assert.equal((await stateOf(id)).request, "PENDING");
  });

  test("a branch admin can't grant ADMIN through role_key (403 ADMIN_ROLE_NOT_ALLOWED)", async () => {
    const id = await addRequest("pr7t_appA2", T1, A);
    const r = await api("POST", `/v1/admin/registrations/${id}/approve`, adminA, { role_key: "admin" });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "ADMIN_ROLE_NOT_ALLOWED");
    assert.deepEqual(await stateOf(id), { ...PENDING, role: "TECHNICIAN", branchRoles: [] });
  });

  test("a branch admin approves in their own branch with a non-admin role; the role lands on the request's branch", async () => {
    const id = await addRequest("pr7t_appA3", T1, A);
    const r = await api("POST", `/v1/admin/registrations/${id}/approve`, adminA, { role_key: "front_desk" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.branch_id, A);
    assert.equal(r.body.role, "front_desk");
    assert.deepEqual(await stateOf(id), { request: "APPROVED", user: "APPROVED", role: "FRONT_DESK", branchRoles: [`${A}:FRONT_DESK`] });
    const audit = await prisma.authAuditLog.findFirst({ where: { userId: "pr7t_appA3", event: "REQUEST_APPROVED" } });
    assert.equal(audit?.actorId, "pr7t_adminA");
  });

  test("the company owner (super admin) can approve in any branch and grant ADMIN", async () => {
    const id = await addRequest("pr7t_appB2", T1, B);
    const r = await api("POST", `/v1/admin/registrations/${id}/approve`, owner, { role_key: "admin" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await stateOf(id), { request: "APPROVED", user: "APPROVED", role: "ADMIN", branchRoles: [`${B}:ADMIN`] });
  });
});
