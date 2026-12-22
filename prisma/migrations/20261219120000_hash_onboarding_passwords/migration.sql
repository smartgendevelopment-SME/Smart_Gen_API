-- Onboarding requests stored the owner's sign-up password in plain text in "fullData".
-- Open requests: replace it with a bcrypt hash (owner.password_hash), which finalisation now uses.
-- Finished or rejected requests: the password is no longer needed, so it is removed.
-- Safe to run more than once: rows without owner.password are left alone.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

UPDATE "RegistrationRequest"
SET "fullData" = jsonb_set(
      "fullData" #- '{owner,password}',
      '{owner,password_hash}',
      to_jsonb(crypt("fullData" -> 'owner' ->> 'password', gen_salt('bf', 10)))
    )
WHERE "fullData" -> 'owner' ? 'password'
  AND status IN ('PENDING', 'APPROVED');

UPDATE "RegistrationRequest"
SET "fullData" = "fullData" #- '{owner,password}'
WHERE "fullData" -> 'owner' ? 'password';
