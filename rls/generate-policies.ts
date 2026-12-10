/**
 * BE-09: generates the row-level security SQL from rls/role_matrix.json.
 *
 *   npm run rls:generate                      -> writes rls/policies.sql
 *   npm run rls:generate -- --migration NAME  -> also writes prisma/migrations/NAME/migration.sql
 *
 * The output is idempotent: it can be applied again after the matrix changes.
 * tests/rls/coverage.test.ts fails if rls/policies.sql is out of date with the matrix.
 */
import fs from "fs";
import path from "path";

export type RoleGroup = string;

export type BranchTable = {
  kind: "branch";
  branch_column: string;
  tenant_column?: string;
  actor_column?: string;
  null_branch_is_tenant_wide?: boolean;
  soft_delete_column?: string;
  select: RoleGroup;
  insert: RoleGroup;
  update: RoleGroup;
  delete: RoleGroup;
};
export type ChildTable = {
  kind: "child";
  parent: string;
  parent_key: string;
  tenant_column?: string;
  select: RoleGroup;
  insert: RoleGroup;
  update: RoleGroup;
  delete: RoleGroup;
};
/** BE-13: a row owned by the whole company (no branch column). */
export type CompanyTable = {
  kind: "company";
  tenant_column: string;
  select: RoleGroup;
  insert: RoleGroup;
  update: RoleGroup;
  delete: RoleGroup;
};
export type CustomTable = { kind: "custom"; select: string; insert: string; update: string; delete: string };
export type SystemTable = { kind: "system" };
export type TableRule = BranchTable | ChildTable | CompanyTable | CustomTable | SystemTable;
export type RuleTable = BranchTable | ChildTable | CompanyTable;

export type RoleMatrix = {
  db_role: string;
  roles: string[];
  role_groups: Record<string, string[]>;
  tables: Record<string, TableRule>;
};

export const OPERATIONS = ["select", "insert", "update", "delete"] as const;
export type Operation = (typeof OPERATIONS)[number];

export const MATRIX_PATH = path.join(__dirname, "role_matrix.json");
export const POLICIES_PATH = path.join(__dirname, "policies.sql");

export function loadMatrix(): RoleMatrix {
  return JSON.parse(fs.readFileSync(MATRIX_PATH, "utf8")) as RoleMatrix;
}

/** Special group: the company super admin (owner) only, whatever their branch roles. */
export const OWNER_GROUP = "OWNER";

/** True when the group lets nobody in, so no policy is generated for that operation. */
export function groupIsEmpty(matrix: RoleMatrix, group: RoleGroup): boolean {
  return group !== OWNER_GROUP && rolesOf(matrix, group).length === 0;
}

export function rolesOf(matrix: RoleMatrix, group: RoleGroup): string[] {
  if (group === OWNER_GROUP) return ["ADMIN"]; // the owner acts as ADMIN in every branch
  const roles = matrix.role_groups[group];
  if (!roles) throw new Error(`Unknown role group "${group}" in role_matrix.json`);
  return roles;
}

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const roleArray = (roles: string[]) => `'{${roles.join(",")}}'::text[]`;
/** Wrapped in SELECT so Postgres evaluates it once per statement (initPlan), not once per row. */
const branchIds = (roles: string[]) => `(SELECT public.auth_branch_ids(${roleArray(roles)}))::text[]`;
const TENANT = `(SELECT public.auth_tenant_id())`;
const USER = `(SELECT public.auth_user_id())`;
const IS_ADMIN = `(SELECT public.is_admin())`;

function branchExpr(matrix: RoleMatrix, table: string, rule: BranchTable, roles: string[], op: Operation): string {
  const parts = [`${q(rule.branch_column)} = ANY (${branchIds(roles)})`];
  if (rule.tenant_column) parts.push(`${q(rule.tenant_column)} = ${TENANT}`);
  if (op === "insert" && rule.actor_column) parts.push(`${q(rule.actor_column)} = ${USER}`);
  let expr = parts.join(" AND ");
  if (rule.null_branch_is_tenant_wide && rule.tenant_column) {
    // A row without a branch belongs to the whole company: any user holding one of the roles somewhere in it.
    expr = `(${q(rule.branch_column)} IS NULL AND ${q(rule.tenant_column)} = ${TENANT} AND cardinality(${branchIds(roles)}) > 0) OR (${expr})`;
  }
  return expr;
}

