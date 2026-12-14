/**
 * BE-09 test fixtures. Everything is created with the connecting (system) role and carries the
 * "rlst_" id prefix; deleting the two test companies removes it all (ON DELETE CASCADE).
 *
 *   Company T1: branches a, b, c        Company T2: branch x (cross-company checks)
 *   Users: every role in every branch (rlst_u_<branch>_<role>), the T1 and T2 owners
 *   (super admins), a user with different roles in two branches, and a disabled user.
 *   Rows: one row per branch-owned table per branch, id rlst_<Table>_<branch>.
 */
import { Client } from "pg";

export const T1 = "rlst_t1";
export const T2 = "rlst_t2";
export const BRANCHES = { a: T1, b: T1, c: T1, x: T2 } as const;
export type BranchKey = keyof typeof BRANCHES;
export const BRANCH_KEYS = Object.keys(BRANCHES) as BranchKey[];
export const T1_BRANCHES: BranchKey[] = ["a", "b", "c"];
export const ROLES = ["ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK", "CUSTOMER"] as const;
export type Role = (typeof ROLES)[number];

export const shopId = (b: BranchKey) => `rlst_s_${b}`;
export const userId = (b: BranchKey, role: Role) => `rlst_u_${b}_${role.toLowerCase()}`;
export const rowId = (table: string, b: BranchKey) => `rlst_${table}_${b}`;

/** A user the tests act as, with the role they hold in each branch. */
export type Actor = { id: string; label: string; tenant: string; branchRoles: Partial<Record<BranchKey, Role>> };

export const OWNER_T1: Actor = {
  id: "rlst_u_t1_owner",
  label: "T1 super admin",
  tenant: T1,
  branchRoles: { a: "ADMIN", b: "ADMIN", c: "ADMIN" },
};
export const OWNER_T2: Actor = { id: "rlst_u_t2_owner", label: "T2 super admin", tenant: T2, branchRoles: { x: "ADMIN" } };
/** TECHNICIAN in a (primary branch) and MANAGER in b (user_branch_roles). */
export const MULTI: Actor = { id: "rlst_u_multi", label: "TECHNICIAN@a + MANAGER@b", tenant: T1, branchRoles: { a: "TECHNICIAN", b: "MANAGER" } };
export const DISABLED: Actor = { id: "rlst_u_disabled", label: "disabled TECHNICIAN@a", tenant: T1, branchRoles: {} };
export const APPLICANT_ID = "rlst_u_applicant";
export const REQUEST_ID = "rlst_req_b";

export function branchActor(b: BranchKey, role: Role): Actor {
  return { id: userId(b, role), label: `${role}@${b}`, tenant: BRANCHES[b], branchRoles: { [b]: role } };
}

/** Every actor of the matrix: 4 branches x 5 roles, the owners, the multi-branch and the disabled user. */
export function allActors(): Actor[] {
  const actors: Actor[] = [];
  for (const b of BRANCH_KEYS) for (const r of ROLES) actors.push(branchActor(b, r));
  return [...actors, OWNER_T1, OWNER_T2, MULTI, DISABLED];
}

const NOW = "now()";
/** Timestamps are stored as naive UTC; now() alone gives local time when the session time zone is not UTC. */
const UTC_NOW = "(now() AT TIME ZONE 'UTC')";
type Row = Record<string, string | number | boolean | null | { sql: string }>;
const raw = (sql: string) => ({ sql });

