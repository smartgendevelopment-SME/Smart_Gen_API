-- BE-05: Registration - create account and verify email

-- AlterEnum (types already created by BE-02 / BE-07 migrations)
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'FRONT_DESK';
ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'UNVERIFIED';
ALTER TYPE "AuthAuditEvent" ADD VALUE IF NOT EXISTS 'ACCOUNT_CREATED';
ALTER TYPE "AuthAuditEvent" ADD VALUE IF NOT EXISTS 'EMAIL_VERIFIED';

-- AlterTable
ALTER TABLE "User"
  ALTER COLUMN "tenantId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "email_verified_at" TIMESTAMP(3),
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

-- CreateIndex
CREATE INDEX IF NOT EXISTS "email_verifications_user_id_created_at_idx" ON "email_verifications"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
