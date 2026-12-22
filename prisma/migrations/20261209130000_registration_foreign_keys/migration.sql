-- PR #3 review (BE-07): foreign keys for staff_registration_requests and invitations.
-- idempotency_keys gets none on purpose: once BE-05 is merged its owner column is `scope`, which is
-- a user id or "public" (sign-up before an account exists).
-- Idempotent: safe to run more than once.

-- 1. Rows whose required parent no longer exists can't satisfy the new keys.
DELETE FROM "staff_registration_requests" r
 WHERE NOT EXISTS (SELECT 1 FROM "User"   u WHERE u.id = r.user_id)
    OR NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id = r.tenant_id)
    OR NOT EXISTS (SELECT 1 FROM "Shop"   s WHERE s.id = r.shop_id);
DELETE FROM "invitations" i
 WHERE NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id = i.tenant_id)
    OR NOT EXISTS (SELECT 1 FROM "Shop"   s WHERE s.id = i.shop_id);

-- 2. Optional references to rows that are gone become NULL.
UPDATE "staff_registration_requests" r SET approver_id = NULL
 WHERE approver_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = r.approver_id);
UPDATE "staff_registration_requests" r SET reviewed_by_id = NULL
 WHERE reviewed_by_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = r.reviewed_by_id);
UPDATE "staff_registration_requests" r SET invitation_id = NULL
 WHERE invitation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "invitations" i WHERE i.id = r.invitation_id);
UPDATE "invitations" i SET used_by_user_id = NULL
 WHERE used_by_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = i.used_by_user_id);
UPDATE "invitations" i SET created_by_id = NULL
 WHERE created_by_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = i.created_by_id);

-- 3. The keys (names match what Prisma generates from schema.prisma).
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN SELECT * FROM (VALUES
    ('staff_registration_requests', 'staff_registration_requests_user_id_fkey',        'user_id',         '"User"("id")',        'CASCADE'),
    ('staff_registration_requests', 'staff_registration_requests_tenant_id_fkey',      'tenant_id',       '"Tenant"("id")',      'CASCADE'),
    ('staff_registration_requests', 'staff_registration_requests_shop_id_fkey',        'shop_id',         '"Shop"("id")',        'CASCADE'),
    ('staff_registration_requests', 'staff_registration_requests_approver_id_fkey',    'approver_id',     '"User"("id")',        'SET NULL'),
    ('staff_registration_requests', 'staff_registration_requests_reviewed_by_id_fkey', 'reviewed_by_id',  '"User"("id")',        'SET NULL'),
    ('staff_registration_requests', 'staff_registration_requests_invitation_id_fkey',  'invitation_id',   '"invitations"("id")', 'SET NULL'),
    ('invitations',                 'invitations_tenant_id_fkey',                      'tenant_id',       '"Tenant"("id")',      'CASCADE'),
    ('invitations',                 'invitations_shop_id_fkey',                        'shop_id',         '"Shop"("id")',        'CASCADE'),
    ('invitations',                 'invitations_used_by_user_id_fkey',                'used_by_user_id', '"User"("id")',        'SET NULL'),
    ('invitations',                 'invitations_created_by_id_fkey',                  'created_by_id',   '"User"("id")',        'SET NULL')
  ) AS t(tbl, name, col, ref, on_delete)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.name) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE %s ON UPDATE CASCADE',
                     fk.tbl, fk.name, fk.col, fk.ref, fk.on_delete);
    END IF;
  END LOOP;
END $$;

-- 4. Indexes for the new keys that had none (deleting a user/shop checks these columns).
CREATE INDEX IF NOT EXISTS "staff_registration_requests_approver_id_idx"    ON "staff_registration_requests"("approver_id");
CREATE INDEX IF NOT EXISTS "staff_registration_requests_reviewed_by_id_idx" ON "staff_registration_requests"("reviewed_by_id");
CREATE INDEX IF NOT EXISTS "staff_registration_requests_invitation_id_idx"  ON "staff_registration_requests"("invitation_id");
CREATE INDEX IF NOT EXISTS "invitations_shop_id_idx"                        ON "invitations"("shop_id");
CREATE INDEX IF NOT EXISTS "invitations_used_by_user_id_idx"                ON "invitations"("used_by_user_id");
CREATE INDEX IF NOT EXISTS "invitations_created_by_id_idx"                  ON "invitations"("created_by_id");
