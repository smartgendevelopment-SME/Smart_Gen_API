import { z } from "zod";
import { SEARCH_TYPES } from "@/services/search/search.service";

const scope = {
  branch_id: z.string().trim().min(1).max(64).default("all"),
  department: z.enum(["repair", "inventory", "all"]).default("all"),
};
const limit = (def: number, max: number) => z.coerce.number().int().min(1).max(max).default(def);

export const summaryQuery = z.object(scope).strict();
export const revenueJobsQuery = z.object({ ...scope, range: z.enum(["7d", "30d", "90d"]).default("7d") }).strict();
export const branchesQuery = summaryQuery;
export const teamQuery = z.object({ ...scope, range: z.enum(["week", "month"]).default("week"), limit: limit(3, 20) }).strict();
export const activityQuery = z.object({ ...scope, limit: limit(10, 50) }).strict();

export const searchQuery = z
  .object({
    q: z.string().trim().min(2, "At least 2 characters").max(64),
    types: z
      .string()
      .default(SEARCH_TYPES.join(","))
      .transform((v) => [...new Set(v.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))])
      .pipe(z.array(z.enum(SEARCH_TYPES, { error: "Must be jobs, stock or users" })).min(1)),
    limit: limit(5, 20),
  })
  .strict();

export const notificationsQuery = z
  .object({
    unread: z.enum(["true", "false"]).optional().transform((v) => (v === undefined ? undefined : v === "true")),
    limit: limit(20, 100),
    before: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