/** Column values for a row of `table` in branch b. actor = who is inserting (for actor columns). */
export function rowFor(table: string, id: string, b: BranchKey, actorId = userId(b, "ADMIN")): Row {
  const tenantId = BRANCHES[b];
  const shop = shopId(b);
  const branch = { tenantId, shopId: shop };
  switch (table) {
    case "Customer": return { id, ...branch, name: id, updatedAt: raw(NOW) };
    case "Device": return { id, ...branch, customerId: rowId("Customer", b), brand: "B", model: "M", updatedAt: raw(NOW) };
    case "Repair": return { id, ...branch, customerId: rowId("Customer", b), deviceId: rowId("Device", b), reference: id, updatedAt: raw(NOW) };
    case "Payment": return { id, ...branch, paymentMethod: "CASH", paymentType: "FULL", amount: 1, updatedAt: raw(NOW) };
    case "PartsInventory": return { id, ...branch, partName: id, unitCost: 1, sellingPrice: 2, updatedAt: raw(NOW) };
    case "Supplier": return { id, ...branch, name: id, updatedAt: raw(NOW) };
    case "PurchaseOrder": return { id, ...branch, supplierId: rowId("Supplier", b), orderNumber: id, totalAmount: 1, updatedAt: raw(NOW) };
    case "PurchaseOrderAudit": return { id, ...branch, purchaseOrderId: rowId("PurchaseOrder", b), adminId: actorId, newStatus: "SENT" };
    case "Appointment": return { id, ...branch, scheduledAt: raw(NOW), updatedAt: raw(NOW) };
    case "Task": return { id, ...branch, title: id, createdByUserId: userId(b, "ADMIN"), updatedAt: raw(NOW) };
    case "StaffRole": return { id, ...branch, name: id, updatedAt: raw(NOW) };
    case "Notification": return { id, ...branch, message: id };
    case "ShopSettings": return { id, tenantId: shop, updatedAt: raw(NOW) };
    case "invitations": return { id, token_hash: id, tenant_id: tenantId, shop_id: shop, expires_at: raw("now() + interval '1 day'") };
    case "CustomerNote": return { id, customerId: rowId("Customer", b), userId: userId(b, "ADMIN"), text: id };
    case "RepairNote": return { id, repairId: rowId("Repair", b), userId: userId(b, "ADMIN"), text: id };
    case "RepairTimelineEvent": return { id, repairId: rowId("Repair", b), type: "NOTE", description: id };
    case "Photo": return { id, tenantId, repairId: rowId("Repair", b), url: "https://example.test/p.jpg" };
    case "RepairPartsUsed":
      return { id, repairId: rowId("Repair", b), partId: rowId("PartsInventory", b), quantityUsed: 1, unitPrice: 1, totalPrice: 1, addedByUserId: userId(b, "ADMIN") };
    case "PurchaseOrderItem": return { id, purchaseOrderId: rowId("PurchaseOrder", b), partName: id, quantity: 1, unitCost: 1, totalCost: 1 };
    case "daily_branch_metrics": return { id, company_id: tenantId, branch_id: shop, department: "repair", day: "2026-01-01" };
    // (user, department, branch) is unique: the seeded row uses the technician, inserts under test the front desk.
    case "user_departments": return { id, user_id: userId(b, id === rowId(table, b) ? "TECHNICIAN" : "FRONT_DESK"), department_id: companyRowId("departments", tenantId), branch_id: shop };
    default:
      throw new Error(`No fixture builder for table ${table}: add one to tests/rls/fixtures.ts`);
  }
}

export const COMPANIES = [T1, T2] as const;
export const companyRowId = (table: string, company: string) => `rlst_${table}_${company === T1 ? "t1" : "t2"}`;

/** BE-13 company-wide tables (kind=company): one row per company. */
export const COMPANY_TABLES = ["departments", "business_settings", "company_setup_steps"] as const;

export function companyRowFor(table: string, id: string, company: string, variant = 0): Row {
  switch (table) {
    case "departments": return { id, company_id: company, key: `rlst${variant}`, name: id };
    case "business_settings": return { id, company_id: company };
    case "company_setup_steps": return { id, company_id: company, step_key: ["branches", "team", "departments"][variant] };
    default:
      throw new Error(`No company fixture builder for ${table}: add one to tests/rls/fixtures.ts`);
  }
}

/** Company tables with one row per company: the existing row is removed before an insert test. */
export const ONE_ROW_PER_COMPANY = new Set(["business_settings"]);

/** Tables keyed one-per-branch: the existing row is removed (in the test transaction) before an insert test. */
export const ONE_ROW_PER_BRANCH = new Set(["ShopSettings"]);

/** Insert order: parents before children. */
export const FIXTURE_TABLES = [
  "Customer", "Device", "Repair", "Payment", "PartsInventory", "Supplier", "PurchaseOrder", "PurchaseOrderAudit",
  "Appointment", "Task", "StaffRole", "Notification", "ShopSettings", "invitations",
  "CustomerNote", "RepairNote", "RepairTimelineEvent", "Photo", "RepairPartsUsed", "PurchaseOrderItem", "user_departments",
  "daily_branch_metrics",
];

