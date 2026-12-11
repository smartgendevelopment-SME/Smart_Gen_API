-- ============================================================================
-- BE-05 Registration: create account and verify email (6-digit code)
--
-- Originally written against main (feat/be-05-registration). Rewritten when BE-05 was merged into the
-- BE-02..BE-10 line (BE-12), so it applies after 20261211120000 on databases that already have
-- UserStatus, AuthAuditEvent, auth_audit_logs and idempotency_keys. Idempotent: safe to run twice.
-- Apply with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f <this file>   (no -1: ALTER TYPE ... ADD VALUE)
-- ============================================================================

-- 1. Account lifecycle: UNVERIFIED (signed up, code not entered) -> REGISTERED (BE-07) -> PENDING -> ...
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'FRONT_DESK';
ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'UNVERIFIED' BEFORE 'REGISTERED';

-- 2. A self-registered user has no company until their registration request (BE-07) names one.
ALTER TABLE "User"
  ALTER COLUMN "tenantId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "email_verified_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "preferred_language" TEXT NOT NULL DEFAULT 'en';

-- 3. Email verification codes: only the SHA-256 of the code is stored.
CREATE TABLE IF NOT EXISTS "email_verifications" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "code_hash" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "is_resend" BOOLEAN NOT NULL DEFAULT false,
  "used_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "email_verifications_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "email_verifications_user_id_created_at_idx" ON "email_verifications"("user_id", "created_at");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_verifications_user_id_fkey') THEN
    ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
-- Service-only table (sign-up runs without a user session). Policies: rls/policies.sql.
ALTER TABLE "email_verifications" ENABLE ROW LEVEL SECURITY;

-- 4. Idempotency keys belong to a scope: the user id (BE-07) or "public" (BE-05 sign-up, no user yet).
--    Existing rows keep their user id as the scope.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'idempotency_keys' AND column_name = 'user_id') THEN
    ALTER TABLE "idempotency_keys" RENAME COLUMN "user_id" TO "scope";
  END IF;
END $$;
DROP INDEX IF EXISTS "idempotency_keys_user_id_endpoint_key_key";
CREATE UNIQUE INDEX IF NOT EXISTS "idempotency_keys_scope_endpoint_key_key" ON "idempotency_keys"("scope", "endpoint", "key");
