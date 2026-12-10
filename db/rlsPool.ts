import pg from "pg";
import { getDbContext, RLS_DB_ROLE } from "@/db/rlsContext";

/** cuid / test ids only: the id is placed in SQL as a literal, so anything else is refused. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function setupSql(userId: string): string {
  if (!SAFE_ID.test(userId)) throw new Error("RLS: refusing unexpected user id format");
  // LOCAL: both settings end with the transaction, so a pooled connection never keeps them.
  return `SELECT set_config('app.user_id', '${userId}', true); SET LOCAL ROLE ${RLS_DB_ROLE};`;
}

function userIdInContext(): string | null {
  const ctx = getDbContext();
  return ctx?.kind === "user" ? ctx.userId : null;
}

function sqlText(arg: unknown): string {
  const text = typeof arg === "string" ? arg : (arg as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text.trim().toUpperCase() : "";
}

/**
 * BE-09: a pg.Pool that runs the queries of an authenticated request as the RLS role.
 *
 * Prisma's pg adapter uses the pool in two ways, and both are covered:
 *  - single queries (pool.query): wrapped in BEGIN; set app.user_id + SET LOCAL ROLE; query; COMMIT
 *  - transactions (pool.connect + BEGIN): the same settings are applied right after BEGIN
 * With no user in context the pool behaves exactly like pg.Pool (the connecting role).
 */
export class RlsPool extends pg.Pool {
  // pg's overloads are not worth restating here; the adapter calls query(config, values).
  query(...args: any[]): any {
    const userId = userIdInContext();
    const hasCallback = typeof args[args.length - 1] === "function";
    if (!userId || hasCallback) return (super.query as any)(...args);
    return this.queryAsUser(userId, args);
  }

  private async queryAsUser(userId: string, args: any[]) {
    const client = await super.connect();
    let broken: Error | undefined;
    try {
      await client.query(`BEGIN; ${setupSql(userId)}`);
      const result = await (client.query as any)(...args);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch((e: Error) => (broken = e));
      throw err;
    } finally {
      client.release(broken);
    }
  }

  connect(...args: any[]): any {
    // pg.Pool.query uses the callback form internally: leave it alone.
    if (args.length > 0) return (super.connect as any)(...args);
    const userId = userIdInContext();
    return (super.connect() as Promise<pg.PoolClient>).then((client) => (userId ? scopeClient(client, userId) : client));
  }
}

/**
 * Applies the RLS settings inside each transaction on a checked-out client; undone on release.
 * They are sent just before the first real statement after BEGIN, because
 * SET TRANSACTION ISOLATION LEVEL must come before any other statement.
 */
function scopeClient(client: pg.PoolClient, userId: string): pg.PoolClient {
  const originalQuery = client.query;
  const originalRelease = client.release;
  let pending = false;

  (client as any).query = async function (...args: any[]) {
    const text = sqlText(args[0]);
    if (text === "BEGIN" || text.startsWith("BEGIN ")) {
      const result = await (originalQuery as any).apply(client, args);
      pending = true;
      return result;
    }
    if (pending && !text.startsWith("SET TRANSACTION")) {
      pending = false;
      await (originalQuery as any).call(client, setupSql(userId));
    }
    return (originalQuery as any).apply(client, args);
  };
  (client as any).release = function (err?: Error | boolean) {
    delete (client as any).query; // back to the prototype method for the next checkout
    (client as any).release = originalRelease;
    return originalRelease.call(client, err);
  };
  return client;
}