export function insertSql(table: string, row: Row): { text: string; values: unknown[] } {
  const cols: string[] = [];
  const vals: string[] = [];
  const values: unknown[] = [];
  for (const [col, v] of Object.entries(row)) {
    cols.push(`"${col}"`);
    if (v && typeof v === "object" && "sql" in v) vals.push(v.sql);
    else {
      values.push(v);
      vals.push(`$${values.length}`);
    }
  }
  return { text: `INSERT INTO "${table}" (${cols.join(", ")}) VALUES (${vals.join(", ")})`, values };
}

export async function insert(db: Client, table: string, row: Row) {
  const { text, values } = insertSql(table, row);
  await db.query(text, values);
}

export async function cleanup(db: Client) {
  // Some foreign keys to User are RESTRICT, so rows go children-first before the companies.
  for (const table of [...FIXTURE_TABLES].reverse()) {
    await db.query(`DELETE FROM "${table}" WHERE id LIKE 'rlst%'`);
  }
  await db.query(`DELETE FROM "AuditLog" WHERE "tenantId" IN ($1, $2)`, [T1, T2]);
  await db.query(`DELETE FROM "Appointment" WHERE "tenantId" IN ($1, $2)`, [T1, T2]);
  await purgeAudit(db, `DELETE FROM auth_audit_logs WHERE tenant_id IN ($1, $2)`, [T1, T2]);
  await purgeAudit(db, `DELETE FROM admin_audit_logs WHERE company_id IN ($1, $2)`, [T1, T2]);
  await db.query(`DELETE FROM invitations WHERE tenant_id IN ($1, $2)`, [T1, T2]);
  await db.query(`DELETE FROM user_branch_roles WHERE tenant_id IN ($1, $2)`, [T1, T2]);
  await db.query(`DELETE FROM staff_registration_requests WHERE tenant_id IN ($1, $2)`, [T1, T2]);
  await db.query(`DELETE FROM "Tenant" WHERE id IN ($1, $2)`, [T1, T2]);
  // BE-14: deleting jobs/payments refreshes the rollup (no foreign key to cascade through).
  await db.query(`DELETE FROM daily_branch_metrics WHERE company_id IN ($1, $2)`, [T1, T2]);
  // BE-11: emails queued by the suites (the test database is disposable).
  await db.query(`DELETE FROM email_outbox`);
}

const PASSWORD = "$2b$12$rlstrlstrlstrlstrlstrOq1nYpZ8vZQwz4x9mYV3Nk3JbK5QmQ2e"; // not a usable hash

export async function addUser(db: Client, u: { id: string; tenant: string; shop: string | null; role: string; superAdmin?: boolean; active?: boolean; status?: string }) {
  await insert(db, "User", {
    id: u.id,
    tenantId: u.tenant,
    shopId: u.shop,
    fullName: u.id,
    email: `${u.id}@rls.test`,
    password: PASSWORD,
    role: u.role,
    isSuperAdmin: u.superAdmin ?? false,
    isActive: u.active ?? true,
    status: u.status ?? "APPROVED",
    isEmailVerified: true,
    updatedAt: raw(NOW),
  });
}

