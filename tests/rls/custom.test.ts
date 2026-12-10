/**
 * BE-09 tests for the hand-written policies (kind=custom) and the service-role-only tables
 * (kind=system) of rls/role_matrix.json, plus the helper functions.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { loadMatrix } from "@/rls/generate-policies";
import {
  APPLICANT_ID, asUser, attempt, branchActor, cleanup, DISABLED, MULTI, OWNER_T1, OWNER_T2, REQUEST_ID, seed, shopId,
  T1, T2, testDatabaseUrl, userId,
} from "./fixtures";

const db = new Client({ connectionString: testDatabaseUrl() });
before(async () => {
  await db.connect();
  await seed(db);
});
after(async () => {
  await cleanup(db);
  await db.end();
});

const ids = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows.map((r) => r.id).sort();
const FD_A = branchActor("a", "FRONT_DESK").id;
const TECH_A = branchActor("a", "TECHNICIAN").id;
const MGR_A = branchActor("a", "MANAGER").id;
const ADMIN_A = branchActor("a", "ADMIN").id;
const ADMIN_B = branchActor("b", "ADMIN").id;
const CUST_A = branchActor("a", "CUSTOMER").id;

describe("helpers", () => {
  test("auth_role / auth_tenant_id / is_admin / auth_branch_ids", async () => {
    await asUser(db, FD_A, async () => {
      const { rows } = await db.query(`SELECT auth_role() r, auth_tenant_id() t, is_admin() a, auth_branch_ids() b`);
      assert.deepEqual(rows[0], { r: "FRONT_DESK", t: T1, a: false, b: [shopId("a")] });
    });
    await asUser(db, OWNER_T1.id, async () => {
      const { rows } = await db.query(`SELECT is_admin() a, auth_branch_ids() b`);
      assert.deepEqual(rows[0], { a: true, b: [shopId("a"), shopId("b"), shopId("c")] });
    });
    await asUser(db, MULTI.id, async () => {
      const { rows } = await db.query(`SELECT auth_branch_ids('{MANAGER}') m, auth_branch_ids('{TECHNICIAN}') t`);
      assert.deepEqual(rows[0], { m: [shopId("b")], t: [shopId("a")] });
    });
  });

  test("no user, an unknown user and a disabled user get nothing", async () => {
    for (const who of ["", "rlst_nobody", DISABLED.id]) {
      await asUser(db, who, async () => {
        const { rows } = await db.query(`SELECT auth_user_id() u, auth_branch_ids() b, (SELECT count(*)::int FROM "Customer") c`);
        assert.deepEqual(rows[0], { u: null, b: [], c: 0 }, `as "${who}"`);
      });
    }
  });
});

describe("Tenant and Shop", () => {
  test("staff see only their company and their own branch; the owner sees every branch of the company", async () => {
    await asUser(db, FD_A, async () => {
      assert.deepEqual(await ids(`SELECT id FROM "Tenant" WHERE id LIKE 'rlst%'`), [T1]);
      assert.deepEqual(await ids(`SELECT id FROM "Shop" WHERE id LIKE 'rlst%'`), [shopId("a")]);
    });
    await asUser(db, OWNER_T1.id, async () => {
      assert.deepEqual(await ids(`SELECT id FROM "Shop" WHERE id LIKE 'rlst%'`), [shopId("a"), shopId("b"), shopId("c")]);
    });
    await asUser(db, CUST_A, async () => {
      assert.deepEqual(await ids(`SELECT id FROM "Tenant" WHERE id LIKE 'rlst%'`), []);
      assert.deepEqual(await ids(`SELECT id FROM "Shop" WHERE id LIKE 'rlst%'`), []);
    });
  });

  test("branch ADMIN edits only their branch; managers edit none; only the owner creates branches", async () => {
    await asUser(db, ADMIN_A, async () => {
      assert.deepEqual(await attempt(db, `UPDATE "Shop" SET name = name WHERE id = $1`, [shopId("a")]), { rows: 1 });
      assert.deepEqual(await attempt(db, `UPDATE "Shop" SET name = name WHERE id = $1`, [shopId("b")]), { rows: 0 });
      const r = await attempt(db, `INSERT INTO "Shop" (id, "shopCode", "tenantId", name, "updatedAt") VALUES ('rlst_s_new', 'RLST-N', $1, 'n', now())`, [T1]);
      assert.equal("error" in r && r.error, "42501");
    });
    await asUser(db, MGR_A, async () => {
      assert.deepEqual(await attempt(db, `UPDATE "Shop" SET name = name WHERE id = $1`, [shopId("a")]), { rows: 0 });
    });
    await asUser(db, OWNER_T1.id, async () => {
      const ok = await attempt(db, `INSERT INTO "Shop" (id, "shopCode", "tenantId", name, "updatedAt") VALUES ('rlst_s_new', 'RLST-N', $1, 'n', now()) RETURNING id`, [T1]);
      assert.deepEqual(ok, { rows: 1 });
      const other = await attempt(db, `INSERT INTO "Shop" (id, "shopCode", "tenantId", name, "updatedAt") VALUES ('rlst_s_new2', 'RLST-N2', $1, 'n', now())`, [T2]);
      assert.equal("error" in other && other.error, "42501");
      assert.deepEqual(await attempt(db, `UPDATE "Shop" SET name = name WHERE id = $1`, [shopId("x")]), { rows: 0 });
    });
  });
});

describe("User (profiles)", () => {
  test("staff see themselves and colleagues of their branch only", async () => {
    await asUser(db, TECH_A, async () => {
      const seen = await ids(`SELECT id FROM "User" WHERE id LIKE 'rlst%'`);
      assert.ok(seen.includes(TECH_A) && seen.includes(ADMIN_A));
      assert.ok(seen.every((id) => !id.startsWith("rlst_u_b_") && !id.startsWith("rlst_u_c_") && !id.startsWith("rlst_u_x_")), `leaked: ${seen}`);
      assert.ok(!seen.includes(APPLICANT_ID), "an applicant to branch b is not visible in branch a");
    });
    await asUser(db, OWNER_T1.id, async () => {
      const seen = await ids(`SELECT id FROM "User" WHERE id LIKE 'rlst%'`);
      assert.ok(seen.some((id) => id.startsWith("rlst_u_c_")));
      assert.ok(seen.every((id) => !id.startsWith("rlst_u_x_") && id !== OWNER_T2.id), "never another company");
    });
  });

  test("a user may edit their own profile but not their own role, branch or status", async () => {
    await asUser(db, TECH_A, async () => {
      assert.deepEqual(await attempt(db, `UPDATE "User" SET "fullName" = 'me' WHERE id = $1`, [TECH_A]), { rows: 1 });
      const r = await attempt(db, `UPDATE "User" SET role = 'ADMIN' WHERE id = $1`, [TECH_A]);
      assert.equal("error" in r && r.error, "42501");
      const s = await attempt(db, `UPDATE "User" SET "shopId" = $2 WHERE id = $1`, [TECH_A, shopId("b")]);
      assert.equal("error" in s && s.error, "42501");
      assert.deepEqual(await attempt(db, `UPDATE "User" SET "fullName" = 'x' WHERE id = $1`, [MGR_A]), { rows: 0 });
    });
  });

  test("branch ADMIN manages users of their branch only and cannot grant super admin", async () => {
    await asUser(db, ADMIN_A, async () => {
      assert.deepEqual(await attempt(db, `UPDATE "User" SET role = 'MANAGER' WHERE id = $1`, [TECH_A]), { rows: 1 });
      assert.deepEqual(await attempt(db, `UPDATE "User" SET role = 'MANAGER' WHERE id = $1`, [userId("b", "TECHNICIAN")]), { rows: 0 });
      const moved = await attempt(db, `UPDATE "User" SET "shopId" = $2 WHERE id = $1`, [FD_A, shopId("b")]);
      assert.equal("error" in moved && moved.error, "42501", "cannot move a user into a branch they do not administer");
      const sa = await attempt(db, `UPDATE "User" SET "isSuperAdmin" = true WHERE id = $1`, [MGR_A]);
      assert.equal("error" in sa && sa.error, "42501");
      const tenant = await attempt(db, `UPDATE "User" SET "tenantId" = $2 WHERE id = $1`, [MGR_A, T2]);
      assert.equal("error" in tenant && tenant.error, "42501");
      assert.deepEqual(await attempt(db, `DELETE FROM "User" WHERE id = $1`, [ADMIN_A]), { rows: 0 }, "never self");
      const created = await attempt(
        db,
        `INSERT INTO "User" (id, "tenantId", "shopId", "fullName", password, role, "updatedAt") VALUES ('rlst_u_new', $1, $2, 'n', 'x', 'TECHNICIAN', now()) RETURNING id`,
        [T1, shopId("a")],
      );
      assert.deepEqual(created, { rows: 1 });
      const elsewhere = await attempt(
        db,
        `INSERT INTO "User" (id, "tenantId", "shopId", "fullName", password, role, "updatedAt") VALUES ('rlst_u_new2', $1, $2, 'n', 'x', 'TECHNICIAN', now())`,
        [T1, shopId("b")],
      );
      assert.equal("error" in elsewhere && elsewhere.error, "42501");
    });
  });
});

describe("registration requests and branch roles (BE-07 / BE-08 under RLS)", () => {
  test("only the admin of the requested branch sees and approves a request", async () => {
    await asUser(db, ADMIN_A, async () => {
      assert.deepEqual(await ids(`SELECT id FROM staff_registration_requests WHERE id = $1`, [REQUEST_ID]), []);
      assert.deepEqual(await attempt(db, `UPDATE staff_registration_requests SET status = 'APPROVED' WHERE id = $1`, [REQUEST_ID]), { rows: 0 });
      const grant = await attempt(db, `INSERT INTO user_branch_roles (id, user_id, tenant_id, shop_id, role) VALUES ('rlst_ubr_x', $1, $2, $3, 'TECHNICIAN')`, [APPLICANT_ID, T1, shopId("b")]);
      assert.equal("error" in grant && grant.error, "42501");
    });
    await asUser(db, ADMIN_B, async () => {
      // The full approve transaction of BE-08, as branch b's admin.
      assert.deepEqual(await ids(`SELECT id FROM staff_registration_requests WHERE id = $1 FOR UPDATE`, [REQUEST_ID]), [REQUEST_ID]);
      assert.deepEqual(await attempt(db, `UPDATE staff_registration_requests SET status = 'APPROVED', reviewed_by_id = $2 WHERE id = $1`, [REQUEST_ID, ADMIN_B]), { rows: 1 });
      assert.deepEqual(
        await attempt(db, `INSERT INTO user_branch_roles (id, user_id, tenant_id, shop_id, role) VALUES ('rlst_ubr_app', $1, $2, $3, 'TECHNICIAN') RETURNING id`, [APPLICANT_ID, T1, shopId("b")]),
        { rows: 1 },
      );
      assert.deepEqual(await attempt(db, `UPDATE "User" SET status = 'APPROVED', "isActive" = true, "shopId" = $2 WHERE id = $1 RETURNING id`, [APPLICANT_ID, shopId("b")]), { rows: 1 });
      assert.deepEqual(
        await attempt(db, `INSERT INTO auth_audit_logs (id, event, email_hash, tenant_id, user_id, actor_id) VALUES ('rlst_aal_new', 'REQUEST_APPROVED', 'h', $1, $2, $3)`, [T1, APPLICANT_ID, ADMIN_B]),
        { rows: 1 },
      );
    });
  });
});

describe("audit logs", () => {
  test("written only as yourself, never updated or deleted, read by admins by branch", async () => {
    await asUser(db, MGR_A, async () => {
      const forged = await attempt(db, `INSERT INTO auth_audit_logs (id, event, email_hash, tenant_id, actor_id) VALUES ('rlst_aal_f', 'REQUEST_APPROVED', 'h', $1, $2)`, [T1, ADMIN_A]);
      assert.equal("error" in forged && forged.error, "42501");
      assert.deepEqual(await ids(`SELECT id FROM auth_audit_logs WHERE id LIKE 'rlst%'`), []);
      assert.deepEqual(await attempt(db, `INSERT INTO "AuditLog" (id, "tenantId", "adminId", "flagName", "oldVal", "newVal") VALUES ('rlst_al_m', $1, $2, 'f', false, true)`, [T1, MGR_A]), { rows: 1 });
    });
    await asUser(db, TECH_A, async () => {
      const r = await attempt(db, `INSERT INTO "AuditLog" (id, "tenantId", "adminId", "flagName", "oldVal", "newVal") VALUES ('rlst_al_t', $1, $2, 'f', false, true)`, [T1, TECH_A]);
      assert.equal("error" in r && r.error, "42501");
    });
    await asUser(db, OWNER_T1.id, async () => {
      assert.deepEqual(await ids(`SELECT id FROM auth_audit_logs WHERE id LIKE 'rlst%'`), ["rlst_aal_t1", "rlst_aal_t1b"]);
      assert.deepEqual(await ids(`SELECT id FROM "AuditLog" WHERE id LIKE 'rlst%'`), ["rlst_AuditLog_t1"]);
      // BE-10 append-only: the privilege is revoked, so even the owner's request is refused outright.
      for (const sql of [
        `UPDATE auth_audit_logs SET reason = 'x' WHERE id = 'rlst_aal_t1'`,
        `DELETE FROM auth_audit_logs WHERE id = 'rlst_aal_t1'`,
        `TRUNCATE auth_audit_logs`,
        `UPDATE admin_audit_logs SET action = 'x'`,
        `DELETE FROM admin_audit_logs`,
      ]) {
        const r = await attempt(db, sql);
        assert.equal("error" in r && r.error, "42501", sql);
      }
    });
    await asUser(db, ADMIN_A, async () => {
      assert.deepEqual(await ids(`SELECT id FROM auth_audit_logs WHERE id LIKE 'rlst%'`), ["rlst_aal_t1"], "events of their branch only");
    });
    await asUser(db, TECH_A, async () => {
      assert.deepEqual(await ids(`SELECT id FROM auth_audit_logs WHERE id LIKE 'rlst%'`), [], "non-admins read nothing");
    });
  });
});

describe("company-wide rows", () => {
  test("a notification without a branch is visible to the company's staff only", async () => {
    for (const [who, visible] of [[FD_A, true], [branchActor("c", "TECHNICIAN").id, true], [CUST_A, false], [OWNER_T2.id, false]] as const) {
      await asUser(db, who, async () => {
        assert.deepEqual(await ids(`SELECT id FROM "Notification" WHERE id = 'rlst_Notification_t1wide'`), visible ? ["rlst_Notification_t1wide"] : [], who);
      });
    }
  });
});

describe("service-role-only tables", () => {
  const systemTables = Object.entries(loadMatrix().tables).filter(([, r]) => r.kind === "system").map(([t]) => t);
  for (const table of systemTables) {
    test(`${table}: no access for app users`, async () => {
      await asUser(db, OWNER_T1.id, async () => {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM "${table}"`);
        assert.equal(rows[0].n, 0);
        const del = await attempt(db, `DELETE FROM "${table}"`);
        assert.deepEqual(del, { rows: 0 });
      });
    });
  }
});
