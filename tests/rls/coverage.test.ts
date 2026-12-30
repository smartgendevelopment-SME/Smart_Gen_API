/**
 * BE-09 guard rails:
 *  - every table in the database has RLS enabled and is listed in rls/role_matrix.json
 *    (a new Prisma model without a matrix entry fails here: "policies missing on a new table")
 *  - every allowed matrix cell has a policy in the database
 *  - rls/policies.sql is exactly what the generator produces from the matrix (no hand edits, no drift)
 *  - app_user cannot bypass RLS
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { Client } from "pg";
import { generateSql, groupIsEmpty, loadMatrix, OPERATIONS, POLICIES_PATH } from "@/rls/generate-policies";
import { testDatabaseUrl } from "./fixtures";

const matrix = loadMatrix();
const db = new Client({ connectionString: testDatabaseUrl() });
before(() => db.connect());
after(() => db.end());

const IGNORED = new Set(["_prisma_migrations"]);

test("every table has row-level security enabled", async () => {
  const { rows } = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity`);
  const off = rows.map((r) => r.tablename).filter((t) => !IGNORED.has(t));
  assert.deepEqual(off, [], `RLS is off on: ${off.join(", ")}`);
});

test("every table is in the role matrix, and every matrix table exists", async () => {
  const { rows } = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  const inDb = rows.map((r) => r.tablename).filter((t) => !IGNORED.has(t)).sort();
  const inMatrix = Object.keys(matrix.tables).sort();
  assert.deepEqual(inDb.filter((t) => !inMatrix.includes(t)), [], "tables missing from rls/role_matrix.json");
  assert.deepEqual(inMatrix.filter((t) => !inDb.includes(t)), [], "matrix lists tables that do not exist");
});

test("every allowed matrix cell has a policy, and refused cells have none", async () => {
  const { rows } = await db.query(`SELECT tablename, cmd FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE 'rls\\_%'`);
  const have = new Set(rows.map((r) => `${r.tablename}:${String(r.cmd).toLowerCase()}`));
  for (const [table, rule] of Object.entries(matrix.tables)) {
    if (rule.kind === "system") {
      assert.ok(!OPERATIONS.some((op) => have.has(`${table}:${op}`)), `${table} is service-role only but has a policy`);
      continue;
    }
    if (rule.kind !== "branch" && rule.kind !== "child" && rule.kind !== "company") continue;
    for (const op of OPERATIONS) {
      const allowed: boolean = !groupIsEmpty(matrix, rule[op]);
      assert.equal(have.has(`${table}:${op}`), allowed, `${table} ${op}: policy ${allowed ? "missing" : "should not exist"}`);
    }
  }
});

test("rls/policies.sql is up to date with rls/role_matrix.json (run `npm run rls:generate`)", () => {
  assert.equal(fs.readFileSync(POLICIES_PATH, "utf8"), generateSql(matrix));
});

test("the RLS role cannot bypass row-level security", async () => {
  const { rows } = await db.query(`SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = $1`, [matrix.db_role]);
  assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false, rolcanlogin: false });
});

test("policies evaluate the helpers once per statement, not once per row", async () => {
  const { rows } = await db.query(`SELECT qual FROM pg_policies WHERE policyname = 'rls_Customer_select'`);
  assert.match(rows[0].qual, /\(\s*SELECT auth_branch_ids/i);
});