function companyExpr(matrix: RoleMatrix, rule: CompanyTable, group: RoleGroup): string {
  const tenant = `${q(rule.tenant_column)} = ${TENANT}`;
  if (group === OWNER_GROUP) return `${tenant} AND ${IS_ADMIN}`;
  // Any user holding one of the roles in at least one branch of the company. The owner counts as
  // ADMIN even before the company has a branch (first-time setup), so groups with ADMIN include them.
  const roles = rolesOf(matrix, group);
  const holdsRole = `cardinality(${branchIds(roles)}) > 0`;
  return `${tenant} AND ${roles.includes("ADMIN") ? `(${IS_ADMIN} OR ${holdsRole})` : holdsRole}`;
}

function childExpr(matrix: RoleMatrix, table: string, rule: ChildTable, roles: string[]): string {
  const parent = matrix.tables[rule.parent];
  if (!parent || parent.kind !== "branch") throw new Error(`${table}: parent ${rule.parent} must be a branch table`);
  const conds = [`p."id" = ${q(table)}.${q(rule.parent_key)}`, `p.${q(parent.branch_column)} = ANY (${branchIds(roles)})`];
  if (parent.tenant_column) conds.push(`p.${q(parent.tenant_column)} = ${TENANT}`);
  let expr = `EXISTS (SELECT 1 FROM ${q(rule.parent)} p WHERE ${conds.join(" AND ")})`;
  if (rule.tenant_column) expr = `${q(rule.tenant_column)} = ${TENANT} AND ${expr}`;
  return expr;
}

function policy(table: string, op: Operation, role: string, expr: string): string {
  const name = q(`rls_${table}_${op}`);
  const target = `ON ${q(table)}`;
  switch (op) {
    case "select":
      return `CREATE POLICY ${name} ${target} FOR SELECT TO ${role}\n  USING (${expr});`;
    case "insert":
      return `CREATE POLICY ${name} ${target} FOR INSERT TO ${role}\n  WITH CHECK (${expr});`;
    case "update":
      return `CREATE POLICY ${name} ${target} FOR UPDATE TO ${role}\n  USING (${expr})\n  WITH CHECK (${expr});`;
    case "delete":
      return `CREATE POLICY ${name} ${target} FOR DELETE TO ${role}\n  USING (${expr});`;
  }
}

function generatedPolicies(matrix: RoleMatrix): string[] {
  const out: string[] = [];
  for (const [table, rule] of Object.entries(matrix.tables)) {
    if (rule.kind !== "branch" && rule.kind !== "child" && rule.kind !== "company") continue;
    out.push(`-- ${table} (${rule.kind}): ${OPERATIONS.map((op) => `${op}=${rule[op]}`).join(", ")}`);
    for (const op of OPERATIONS) {
      if (groupIsEmpty(matrix, rule[op])) continue; // no policy = refused
      const roles = rolesOf(matrix, rule[op]);
      const expr =
        rule.kind === "branch"
          ? branchExpr(matrix, table, rule, roles, op)
          : rule.kind === "child"
            ? childExpr(matrix, table, rule, roles)
            : companyExpr(matrix, rule, rule[op]);
      out.push(policy(table, op, matrix.db_role, expr));
    }
    out.push("");
  }
  return out;
}

