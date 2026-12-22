/**
 * CI drift check (PR #7 review): does the database built by the migrations (`prisma migrate deploy`)
 * already hold exactly the row-level security that rls/policies.sql describes?
 *
 *   DATABASE_URL=... npm run rls:check-db
 *
 * Takes a snapshot of the RLS state (which tables have RLS enabled and forced, every policy with its
 * roles and expressions, the helper functions and the RLS triggers), applies rls/policies.sql inside
 * a transaction, takes the snapshot again and rolls back. Any difference means a migration is
 * missing or out of date: regenerate with `npm run rls:generate -- --migration <name>`.
 * The database itself is never changed.
 *
 * tests/rls/coverage.test.ts already checks that rls/policies.sql is what the generator produces
 * from rls/role_matrix.json, so matrix -> policies.sql -> migrations is checked end to end.
 */
import fs from "fs";
import { Client } from "pg";
import { POLICIES_PATH } from "./generate-policies";

type Snapshot = Map<string, string>;

async function snapshot(db: Client): Promise<Snapshot> {
  const out: Snapshot = new Map();

  const tables = await db.query<{ name: string; rls: boolean; forced: boolean }>(`
    SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> '_prisma_migrations'`);
  for (const t of tables.rows) out.set(`table ${t.name}`, `rls=${t.rls} forced=${t.forced}`);

  const policies = await db.query(`
    SELECT tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check
      FROM pg_policies WHERE schemaname = 'public'`);
  for (const p of policies.rows) {
    out.set(
      `policy ${p.tablename}.${p.policyname}`,
      `${p.permissive} ${p.cmd} to ${p.roles}\n  using: ${p.qual ?? "-"}\n  check: ${p.with_check ?? "-"}`,
    );
  }

  const functions = await db.query<{ sig: string; def: string }>(`
    SELECT p.oid::regprocedure::text AS sig, pg_get_functiondef(p.oid) AS def
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND (p.proname LIKE 'auth\\_%' OR p.proname LIKE 'rls\\_%' OR p.proname = 'is_admin')`);
  for (const f of functions.rows) out.set(`function ${f.sig}`, f.def);

  const triggers = await db.query<{ tbl: string; name: string; def: string }>(`
    SELECT c.relname AS tbl, t.tgname AS name, pg_get_triggerdef(t.oid) AS def
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE NOT t.tgisinternal AND t.tgname LIKE 'rls\\_%'`);
  for (const t of triggers.rows) out.set(`trigger ${t.tbl}.${t.name}`, t.def);

  return out;
}

function compare(before: Snapshot, after: Snapshot): string[] {
  const problems: string[] = [];
  for (const [key, value] of after) {
    if (!before.has(key)) problems.push(`missing in migrations: ${key}\n  ${value.replace(/\n/g, "\n  ")}`);
    else if (before.get(key) !== value) problems.push(`differs from rls/policies.sql: ${key}\n  migrations: ${before.get(key)}\n  policies:   ${value}`);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) problems.push(`left behind by migrations, not in rls/policies.sql: ${key}`);
  }
  return problems;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query("BEGIN");
    const before = await snapshot(db);
    await db.query(fs.readFileSync(POLICIES_PATH, "utf8"));
    const after = await snapshot(db);
    await db.query("ROLLBACK");

    const problems = compare(before, after);
    if (problems.length > 0) {
      console.error(`RLS drift: the migrations do not apply what rls/policies.sql describes (${problems.length}):\n`);
      for (const p of problems) console.error(`- ${p}\n`);
      console.error("Fix: npm run rls:generate -- --migration <timestamp>_<name>, then apply that migration.");
      process.exitCode = 1;
      return;
    }
    const policyCount = [...after.keys()].filter((k) => k.startsWith("policy ")).length;
    console.log(`RLS in the migrated database matches rls/policies.sql (${policyCount} policies).`);
  } finally {
    await db.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
