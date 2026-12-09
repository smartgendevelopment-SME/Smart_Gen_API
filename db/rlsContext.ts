import { AsyncLocalStorage } from "async_hooks";

/**
 * BE-09: who the current database work is for.
 *  - user:   an authenticated API request. Every query runs as the RLS role with app.user_id set,
 *            so Postgres only returns/changes rows of the user's branches (see db/rlsPool.ts).
 *  - system: the connecting role, not limited by RLS ("service role"). Used for sign-in,
 *            registration, webhooks, cron jobs and explicit runAsSystem() calls.
 * No context at all also means system: code outside a request (startup, jobs, scripts).
 */
export type DbContext = { kind: "user"; userId: string } | { kind: "system" };

const storage = new AsyncLocalStorage<DbContext>();

/** Postgres role used for authenticated requests. Must match db_role in rls/role_matrix.json. */
export const RLS_DB_ROLE = "app_user";

export function getDbContext(): DbContext | undefined {
  return storage.getStore();
}

/**
 * Prisma queries are lazy: they start when awaited, not when called. The result is therefore
 * awaited INSIDE the context, so `runAsSystem(() => prisma.x.findMany())` really runs as system.
 */
function runIn<T>(ctx: DbContext, fn: () => T | PromiseLike<T>): Promise<T> {
  return storage.run(ctx, async () => await fn());
}

/** Runs fn (and everything it awaits or schedules) with queries limited to what userId may see. */
export function runAsUser<T>(userId: string, fn: () => T | PromiseLike<T>): Promise<T> {
  return runIn({ kind: "user", userId }, fn);
}

/**
 * Runs fn with the connecting role, outside RLS. Only for work that must not depend on the
 * caller's branches: authorization lookups, audit/email logs, tenant-wide config.
 */
export function runAsSystem<T>(fn: () => T | PromiseLike<T>): Promise<T> {
  return runIn({ kind: "system" }, fn);
}
