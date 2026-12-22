-- AlterEnum
ALTER TYPE "AuthAuditEvent" ADD VALUE 'PASSWORD_RESET_REQUESTED';

-- Reset tokens: store only a SHA-256 hash (BE-03).
--
-- Rolling-deploy safe (PR #6 review): this migration only ADDS. The old "token" and "used" columns
-- stay until 20261212130000_password_reset_drop_plain_token, which is applied after every app
-- instance runs the new code. Meanwhile:
--  - old instances can still insert reset tokens: "token" becomes nullable and a trigger fills
--    "tokenHash" (and "usedAt" from "used") for rows they write;
--  - new instances never write "token".
ALTER TABLE "PasswordResetToken" ADD COLUMN "tokenHash" TEXT, ADD COLUMN "usedAt" TIMESTAMP(3);

-- Backfill: hash existing plain tokens (links already sent keep working until they expire),
-- and carry over the old "used" flag.
UPDATE "PasswordResetToken"
SET "tokenHash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
    "usedAt"    = CASE WHEN "used" THEN CURRENT_TIMESTAMP ELSE NULL END;

ALTER TABLE "PasswordResetToken" ALTER COLUMN "token" DROP NOT NULL;

CREATE OR REPLACE FUNCTION password_reset_token_fill_hash() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."token" IS NOT NULL AND NEW."tokenHash" IS NULL THEN
    NEW."tokenHash" := encode(sha256(convert_to(NEW."token", 'UTF8')), 'hex');
  END IF;
  IF NEW."used" IS TRUE AND NEW."usedAt" IS NULL THEN
    NEW."usedAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER password_reset_token_fill_hash
BEFORE INSERT OR UPDATE ON "PasswordResetToken"
FOR EACH ROW EXECUTE FUNCTION password_reset_token_fill_hash();

-- Plain tokens that can no longer be used are not kept.
UPDATE "PasswordResetToken" SET "token" = NULL WHERE "expiresAt" < CURRENT_TIMESTAMP OR "usedAt" IS NOT NULL;

ALTER TABLE "PasswordResetToken" ALTER COLUMN "tokenHash" SET NOT NULL;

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
