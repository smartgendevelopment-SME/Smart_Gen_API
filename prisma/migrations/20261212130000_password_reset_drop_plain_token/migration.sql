-- APPLY AFTER THE DEPLOY, once no app instance runs code older than BE-03/BE-04
-- (the old code reads and writes "token"/"used"). Second step of 20261211120000.
-- Removes the plain reset-token column, the old "used" flag and the bridging trigger.
-- Safe to run more than once.
DROP TRIGGER IF EXISTS password_reset_token_fill_hash ON "PasswordResetToken";
DROP FUNCTION IF EXISTS password_reset_token_fill_hash();

DROP INDEX IF EXISTS "PasswordResetToken_token_key";
DROP INDEX IF EXISTS "PasswordResetToken_token_idx";
ALTER TABLE "PasswordResetToken" DROP COLUMN IF EXISTS "token", DROP COLUMN IF EXISTS "used";