function customPolicies(matrix: RoleMatrix): string {
  const R = matrix.db_role;
  const STAFF = branchIds(rolesOf(matrix, "STAFF"));
  const LEADS = branchIds(rolesOf(matrix, "LEADS"));
  const ADMIN = branchIds(rolesOf(matrix, "ADMIN"));

  const userSelect = `${q("id")} = ${USER}
    OR (${q("tenantId")} = ${TENANT} AND (
          ${IS_ADMIN}
          OR ${q("shopId")} = ANY (${STAFF})
          OR EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.user_id = "User"."id" AND r.shop_id = ANY (${STAFF}))))
    OR EXISTS (SELECT 1 FROM staff_registration_requests rq WHERE rq.user_id = "User"."id" AND rq.shop_id = ANY (${ADMIN}))`;
  const userManage = `${q("id")} = ${USER}
    OR (${q("tenantId")} = ${TENANT} AND (${IS_ADMIN} OR ${q("shopId")} = ANY (${ADMIN})))
    OR EXISTS (SELECT 1 FROM staff_registration_requests rq WHERE rq.user_id = "User"."id" AND rq.shop_id = ANY (${ADMIN}))`;

  return `-- Tenant (custom): read own company; only the super admin edits it
CREATE POLICY "rls_Tenant_select" ON "Tenant" FOR SELECT TO ${R}
  USING ("id" = ${TENANT} AND cardinality(${STAFF}) > 0);
CREATE POLICY "rls_Tenant_update" ON "Tenant" FOR UPDATE TO ${R}
  USING ("id" = ${TENANT} AND ${IS_ADMIN})
  WITH CHECK ("id" = ${TENANT} AND ${IS_ADMIN});

-- Shop (custom): branches the user belongs to; super admin creates/deletes, branch ADMIN edits
CREATE POLICY "rls_Shop_select" ON "Shop" FOR SELECT TO ${R}
  USING ("id" = ANY (${STAFF}) OR ("tenantId" = ${TENANT} AND ${IS_ADMIN}));
CREATE POLICY "rls_Shop_insert" ON "Shop" FOR INSERT TO ${R}
  WITH CHECK ("tenantId" = ${TENANT} AND ${IS_ADMIN});
CREATE POLICY "rls_Shop_update" ON "Shop" FOR UPDATE TO ${R}
  USING ("id" = ANY (${ADMIN}) AND "tenantId" = ${TENANT})
  WITH CHECK ("id" = ANY (${ADMIN}) AND "tenantId" = ${TENANT});
CREATE POLICY "rls_Shop_delete" ON "Shop" FOR DELETE TO ${R}
  USING ("tenantId" = ${TENANT} AND ${IS_ADMIN});

-- User / profiles (custom): own row, colleagues in a shared branch, applicants to branches you administer
CREATE POLICY "rls_User_select" ON "User" FOR SELECT TO ${R}
  USING (${userSelect});
CREATE POLICY "rls_User_insert" ON "User" FOR INSERT TO ${R}
  WITH CHECK ("tenantId" = ${TENANT} AND (${IS_ADMIN} OR "shopId" = ANY (${ADMIN})));
CREATE POLICY "rls_User_update" ON "User" FOR UPDATE TO ${R}
  USING (${userManage})
  WITH CHECK (${userManage});
CREATE POLICY "rls_User_delete" ON "User" FOR DELETE TO ${R}
  USING ("id" <> ${USER} AND "tenantId" = ${TENANT} AND (${IS_ADMIN} OR "shopId" = ANY (${ADMIN})));

-- user_branch_roles (custom): own rows; ADMIN of the branch manages them
CREATE POLICY "rls_user_branch_roles_select" ON user_branch_roles FOR SELECT TO ${R}
  USING (user_id = ${USER} OR shop_id = ANY (${ADMIN}));
CREATE POLICY "rls_user_branch_roles_insert" ON user_branch_roles FOR INSERT TO ${R}
  WITH CHECK (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT});
CREATE POLICY "rls_user_branch_roles_update" ON user_branch_roles FOR UPDATE TO ${R}
  USING (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT})
  WITH CHECK (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT});
CREATE POLICY "rls_user_branch_roles_delete" ON user_branch_roles FOR DELETE TO ${R}
  USING (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT});

-- staff_registration_requests (custom): applicant reads own; ADMIN of the requested branch reads/updates
CREATE POLICY "rls_staff_registration_requests_select" ON staff_registration_requests FOR SELECT TO ${R}
  USING (user_id = ${USER} OR shop_id = ANY (${ADMIN}));
CREATE POLICY "rls_staff_registration_requests_insert" ON staff_registration_requests FOR INSERT TO ${R}
  WITH CHECK (user_id = ${USER} AND tenant_id = ${TENANT});
CREATE POLICY "rls_staff_registration_requests_update" ON staff_registration_requests FOR UPDATE TO ${R}
  USING (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT})
  WITH CHECK (shop_id = ANY (${ADMIN}) AND tenant_id = ${TENANT});

-- auth_audit_logs (custom, BE-10): append-only; written only as yourself; read-only for admins by
-- branch: the company owner sees the whole company, a branch ADMIN the events of their branches.
CREATE POLICY "rls_auth_audit_logs_select" ON auth_audit_logs FOR SELECT TO ${R}
  USING (tenant_id = ${TENANT} AND (${IS_ADMIN} OR branch_id = ANY (${ADMIN})));
CREATE POLICY "rls_auth_audit_logs_insert" ON auth_audit_logs FOR INSERT TO ${R}
  WITH CHECK (tenant_id = ${TENANT} AND (actor_id = ${USER} OR (actor_id IS NULL AND user_id = ${USER})));

-- admin_audit_logs (custom, BE-13 configuration audit): append-only; written as yourself; read by the owner,
-- and by a branch ADMIN for their branches' entries
CREATE POLICY "rls_admin_audit_logs_select" ON admin_audit_logs FOR SELECT TO ${R}
  USING (company_id = ${TENANT} AND (${IS_ADMIN} OR branch_id = ANY (${ADMIN})));
CREATE POLICY "rls_admin_audit_logs_insert" ON admin_audit_logs FOR INSERT TO ${R}
  WITH CHECK (company_id = ${TENANT} AND actor_id = ${USER});

-- notifications (custom, BE-14 per-user in-app notifications): only your own; written by event functions
CREATE POLICY "rls_notifications_select" ON notifications FOR SELECT TO ${R}
  USING (user_id = ${USER});
CREATE POLICY "rls_notifications_update" ON notifications FOR UPDATE TO ${R}
  USING (user_id = ${USER}) WITH CHECK (user_id = ${USER});

-- AuditLog (custom, feature-flag changes): append-only; written by LEADS as themselves; read by ADMIN
CREATE POLICY "rls_AuditLog_select" ON "AuditLog" FOR SELECT TO ${R}
  USING ("tenantId" = ${TENANT} AND cardinality(${ADMIN}) > 0);
CREATE POLICY "rls_AuditLog_insert" ON "AuditLog" FOR INSERT TO ${R}
  WITH CHECK ("tenantId" = ${TENANT} AND "adminId" = ${USER} AND cardinality(${LEADS}) > 0);
`;
}

