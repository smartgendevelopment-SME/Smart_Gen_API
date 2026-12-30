-- PR #4 review (BE-08): foreign keys for user_branch_roles.
-- (staff_registration_requests and invitations get theirs in 20261209130000_registration_foreign_keys.)
-- Idempotent: safe to run more than once.

-- 1. Rows whose required parent no longer exists can't satisfy the new keys.
DELETE FROM "user_branch_roles" r
 WHERE NOT EXISTS (SELECT 1 FROM "User"   u WHERE u.id = r.user_id)
    OR NOT EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id = r.tenant_id)
    OR NOT EXISTS (SELECT 1 FROM "Shop"   s WHERE s.id = r.shop_id);
UPDATE "user_branch_roles" r SET granted_by_id = NULL
 WHERE granted_by_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = r.granted_by_id);

-- 2. The keys (names match what Prisma generates from schema.prisma).
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN SELECT * FROM (VALUES
    ('user_branch_roles_user_id_fkey',       'user_id',       '"User"("id")',   'CASCADE'),
    ('user_branch_roles_tenant_id_fkey',     'tenant_id',     '"Tenant"("id")', 'CASCADE'),
    ('user_branch_roles_shop_id_fkey',       'shop_id',       '"Shop"("id")',   'CASCADE'),
    ('user_branch_roles_granted_by_id_fkey', 'granted_by_id', '"User"("id")',   'SET NULL')
  ) AS t(name, col, ref, on_delete)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.name) THEN
      EXECUTE format('ALTER TABLE "user_branch_roles" ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE %s ON UPDATE CASCADE',
                     fk.name, fk.col, fk.ref, fk.on_delete);
    END IF;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS "user_branch_roles_granted_by_id_idx" ON "user_branch_roles"("granted_by_id");
