/**
 * BE-09 permission matrix tests, generated from rls/role_matrix.json.
 *
 * For every actor (4 branches x 5 roles, both company owners, a multi-branch user and a disabled
 * user) and every branch/child table, checks at the SQL level, exactly as the API runs queries:
 *   SELECT  sees exactly the rows of the branches where the actor's role is allowed
 *   INSERT  into each of the 4 branches succeeds only where allowed (else RLS error 42501)
 *   UPDATE  of each branch's row affects 1 row only where allowed (else 0)
 *   DELETE  of each branch's row affects 1 row only where allowed (else 0)
 * Every check runs in a transaction that is rolled back.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { loadMatrix, OPERATIONS, OWNER_GROUP, rolesOf, type Operation } from "@/rls/generate-policies";
import {
  allActors, asUser, attempt, BRANCH_KEYS, COMPANIES, companyRowFor, companyRowId, insertSql, ONE_ROW_PER_BRANCH,
  ONE_ROW_PER_COMPANY, OWNER_T1, OWNER_T2, rowFor, rowId, seed, cleanup, shopId, testDatabaseUrl, type Actor, type BranchKey,
} from "./fixtures";

const matrix = loadMatrix();
const db = new Client({ connectionString: testDatabaseUrl() });

before(async () => {
  await db.connect();
  await seed(db);
});
after(async () => {
  await cleanup(db);
  await db.end();
});

/** Branches where the matrix lets this actor perform op on table. */
function allowedBranches(actor: Actor, group: string): BranchKey[] {
  const roles = rolesOf(matrix, group);
  return BRANCH_KEYS.filter((b) => {
    const role = actor.branchRoles[b];
    return role !== undefined && roles.includes(role);
  });
}

const sortKeys = (keys: string[]) => [...keys].sort();
const branchOfRowId = (table: string, id: string) => id.slice(`rlst_${table}_`.length);

const ruleTables = Object.entries(matrix.tables).filter(
  (e): e is [string, Extract<(typeof matrix.tables)[string], { kind: "branch" | "child" }>] =>
    e[1].kind === "branch" || e[1].kind === "child",
);

for (const actor of allActors()) {
  describe(`as ${actor.label}`, () => {
    for (const [table, rule] of ruleTables) {
      test(`${table}: ${OPERATIONS.map((op) => `${op}=${rule[op]}`).join(" ")}`, async () => {
        await asUser(db, actor.id, async () => {
          const expected = Object.fromEntries(OPERATIONS.map((op) => [op, sortKeys(allowedBranches(actor, rule[op]))])) as Record<Operation, string[]>;

          // SELECT: exactly the allowed branches' rows, never another company's.
          const { rows } = await db.query(`SELECT id FROM "${table}" WHERE id = ANY($1)`, [BRANCH_KEYS.map((b) => rowId(table, b))]);
          const seen = sortKeys(rows.map((r) => branchOfRowId(table, r.id)));
          assert.deepEqual(seen, expected.select, `SELECT ${table}: saw branches [${seen}], expected [${expected.select}]`);

          for (const b of BRANCH_KEYS) {
            const may = (op: Operation) => expected[op].includes(b);

            // INSERT
            if (ONE_ROW_PER_BRANCH.has(table)) {
              await db.query(`RESET ROLE`);
              await db.query(`DELETE FROM "${table}" WHERE id = $1`, [rowId(table, b)]);
              await db.query(`SET LOCAL ROLE app_user`);
            }
            const ins = insertSql(table, rowFor(table, `rlst_new_${table}_${b}`, b, actor.id));
            const insert = await attempt(db, ins.text, ins.values);
            if (may("insert")) assert.deepEqual(insert, { rows: 1 }, `INSERT ${table} into branch ${b} should be allowed`);
            else assert.equal("error" in insert && insert.error, "42501", `INSERT ${table} into branch ${b} should be refused, got ${JSON.stringify(insert)}`);
            if (ONE_ROW_PER_BRANCH.has(table)) continue; // the branch row was removed for the insert test

            // UPDATE (a no-op change: only the policies decide whether the row is reached)
            const update = await attempt(db, `UPDATE "${table}" SET id = id WHERE id = $1`, [rowId(table, b)]);
            assert.deepEqual(update, { rows: may("update") ? 1 : 0 }, `UPDATE ${table} in branch ${b}`);

            // DELETE (a foreign-key refusal means RLS let the row through: count it as allowed)
            const del = await attempt(db, `DELETE FROM "${table}" WHERE id = $1`, [rowId(table, b)]);
            const deleted = "rows" in del ? del.rows === 1 : ["23503", "23001"].includes(del.error);
            if ("error" in del && !["23503", "23001"].includes(del.error)) assert.fail(`DELETE ${table} in branch ${b}: ${del.message}`);
            assert.equal(deleted, may("delete"), `DELETE ${table} in branch ${b} should be ${may("delete") ? "allowed" : "refused"}`);
          }
        });
      });
    }
  });
}

