import cron from "node-cron";
import { logger } from "@/config/logger.config";
import { purgeOldResetRequests, RESET_REQUEST_RETENTION_DAYS } from "@/services/auth/passwordReset.service";

/**
 * PR #5 review: password_reset_requests holds the raw client IP, so it is not kept forever.
 * Every day at 03:15 rows older than RESET_REQUEST_RETENTION_DAYS are deleted.
 */
export const initAuthCleanupJobs = () => {
  cron.schedule("15 3 * * *", async () => {
    try {
      const deleted = await purgeOldResetRequests();
      logger.info(`[AuthCleanupJob] -> deleted ${deleted} password reset requests older than ${RESET_REQUEST_RETENTION_DAYS} days`);
    } catch (error: any) {
      logger.error(`[AuthCleanupJob] -> cleanup failed: ${error?.message}`);
    }
  });
  logger.info("[AuthCleanupJob] -> daily reset-request cleanup scheduled (15 3 * * *)");
};