function header(matrix: RoleMatrix): string {
  const R = matrix.db_role;
  return `-- ============================================================================
-- BE-09 Row-level security. GENERATED by rls/generate-policies.ts from
-- rls/role_matrix.json. Do not edit by hand: change the matrix and regenerate.
-- Idempotent: safe to apply again.
-- ============================================================================

-- 1. The role every authenticated API request runs as (see db/rlsPool.ts).
--    The connecting role keeps full access and acts as the "service role"
--    (sign-in, registration, webhooks, cron jobs).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${R}') THEN
    CREATE ROLE ${R} NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT ${R} TO %I', current_user);
EXCEPTION WHEN others THEN
  RAISE NOTICE 'could not grant ${R} to %: %', current_user, SQLERRM;
END $$;

GRANT USAGE ON SCHEMA public TO ${R};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${R};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${R};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${R};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${R};

DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON public._prisma_migrations FROM ${R};
  END IF;
END $$;

-- Audit tables are append-only (BE-10). UPDATE/DELETE/TRUNCATE are revoked from every role, and a
-- trigger refuses them for any role, the table owner included. A maintenance job that really must
-- purge rows has to run with session_replication_role = replica (superuser only).
REVOKE UPDATE, DELETE, TRUNCATE ON "auth_audit_logs", "admin_audit_logs" FROM PUBLIC, ${R};

CREATE OR REPLACE FUNCTION public.audit_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['auth_audit_logs', 'admin_audit_logs'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION public.audit_append_only()', t || '_append_only', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION public.audit_append_only()', t || '_no_truncate', t);
  END LOOP;
END $$;

-- 2. Helpers. SECURITY DEFINER so they read users/branches without recursing into RLS;
--    STABLE so Postgres can evaluate them once per statement. The caller comes from the
--    transaction-local setting app.user_id; disabled or unapproved users get nothing.
CREATE OR REPLACE FUNCTION public.auth_user_id() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u."id" FROM "User" u
   WHERE u."id" = NULLIF(current_setting('app.user_id', true), '')
     AND u."isActive" AND u."status" = 'APPROVED'
$$;

CREATE OR REPLACE FUNCTION public.auth_tenant_id() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u."tenantId" FROM "User" u WHERE u."id" = public.auth_user_id()
$$;

/** Role from the user's account (the app_role claim of the access token). */
CREATE OR REPLACE FUNCTION public.auth_role() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u."role"::text FROM "User" u WHERE u."id" = public.auth_user_id()
$$;

/** Company super admin (shop owner): sees every branch of their own company. */
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT u."isSuperAdmin" FROM "User" u WHERE u."id" = public.auth_user_id()), false)
$$;

/**
 * Branches where the user holds one of the given roles (NULL = any role):
 * user_branch_roles rows, plus the primary branch with User.role, plus every
 * branch of the company for the super admin (as ADMIN). Never another company.
 */
CREATE OR REPLACE FUNCTION public.auth_branch_ids(roles text[] DEFAULT NULL) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH me AS (
    SELECT u."id", u."tenantId", u."shopId", u."role"::text AS role, u."isSuperAdmin"
      FROM "User" u WHERE u."id" = public.auth_user_id()
  )
  SELECT coalesce(array_agg(DISTINCT b.shop_id ORDER BY b.shop_id), '{}'::text[]) FROM (
    SELECT s."id" AS shop_id FROM me JOIN "Shop" s ON s."tenantId" = me."tenantId"
     WHERE me."isSuperAdmin" AND (roles IS NULL OR 'ADMIN' = ANY (roles))
    UNION
    SELECT r.shop_id FROM me
      JOIN user_branch_roles r ON r.user_id = me."id" AND r.tenant_id = me."tenantId"
      JOIN "Shop" s ON s."id" = r.shop_id AND s."tenantId" = me."tenantId"
     WHERE roles IS NULL OR r.role::text = ANY (roles)
    UNION
    SELECT s."id" FROM me JOIN "Shop" s ON s."id" = me."shopId" AND s."tenantId" = me."tenantId"
     WHERE roles IS NULL OR me.role = ANY (roles)
  ) b
$$;

REVOKE ALL ON FUNCTION public.auth_user_id(), public.auth_tenant_id(), public.auth_role(),
  public.is_admin(), public.auth_branch_ids(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_user_id(), public.auth_tenant_id(), public.auth_role(),
  public.is_admin(), public.auth_branch_ids(text[]) TO ${R};

-- 3. Privilege guard on User: RLS decides which rows; this decides which columns may change.
CREATE OR REPLACE FUNCTION public.rls_guard_user_privileges() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user <> '${R}' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."isSuperAdmin" AND NOT public.is_admin() THEN
      RAISE EXCEPTION 'only the company owner can create a super admin' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId" THEN
    RAISE EXCEPTION 'the company of a user cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW."isSuperAdmin" IS DISTINCT FROM OLD."isSuperAdmin" AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'only the company owner can change super admin rights' USING ERRCODE = '42501';
  END IF;
  IF OLD."id" = public.auth_user_id() AND NOT public.is_admin() AND (
       NEW."role" IS DISTINCT FROM OLD."role" OR NEW."shopId" IS DISTINCT FROM OLD."shopId"
       OR NEW."status" IS DISTINCT FROM OLD."status" OR NEW."isActive" IS DISTINCT FROM OLD."isActive") THEN
    RAISE EXCEPTION 'you cannot change your own role, branch or status' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rls_guard_user_privileges ON "User";
CREATE TRIGGER rls_guard_user_privileges BEFORE INSERT OR UPDATE ON "User"
  FOR EACH ROW EXECUTE FUNCTION public.rls_guard_user_privileges();
`;
}