// BE-13 company-wide tables: a row belongs to a company, not a branch.
const companyTables = Object.entries(matrix.tables).filter(
  (e): e is [string, Extract<(typeof matrix.tables)[string], { kind: "company" }>] => e[1].kind === "company",
);
const OWNERS = new Set([OWNER_T1.id, OWNER_T2.id]);

/** Does the group let this actor act on their own company's rows? */
function companyAllows(actor: Actor, group: string): boolean {
  if (group === OWNER_GROUP) return OWNERS.has(actor.id);
  const roles = rolesOf(matrix, group);
  return Object.values(actor.branchRoles).some((r) => r !== undefined && roles.includes(r));
}

for (const actor of allActors()) {
  describe(`as ${actor.label} (company tables)`, () => {
    for (const [table, rule] of companyTables) {
      test(`${table}: ${OPERATIONS.map((op) => `${op}=${rule[op]}`).join(" ")}`, async () => {
        await asUser(db, actor.id, async () => {
          const allowedFor = (op: Operation, company: string) => company === actor.tenant && companyAllows(actor, rule[op]);

          const { rows } = await db.query(`SELECT id FROM "${table}" WHERE id = ANY($1)`, [COMPANIES.map((c) => companyRowId(table, c))]);
          const expected = COMPANIES.filter((c) => allowedFor("select", c)).map((c) => companyRowId(table, c));
          assert.deepEqual(rows.map((r) => r.id).sort(), expected.sort(), `SELECT ${table}`);

          for (const company of COMPANIES) {
            if (ONE_ROW_PER_COMPANY.has(table)) {
              await db.query(`RESET ROLE`);
              await db.query(`DELETE FROM "${table}" WHERE id = $1`, [companyRowId(table, company)]);
              await db.query(`SET LOCAL ROLE app_user`);
            }
            const ins = insertSql(table, companyRowFor(table, `rlst_new_${table}_${company}`, company, 1));
            const insert = await attempt(db, ins.text, ins.values);
            if (allowedFor("insert", company)) assert.deepEqual(insert, { rows: 1 }, `INSERT ${table} for ${company} should be allowed`);
            else assert.equal("error" in insert && insert.error, "42501", `INSERT ${table} for ${company} should be refused, got ${JSON.stringify(insert)}`);
            if (ONE_ROW_PER_COMPANY.has(table)) continue;

            const update = await attempt(db, `UPDATE "${table}" SET id = id WHERE id = $1`, [companyRowId(table, company)]);
            assert.deepEqual(update, { rows: allowedFor("update", company) ? 1 : 0 }, `UPDATE ${table} of ${company}`);
            const del = await attempt(db, `DELETE FROM "${table}" WHERE id = $1`, [companyRowId(table, company)]);
            assert.deepEqual(del, { rows: allowedFor("delete", company) ? 1 : 0 }, `DELETE ${table} of ${company}`);
          }
        });
      });
    }
  });
}

// Sanity check on the fixtures themselves: as system every row exists, so an empty SELECT above means RLS.
test("fixtures: every branch has a row in every table (system view)", async () => {
  for (const [table] of ruleTables) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM "${table}" WHERE id LIKE 'rlst\\_${table}\\_%'`);
    assert.ok(rows[0].n >= BRANCH_KEYS.length, `${table} has ${rows[0].n} fixture rows`);
  }
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM "Shop" WHERE id = ANY($1)`, [BRANCH_KEYS.map(shopId)]);
  assert.equal(rows[0].n, 4);
});
