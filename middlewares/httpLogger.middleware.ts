import pinoHttp from "pino-http";
import type { IncomingMessage, ServerResponse } from "http";
import { logger } from "@/config/logger.config";

/** Query parameters that carry secrets (reset links, invitations). Their values never reach the logs. */
const SECRET_QUERY_PARAMS = ["token"];

/** The request URL with secret query values replaced, e.g. /reset/validate?token=[REDACTED]. */
export function redactUrl(url: string | undefined): string | undefined {
  if (!url || !url.includes("?")) return url;
  const [path, query] = url.split("?", 2);
  const params = new URLSearchParams(query);
  let changed = false;
  for (const name of SECRET_QUERY_PARAMS) {
    if (params.has(name)) {
      params.set(name, "[REDACTED]");
      changed = true;
    }
  }
  return changed ? `${path}?${params.toString().replace(/%5BREDACTED%5D/g, "[REDACTED]")}` : url;
}

const httpLoggerMiddleware = pinoHttp({
  logger,
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "req.body.password",
      "req.body.confirmPassword",
      "req.body.token",
      "req.body.accessToken",
      "req.body.refreshToken",
    ],
    censor: "[REDACTED]",
  },
  serializers: {
    req(req: IncomingMessage & { body?: unknown }) {
      return {
        method: req.method,
        url: redactUrl(req.url),
        body: (req as any).body,
      };
    },
    res(res: ServerResponse) {
      return {
        statusCode: res.statusCode,
      };
    },
  },
});

export default httpLoggerMiddleware;