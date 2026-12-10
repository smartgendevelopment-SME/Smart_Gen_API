/**
 * Preloaded before every test file (see the "test" script): points the app at the disposable
 * test database before any app module reads DATABASE_URL.
 */
import "dotenv/config";

if (!process.env.TEST_DATABASE_URL) {
  throw new Error("Set TEST_DATABASE_URL to a disposable database (schema pushed and rls/policies.sql applied).");
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "silent";