export function generateSql(matrix: RoleMatrix = loadMatrix()): string {
  const tables = Object.keys(matrix.tables);
  const enable = tables.map((t) => `ALTER TABLE ${q(t)} ENABLE ROW LEVEL SECURITY;`).join("\n");
  const tableList = tables.map((t) => `'${t}'`).join(", ");

  return `${header(matrix)}
-- 4. RLS on every table. A table with RLS on and no policy for ${matrix.db_role} is refused entirely
--    (kind=system in the matrix: tokens, login attempts, email logs ... service role only).
${enable}

-- 5. Policies. Drop the previous generation first so a narrowed matrix takes effect.
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname, tablename FROM pg_policies
            WHERE schemaname = 'public' AND policyname LIKE 'rls\\_%' AND tablename IN (${tableList}) LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, p.tablename);
  END LOOP;
END $$;

${generatedPolicies(matrix).join("\n")}
${customPolicies(matrix)}`;
}

if (require.main === module) {
  const sql = generateSql();
  fs.writeFileSync(POLICIES_PATH, sql);
  console.log(`wrote ${path.relative(process.cwd(), POLICIES_PATH)}`);

  const i = process.argv.indexOf("--migration");
  if (i !== -1) {
    const name = process.argv[i + 1];
    if (!name) throw new Error("--migration needs a folder name, e.g. 20261213120000_rls_branch_policies");
    const dir = path.join(__dirname, "..", "prisma", "migrations", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "migration.sql"), sql);
    console.log(`wrote ${path.relative(process.cwd(), path.join(dir, "migration.sql"))}`);
  }
}
