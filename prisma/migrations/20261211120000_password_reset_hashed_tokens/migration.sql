-- AlterEnum
ALTER TYPE "AuthAuditEvent" ADD VALUE 'PASSWORD_RESET_REQUESTED';

-- Reset tokens: store only a SHA-256 hash (BE-03).
ALTER TABLE "PasswordResetToken" ADD COLUMN "tokenHash" TEXT, ADD COLUMN "usedAt" TIMESTAMP(3);

-- Backfill: hash existing plain tokens (links already sent keep working until they expire),
-- and carry over the old "used" flag.
UPDATE "PasswordResetToken"
SET "tokenHash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
    "usedAt"    = CASE WHEN "used" THEN CURRENT_TIMESTAMP ELSE NULL END;

ALTER TABLE "PasswordResetToken" ALTER COLUMN "tokenHash" SET NOT NULL;

DROP INDEX "PasswordResetToken_token_key";
DROP INDEX "PasswordResetToken_token_idx";
ALTER TABLE "PasswordResetToken" DROP COLUMN "token", DROP COLUMN "used";

CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");

-- CreateTable
CREATE TABLE "password_reset_requests" (
    "id" TEXT NOT NULL,
    "email_hash" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "password_reset_requests_email_hash_created_at_idx" ON "password_reset_requests"("email_hash", "created_at");
CREATE INDEX "password_reset_requests_ip_created_at_idx" ON "password_reset_requests"("ip", "created_at");
