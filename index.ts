import "dotenv/config";
import app from "./app";
import { prisma } from "./db/prisma";
import { initSubscriptionJobs } from "./jobs/subscription.job";
import { initAuthCleanupJobs } from "./jobs/authCleanup.job";

const PORT = Number(process.env.PORT ?? 3000);

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on http://0.0.0.0:${PORT}`);
  
  // Initialize cron jobs
  initSubscriptionJobs();
  initAuthCleanupJobs();
});

async function shutdown(signal: string) {
  console.log(`\n🛑 Received ${signal}. Shutting down gracefully...`);

  server.close(async (err) => {
    if (err) {
      console.error("❌ Error closing HTTP server:", err);
      process.exit(1);
    }

    try {
      await prisma.$disconnect();
      console.log("✅ Prisma disconnected. Bye.");
      process.exit(0);
    } catch (e) {
      console.error("❌ Prisma disconnect failed:", e);
      process.exit(1);
    }
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));