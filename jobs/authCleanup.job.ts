import cron from "node-cron";
import { logger } from "@/config/logger.config";
import { purgeExpiredAuthRows, purgeOldResetRequests, RESET_REQUEST_RETENTION_DAYS } from "@/services/auth/passwordReset.service";

/**
 * Daily at 03:15:
 *  - password_reset_requests older than RESET_REQUEST_RETENTION_DAYS (they hold the raw client IP, PR #5);
 *  - expired or used reset tokens and finished sign-in lockout rows, after a day (PR #6).
 */
export const initAuthCleanupJobs = () => {
  cron.schedule("15 3 * * *", async () => {
    try {
      const requests = await purgeOldResetRequests();
      const { resetTokens, loginAttempts } = await purgeExpiredAuthRows();
      logger.info(
        `[AuthCleanupJob] -> deleted ${requests} reset requests older than ${RESET_REQUEST_RETENTION_DAYS} days, ` +
          `${resetTokens} expired/used reset tokens, ${loginAttempts} old sign-in lockout rows`,
      );
    } catch (error: any) {
      logger.error(`[AuthCleanupJob] -> cleanup failed: ${error?.message}`);
    }
  });
  logger.info("[AuthCleanupJob] -> daily auth cleanup scheduled (15 3 * * *)");
};
