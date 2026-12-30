-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuthAuditEvent" ADD VALUE 'REQUEST_APPROVED';
ALTER TYPE "AuthAuditEvent" ADD VALUE 'REQUEST_REJECTED';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "isSuperAdmin" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "auth_audit_logs" ADD COLUMN     "actor_id" TEXT;

-- CreateTable
CREATE TABLE "user_branch_roles" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "granted_by_id" TEXT,
    "granted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_branch_roles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_branch_roles_shop_id_role_idx" ON "user_branch_roles"("shop_id", "role");

-- CreateIndex
CREATE INDEX "user_branch_roles_tenant_id_idx" ON "user_branch_roles"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_branch_roles_user_id_shop_id_key" ON "user_branch_roles"("user_id", "shop_id");


-- Backfill: the first ADMIN of each company (the owner who registered the shop) is the super admin.
-- Only an approved, active admin can become the owner (PR #4 review): a disabled first admin is
-- skipped and the next one by creation date is used.
UPDATE "User" u SET "isSuperAdmin" = true
FROM (
  SELECT DISTINCT ON ("tenantId") id FROM "User"
  WHERE role = 'ADMIN' AND status = 'APPROVED' AND "isActive" = true
  ORDER BY "tenantId", "createdAt", id
) owner
WHERE u.id = owner.id;

-- Backfill: every user's current branch becomes a branch role, so existing access is unchanged.
INSERT INTO "user_branch_roles" ("id", "user_id", "tenant_id", "shop_id", "role", "granted_at")
SELECT 'ubr_' || md5(u.id || u."shopId"), u.id, u."tenantId", u."shopId", u.role, CURRENT_TIMESTAMP
FROM "User" u
WHERE u."shopId" IS NOT NULL AND u.status = 'APPROVED'
ON CONFLICT ("user_id", "shop_id") DO NOTHING;
