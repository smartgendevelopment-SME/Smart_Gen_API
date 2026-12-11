-- BE-05: Registration - create account and verify email

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'FRONT_DESK';

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('UNVERIFIED', 'PENDING', 'APPROVED', 'REJECTED', 'DISABLED');

-- CreateEnum
CREATE TYPE "AuthAuditEvent" AS ENUM ('ACCOUNT_CREATED', 'EMAIL_VERIFIED');

-- AlterTable
ALTER TABLE "User"
  ALTER COLUMN "tenantId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "email_verified_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "status" "UserStatus" NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN IF NOT EXISTS "preferred_language" TEXT NOT NULL DEFAULT 'en';

-- CreateTable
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

-- CreateTable
CREATE TABLE IF NOT EXISTS "idempotency_keys" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "request_hash" TEXT NOT NULL,
  "status_code" INTEGER NOT NULL,
  "response_body" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "auth_audit_logs" (
  "id" TEXT NOT NULL,
  "event" "AuthAuditEvent" NOT NULL,
  "user_id" TEXT,
  "tenant_id" TEXT,
  "email_hash" TEXT NOT NULL,
  "ip" TEXT,
  "user_agent" TEXT,
  "reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "auth_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "email_verifications_user_id_created_at_idx" ON "email_verifications"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "idempotency_keys_scope_endpoint_key_key" ON "idempotency_keys"("scope", "endpoint", "key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "auth_audit_logs_user_id_idx" ON "auth_audit_logs"("user_id");
CREATE INDEX IF NOT EXISTS "auth_audit_logs_email_hash_idx" ON "auth_audit_logs"("email_hash");
CREATE INDEX IF NOT EXISTS "auth_audit_logs_created_at_idx" ON "auth_audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
