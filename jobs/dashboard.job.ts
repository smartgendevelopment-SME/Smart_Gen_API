import cron from "node-cron";
import { logger } from "@/config/logger.config";
import { prisma } from "@/db/prisma";

/**
 * BE-14 scheduled database work (pg_cron is not available on this Postgres, so node-cron runs it):
 *  - every 15 minutes: notify_overdue_jobs() (de-duplicated per job and due date)
 *  - 00:30 Asia/Colombo: refresh the daily rollup for today and yesterday (late corrections)
 * Each run takes a transaction-level advisory lock, so with several app instances only one does the work.
 */
async function runLocked(name: string, sql: string): Promise<number | null> {
  return prisma.$transaction(async (tx) => {
    const [{ locked }] = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(
      `SELECT pg_try_advisory_xact_lock(hashtext('be14:${name}')) AS locked`,
    );
    if (!locked) return null;
    const [{ n }] = await tx.$queryRawUnsafe<Array<{ n: number }>>(sql);
    return n;
  }, { timeout: 120_000 });
}

export async function runOverdueNotifications() {
  return runLocked("overdue", "SELECT public.notify_overdue_jobs() AS n");
}

export async function runNightlyRollup() {
  return runLocked("rollup", "SELECT public.refresh_daily_branch_metrics_all(1) AS n");
}

export const initDashboardJobs = () => {
  cron.schedule("*/15 * * * *", async () => {
    try {
      const n = await runOverdueNotifications();
      if (n) logger.info({ notifications: n }, "[DashboardJob] overdue job notifications sent");
    } catch (error: any) {
      logger.error({ err: error?.message }, "[DashboardJob] overdue notifications failed");
    }
  });

  cron.schedule(
    "30 0 * * *",
    async () => {
      try {
        const n = await runNightlyRollup();
        logger.info({ branches: n }, "[DashboardJob] daily_branch_metrics refreshed");
      } catch (error: any) {
        logger.error({ err: error?.message }, "[DashboardJob] rollup refresh failed");
      }
    },
    { timezone: "Asia/Colombo" },
  );

  logger.info("[DashboardJob] overdue notifications (*/15 * * * *) and nightly rollup (00:30 Asia/Colombo) scheduled");
};
