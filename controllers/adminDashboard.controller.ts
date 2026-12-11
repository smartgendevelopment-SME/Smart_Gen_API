import type { Request, Response } from "express";
import { z } from "zod";
import { logger } from "@/config/logger.config";
import type { AuthRequest } from "@/types/auth.types";
import { AdminError } from "@/utils/adminErrors";
import { zodFieldErrors } from "@/validators/auth/registration.validator";
import type { AdminActor } from "@/services/admin/adminAccess.service";
import {
  getActivity,
  getBranchComparison,
  getRevenueJobs,
  getSummary,
  getTeamPerformance,
  resolveScope,
} from "@/services/dashboard/adminDashboard.service";
import { search } from "@/services/search/search.service";
import { listNotifications, markAllRead, markRead } from "@/services/notification/userNotification.service";
import {
  activityQuery,
  branchesQuery,
  notificationsQuery,
  revenueJobsQuery,
  searchQuery,
  summaryQuery,
  teamQuery,
} from "@/validators/admin/dashboard.validator";

type Req = AuthRequest & { admin?: AdminActor };

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) throw new AdminError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) });
  return parsed.data;
}

const handle =
  (where: string, fn: (req: Req) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      res.json(await fn(req as Req));
    } catch (error) {
      if (error instanceof AdminError) return res.status(error.status).json(error.toJSON());
      logger.error({ err: (error as any)?.message }, `[Dashboard] ${where} unexpected failure`);
      return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
    }
  };

const actor = (req: Req) => req.admin!;

// ── /admin/dashboard (admins only: requireAdmin from BE-13 runs first) ──────
export const summary = handle("summary", async (req) => {
  const q = parse(summaryQuery, req.query);
  return getSummary(actor(req), await resolveScope(actor(req), q));
});

export const revenueJobs = handle("revenueJobs", async (req) => {
  const q = parse(revenueJobsQuery, req.query);
  return getRevenueJobs(actor(req), await resolveScope(actor(req), q), q.range);
});

export const branches = handle("branches", async (req) => {
  const q = parse(branchesQuery, req.query);
  return getBranchComparison(actor(req), await resolveScope(actor(req), q));
});

export const teamPerformance = handle("teamPerformance", async (req) => {
  const q = parse(teamQuery, req.query);
  return getTeamPerformance(actor(req), await resolveScope(actor(req), q), q.range, q.limit);
});

export const activity = handle("activity", async (req) => {
  const q = parse(activityQuery, req.query);
  return getActivity(actor(req), await resolveScope(actor(req), q), q.limit);
});

// ── /search (any signed-in staff, RLS-scoped) ───────────────────────────────
export const globalSearch = handle("search", async (req) => {
  const q = parse(searchQuery, req.query);
  return search(q.q, q.types, q.limit);
});

// ── /notifications (the signed-in user's own) ───────────────────────────────
export const notifications = handle("notifications", async (req) => listNotifications(req.user!.id, parse(notificationsQuery, req.query)));
export const readOne = handle("readNotification", async (req) => markRead(req.user!.id, String(req.params.id)));
export const readAll = handle("readAllNotifications", async (req) => markAllRead(req.user!.id));
