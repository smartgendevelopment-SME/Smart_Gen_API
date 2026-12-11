/**
 * BE-08 admin review of registration requests: list, approve, reject, branch scoping.
 * Uses the BE-09 fixtures: company T1 (branches a, b, c) and company T2 (branch x); each branch has
 * an ADMIN, MANAGER, TECHNICIAN and FRONT_DESK user, and T1/T2 have a company owner.
 * Every response is checked against docs/api/auth.yaml.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { branchActor, OWNER_T1, OWNER_T2, shopId, T1, userId } from "../rls/fixtures";
import { accessToken, addBe12User, api, db, emailOf, jwt, PASSWORD, startApp, stopApp } from "./harness";

let adminA = "";
let adminB = "";
let techB = "";
let ownerT1 = "";
let ownerT2 = "";

const TO_APPROVE = "be12_rv_approve";
const TO_REJECT = "be12_rv_reject";
const REQ_APPROVE = "be12_req_approve";
const REQ_REJECT = "be12_req_reject";

async function addRequest(id: string, user: string, branch: "a" | "b", role = "TECHNICIAN") {
  await addBe12User(user, { tenant: T1, shop: null, status: "PENDING", active: false });
  await db.query(
    `INSERT INTO staff_registration_requests (id, user_id, tenant_id, shop_id, role, job_title, updated_at)
     VALUES ($1, $2, $3, $4, $5::"UserRole", 'Technician', now() AT TIME ZONE 'UTC')`,
    [id, user, T1, shopId(branch), role],
  );
}

before(async () => {
  await startApp();
  adminA = accessToken(branchActor("a", "ADMIN"));
  adminB = accessToken(branchActor("b", "ADMIN"));
  techB = accessToken(branchActor("b", "TECHNICIAN"));
  ownerT1 = accessToken(OWNER_T1);
  ownerT2 = accessToken(OWNER_T2);
  await addRequest(REQ_APPROVE, TO_APPROVE, "b");
  await addRequest(REQ_REJECT, TO_REJECT, "b");
});
after(stopApp);

const list = (token: string | undefined, query = "", headers: Record<string, string> = {}) =>
  api("GET", `/v1/admin/registrations${query}`, { token, headers });
const ids = (r: { body: any }) => r.body.items.map((i: any) => i.request_id).sort();

describe("GET /v1/admin/registrations (BE-08)", () => {
  test("200: a branch admin sees the pending requests of their branch, oldest first, with paging", async () => {
    const r = await list(adminB);
    assert.equal(r.status, 200);
    assert.deepEqual(ids(r), ["be12_req_approve", "be12_req_reject", "rlst_req_b"]);
    assert.equal(r.body.total, 3);
    assert.equal(r.body.page_size, 20);
    const item = r.body.items.find((i: any) => i.request_id === REQ_APPROVE);
    assert.equal(item.user.email, emailOf(TO_APPROVE));
    assert.deepEqual(item.branch, { id: shopId("b"), name: "Branch b" });
    assert.equal(item.status, "pending");

    const page2 = await list(adminB, "?page=2&page_size=2");
    assert.equal(page2.body.items.length, 1);
    assert.equal(page2.body.total, 3);
  });

  test("200: an admin of another branch sees none of them; the owner sees every branch", async () => {
    assert.deepEqual(ids(await list(adminA)), []);
    assert.equal((await list(ownerT1)).body.total, 3);
  });

  test("X-Branch-Id filters like ?branch_id=, and the query parameter wins", async () => {
    assert.equal((await list(ownerT1, "", { "x-branch-id": shopId("a") })).body.total, 0);
    assert.equal((await list(ownerT1, "", { "x-branch-id": shopId("b") })).body.total, 3);
    assert.equal((await list(ownerT1, `?branch_id=${shopId("b")}`, { "x-branch-id": shopId("a") })).body.total, 3);
  });

  test("403 NOT_BRANCH_ADMIN for a non-admin, and for an admin asking for another branch", async () => {
    const tech = await list(techB);
    assert.equal(tech.status, 403);
    assert.equal(tech.body.code, "NOT_BRANCH_ADMIN");
    const other = await list(adminA, "", { "x-branch-id": shopId("b") });
    assert.equal(other.status, 403);
    assert.equal(other.body.code, "NOT_BRANCH_ADMIN");
  });

  test("422 VALIDATION_ERROR for a bad status or page size", async () => {
    for (const q of ["?status=open", "?page_size=500"]) {
      const r = await list(adminB, q);
      assert.equal(r.status, 422, q);
      assert.equal(r.body.code, "VALIDATION_ERROR");
    }
  });

  test("401 UNAUTHORIZED without a token, 401 SESSION_REVOKED after a password reset", async () => {
    assert.equal((await list(undefined)).body.code, "UNAUTHORIZED");
    await db.query(`UPDATE "User" SET "sessionsValidAfter" = (now() AT TIME ZONE 'UTC') + interval '1 minute' WHERE id = $1`, [userId("c", "ADMIN")]);
    const r = await list(accessToken(branchActor("c", "ADMIN")));
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "SESSION_REVOKED");
  });
});

describe("POST /v1/admin/registrations/{id}/approve (BE-08)", () => {
  const approve = (token: string | undefined, id: string, body: unknown = {}) =>
    api("POST", `/v1/admin/registrations/${id}/approve`, { token, body });

  test("401, 403 NOT_BRANCH_ADMIN (other branch), 404 REQUEST_NOT_FOUND (other company or unknown), 422 unknown field", async () => {
    assert.equal((await approve(undefined, REQ_APPROVE)).body.code, "UNAUTHORIZED");
    const other = await approve(adminA, REQ_APPROVE);
    assert.equal(other.status, 403);
    assert.equal(other.body.code, "NOT_BRANCH_ADMIN");
    for (const [token, id] of [[ownerT2, REQ_APPROVE], [adminB, "be12_req_missing"]]) {
      const r = await approve(token, id);
      assert.equal(r.status, 404);
      assert.equal(r.body.code, "REQUEST_NOT_FOUND");
    }
    const smuggled = await approve(adminB, REQ_APPROVE, { status: "approved" });
    assert.equal(smuggled.status, 422);
    assert.equal(smuggled.body.code, "VALIDATION_ERROR");
  });

  test("200: approved with another role; the applicant can sign in to that branch", async () => {
    const r = await approve(adminB, REQ_APPROVE, { role_key: "front_desk" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { user_id: TO_APPROVE, role: "front_desk", branch_id: shopId("b") });

    const signIn = await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(TO_APPROVE), password: PASSWORD } });
    assert.equal(signIn.status, 200);
    assert.equal(signIn.body.role, "FRONT_DESK");
    assert.deepEqual(signIn.body.branches.map((b: any) => b.id), [shopId("b")]);
  });

  test("409 INVALID_STATE when it is approved again", async () => {
    const r = await approve(adminB, REQ_APPROVE);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "INVALID_STATE");
  });

  test("401 SESSION_REVOKED", async () => {
    const r = await approve(accessToken(branchActor("c", "ADMIN")), REQ_APPROVE);
    assert.equal(r.body.code, "SESSION_REVOKED");
  });
});

describe("POST /v1/admin/registrations/{id}/reject (BE-08)", () => {
  const reject = (token: string | undefined, id: string, body: unknown = { reason: "Not hiring right now" }) =>
    api("POST", `/v1/admin/registrations/${id}/reject`, { token, body });

  test("401, 403, 404 and 422 (reason too short)", async () => {
    assert.equal((await reject(undefined, REQ_REJECT)).body.code, "UNAUTHORIZED");
    assert.equal((await reject(accessToken(branchActor("c", "ADMIN")), REQ_REJECT)).body.code, "SESSION_REVOKED");
    assert.equal((await reject(adminA, REQ_REJECT)).body.code, "NOT_BRANCH_ADMIN");
    assert.equal((await reject(ownerT2, REQ_REJECT)).body.code, "REQUEST_NOT_FOUND");
    const short = await reject(adminB, REQ_REJECT, { reason: "no" });
    assert.equal(short.status, 422);
    assert.equal(short.body.code, "VALIDATION_ERROR");
  });

  test("200: rejected with the reason; sign-in says ACCOUNT_REJECTED and the status shows the reason", async () => {
    const r = await reject(ownerT1, REQ_REJECT);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "rejected");
    assert.equal(r.body.reject_reason, "Not hiring right now");

    const signIn = await api("POST", "/v1/auth/sign-in", { body: { email: emailOf(TO_REJECT), password: PASSWORD } });
    assert.equal(signIn.body.code, "ACCOUNT_REJECTED");
    const status = await api("GET", "/v1/register/status", { token: jwt.signRegistrationToken(TO_REJECT) });
    assert.equal(status.body.status, "rejected");
    assert.equal(status.body.reject_reason, "Not hiring right now");
  });

  test("409 INVALID_STATE when it is rejected again", async () => {
    const r = await reject(adminB, REQ_REJECT);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "INVALID_STATE");
  });
});