export async function seed(db: Client) {
  await cleanup(db);
  for (const t of [T1, T2]) await insert(db, "Tenant", { id: t, name: t, updatedAt: raw(NOW) });
  for (const b of BRANCH_KEYS) {
    await insert(db, "Shop", { id: shopId(b), shopCode: `RLST-${b.toUpperCase()}`, tenantId: BRANCHES[b], name: `Branch ${b}`, updatedAt: raw(NOW) });
  }

  for (const b of BRANCH_KEYS) {
    for (const role of ROLES) {
      await addUser(db, { id: userId(b, role), tenant: BRANCHES[b], shop: shopId(b), role });
      await insert(db, "user_branch_roles", { id: `rlst_ubr_${b}_${role.toLowerCase()}`, user_id: userId(b, role), tenant_id: BRANCHES[b], shop_id: shopId(b), role });
    }
  }
  await addUser(db, { id: OWNER_T1.id, tenant: T1, shop: shopId("a"), role: "ADMIN", superAdmin: true });
  await addUser(db, { id: OWNER_T2.id, tenant: T2, shop: shopId("x"), role: "ADMIN", superAdmin: true });
  await addUser(db, { id: MULTI.id, tenant: T1, shop: shopId("a"), role: "TECHNICIAN" });
  await insert(db, "user_branch_roles", { id: "rlst_ubr_multi_b", user_id: MULTI.id, tenant_id: T1, shop_id: shopId("b"), role: "MANAGER" });
  await addUser(db, { id: DISABLED.id, tenant: T1, shop: shopId("a"), role: "TECHNICIAN", active: false, status: "DISABLED" });

  // Applicant waiting for approval to join branch b (BE-07/BE-08 flow).
  await addUser(db, { id: APPLICANT_ID, tenant: T1, shop: null, role: "TECHNICIAN", status: "PENDING", active: false });
  await insert(db, "staff_registration_requests", {
    id: REQUEST_ID, user_id: APPLICANT_ID, tenant_id: T1, shop_id: shopId("b"), role: "TECHNICIAN", job_title: "Technician", updated_at: raw(NOW),
  });

  for (const table of COMPANY_TABLES) {
    for (const company of COMPANIES) await insert(db, table, companyRowFor(table, companyRowId(table, company), company));
  }
  for (const table of FIXTURE_TABLES) {
    for (const b of BRANCH_KEYS) await insert(db, table, rowFor(table, rowId(table, b), b));
  }
  // A company-wide notification (no branch): visible to every T1 staff member.
  await insert(db, "Notification", { id: "rlst_Notification_t1wide", tenantId: T1, shopId: null, message: "company-wide" });
  await insert(db, "AuditLog", { id: "rlst_AuditLog_t1", tenantId: T1, adminId: OWNER_T1.id, flagName: "f", oldVal: false, newVal: true });
  await insert(db, "AuditLog", { id: "rlst_AuditLog_t2", tenantId: T2, adminId: OWNER_T2.id, flagName: "f", oldVal: false, newVal: true });
  await insert(db, "auth_audit_logs", { id: "rlst_aal_t1", event: "LOGIN_SUCCESS", created_at: raw(UTC_NOW), email_hash: "x", tenant_id: T1, user_id: userId("a", "TECHNICIAN"), branch_id: shopId("a") });
  await insert(db, "auth_audit_logs", { id: "rlst_aal_t1b", event: "LOGIN_SUCCESS", created_at: raw(UTC_NOW), email_hash: "x", tenant_id: T1, user_id: userId("b", "TECHNICIAN"), branch_id: shopId("b") });
  await insert(db, "auth_audit_logs", { id: "rlst_aal_t2", event: "LOGIN_SUCCESS", created_at: raw(UTC_NOW), email_hash: "x", tenant_id: T2, user_id: userId("x", "TECHNICIAN"), branch_id: shopId("x") });
}

/**
 * Test cleanup for the append-only audit tables (BE-10): their triggers refuse DELETE, so test
 * data is purged with triggers off (session_replication_role = replica, superuser only).
 */
export async function purgeAudit(db: Client, text: string, values: unknown[] = []) {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query(text, values);
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

/** Runs fn inside a transaction as `actor` under RLS (exactly what db/rlsPool.ts does), then rolls back. */
export async function asUser<T>(db: Client, actorId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await db.query(`SELECT set_config('app.user_id', $1, true)`, [actorId]);
    await db.query(`SET LOCAL ROLE app_user`);
    return await fn();
  } finally {
    await db.query("ROLLBACK");
  }
}

/** Runs one statement in a savepoint; returns rowCount, or the Postgres error code if it failed. */
export async function attempt(db: Client, text: string, values: unknown[] = []): Promise<{ rows: number } | { error: string; message: string }> {
  await db.query("SAVEPOINT s");
  try {
    const r = await db.query(text, values);
    await db.query("RELEASE SAVEPOINT s");
    return { rows: r.rowCount ?? 0 };
  } catch (e: any) {
    await db.query("ROLLBACK TO SAVEPOINT s");
    return { error: e.code ?? "unknown", message: e.message };
  }
}

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to a disposable database (the schema and rls/policies.sql applied).");
  return url;
}
