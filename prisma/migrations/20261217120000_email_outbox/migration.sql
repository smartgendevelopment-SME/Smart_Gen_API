-- BE-11: transactional email outbox (email templates and delivery through Resend).
-- Apply by hand with psql (see docs/ERD_CHANGELOG.md), then re-apply rls/policies.sql.

CREATE TABLE IF NOT EXISTS "email_outbox" (
    "id" TEXT NOT NULL,
    "to_hash" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'en',
    "payload" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
    "locked_until" TIMESTAMP(3),
    "last_error" TEXT,
    "provider_message_id" TEXT,
    "user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
    "sent_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "email_outbox_status_next_attempt_at_idx" ON "email_outbox"("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "email_outbox_to_hash_created_at_idx" ON "email_outbox"("to_hash", "created_at");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_outbox_status_check') THEN
    ALTER TABLE "email_outbox"
      ADD CONSTRAINT "email_outbox_status_check" CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
      ADD CONSTRAINT "email_outbox_language_check" CHECK (language IN ('en', 'si', 'ta')),
      ADD CONSTRAINT "email_outbox_attempts_check" CHECK (attempts >= 0),
      -- A sent or failed email keeps no recipient or link.
      ADD CONSTRAINT "email_outbox_payload_cleared_check" CHECK (status IN ('pending', 'sending') OR payload IS NULL);
  END IF;
END $$;

-- Service role only (the worker); app users have no access. rls/policies.sql repeats this.
ALTER TABLE "email_outbox" ENABLE ROW LEVEL SECURITY;
