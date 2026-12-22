-- PR #2 review (BE-02).
-- 1. New users are not approved unless the code creating them says so. Every create path that
--    makes a usable account (admin bootstrap, shop owner, staff created by an admin, seeds) now
--    sets status = 'APPROVED' explicitly.
ALTER TABLE "User" ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- 2. Existing approved, active accounts were trusted before email verification was enforced.
--    Sign-in returns EMAIL_NOT_VERIFIED for an unverified user who was sent a verification email,
--    so mark these accounts verified to keep them from being locked out. Accounts that are not
--    approved and active are left as they are.
UPDATE "User"
   SET "isEmailVerified" = true
 WHERE "isEmailVerified" = false
   AND "status" = 'APPROVED'
   AND "isActive" = true;
