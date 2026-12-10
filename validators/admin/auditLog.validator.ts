import { z } from "zod";
import { AUTH_AUDIT_ACTIONS } from "@/services/audit/auditLog.service";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar day (company time zone) or an ISO 8601 timestamp with a zone. */
const when = z
  .string()
  .trim()
  .refine((v) => (DATE.test(v) ? !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) : /[zZ]|[+-]\d{2}:?\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))), {
    message: "Use YYYY-MM-DD or an ISO 8601 date-time with a time zone",
  });

/** GET /admin/audit-logs?branch_id=&action=&from=&to=&page=&page_size= */
export const auditLogsQuery = z
  .object({
    branch_id: z.string().trim().min(1).max(64).default("all"),
    action: z
      .string()
      .optional()
      .transform((v) => (v ? [...new Set(v.split(",").map((a) => a.trim().toUpperCase()).filter(Boolean))] : []))
      .pipe(z.array(z.enum(AUTH_AUDIT_ACTIONS, { error: `Must be one of ${AUTH_AUDIT_ACTIONS.join(", ")}` }))),
    from: when.optional(),
    to: when.optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    page_size: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export type AuditLogsQuery = z.infer<typeof auditLogsQuery>;
export const isDateOnly = (v: string) => DATE.test(v);
