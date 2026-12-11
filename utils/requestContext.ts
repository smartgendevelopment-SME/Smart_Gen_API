import { AsyncLocalStorage } from "async_hooks";
import type { NextFunction, Request, Response } from "express";

/**
 * BE-10: facts about the HTTP request that the audit log records, available to any code the
 * request runs (services, transactions, setImmediate callbacks) without passing them around.
 */
export type RequestContext = { ip: string | null; userAgent: string | null };

const storage = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * Must run after `app.set("trust proxy", ...)`: req.ip is then the client address taken from
 * X-Forwarded-For, trusting only the configured proxy hops (Railway's edge), so a client cannot
 * spoof it by sending its own header.
 */
export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  const ip = req.ip ?? req.socket.remoteAddress ?? null;
  storage.run({ ip: ip ? ip.replace(/^::ffff:/, "") : null, userAgent: req.get("user-agent")?.slice(0, 512) ?? null }, () => next());
}

/**
 * Express "trust proxy" from TRUST_PROXY: a hop count ("1"), true/false, or addresses/subnets
 * ("loopback, 10.0.0.0/8"). Default: 1 hop in production (Railway's proxy), loopback elsewhere.
 */
export function trustProxySetting(value = process.env.TRUST_PROXY, nodeEnv = process.env.NODE_ENV): boolean | number | string {
  const v = value?.trim();
  if (!v) return nodeEnv === "production" ? 1 : "loopback";
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}
