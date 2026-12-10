import pg from "pg";
import { logger } from "@/config/logger.config";
import { getDbContext, RLS_DB_ROLE } from "@/db/rlsContext";

/** BE-14: statements slower than this are logged (SQL text only, never the parameter values). */
const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_MS ?? 300);

function rawText(arg: unknown): string {
  const text = typeof arg === "string" ? arg : (arg as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : "";
}

async function timed<T>(args: any[], run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    const ms = performance.now() - started;
    if (ms >= SLOW_QUERY_MS) {
      logger.warn({ ms: Math.round(ms), sql: rawText(args[0]).replace(/\s+/g, " ").slice(0, 300) }, "[db] slow query");
    }
  }
}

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
    if (hasCallback) return (super.query as any)(...args);
    if (!userId) return this.querySystem(args);
    return this.queryAsUser(userId, args);
  }

  /** Same as pg.Pool.query, but the slow-query timer starts once a connection is free (pool waits are not query time). */
  private async querySystem(args: any[]) {
    const client = await super.connect();
    let broken: Error | undefined;
    try {
      return await timed(args, () => (client.query as any)(...args));
    } catch (err) {
      if ((err as any)?.code === undefined) broken = err as Error; // connection-level failure: don't reuse
      throw err;
    } finally {
      client.release(broken);
    }
  }

  private async queryAsUser(userId: string, args: any[]) {
    const client = await super.connect();
    let broken: Error | undefined;
    try {
      await client.query(`BEGIN; ${setupSql(userId)}`);
      const result = await timed(args, () => (client.query as any)(...args));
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
    return timed(args, () => (originalQuery as any).apply(client, args));
  };
  (client as any).release = function (err?: Error | boolean) {
    delete (client as any).query; // back to the prototype method for the next checkout
    (client as any).release = originalRelease;
    return originalRelease.call(client, err);
  };
  return client;
}
