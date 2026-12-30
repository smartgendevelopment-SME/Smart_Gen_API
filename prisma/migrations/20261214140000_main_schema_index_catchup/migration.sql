-- Index changes made to schema.prisma on main (PRs #19-#21) without a migration.
-- Generated with prisma migrate diff; indexes only, no data changes.
-- Safe to run twice and on databases that already got these indexes through db push.

-- DropIndex
DROP INDEX IF EXISTS "Appointment_scheduledAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "Appointment_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "AuditLog_tenantId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Customer_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "CustomerNote_customerId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Device_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "EmailVerificationToken_token_idx";

-- DropIndex
DROP INDEX IF EXISTS "Notification_isCleared_idx";

-- DropIndex
DROP INDEX IF EXISTS "Notification_isRead_idx";

-- DropIndex
DROP INDEX IF EXISTS "Notification_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "PartsInventory_category_idx";

-- DropIndex
DROP INDEX IF EXISTS "PartsInventory_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Payment_paymentDate_idx";

-- DropIndex
DROP INDEX IF EXISTS "Payment_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "PurchaseOrder_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "RegistrationRequest_approvalToken_idx";

-- DropIndex
DROP INDEX IF EXISTS "Repair_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Repair_technicianId_idx";

-- DropIndex
DROP INDEX IF EXISTS "RepairNote_repairId_idx";

-- DropIndex
DROP INDEX IF EXISTS "RepairTimelineEvent_repairId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Task_assignedToUserId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Task_shopId_idx";

-- DropIndex
DROP INDEX IF EXISTS "Task_status_idx";

-- DropIndex
DROP INDEX IF EXISTS "auth_audit_logs_email_hash_idx";

-- DropIndex
DROP INDEX IF EXISTS "auth_audit_logs_user_id_idx";

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Appointment_shopId_scheduledAt_idx" ON "Appointment"("shopId", "scheduledAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Appointment_technicianId_scheduledAt_idx" ON "Appointment"("technicianId", "scheduledAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Appointment_customerId_idx" ON "Appointment"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AuditLog_tenantId_createdAt_idx" ON "AuditLog"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Customer_shopId_phone_idx" ON "Customer"("shopId", "phone");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Customer_shopId_createdAt_idx" ON "Customer"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CustomerNote_customerId_createdAt_idx" ON "CustomerNote"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CustomerNote_userId_idx" ON "CustomerNote"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Device_shopId_status_idx" ON "Device"("shopId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Notification_shopId_isCleared_isRead_createdAt_idx" ON "Notification"("shopId", "isCleared", "isRead", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PartsInventory_shopId_category_idx" ON "PartsInventory"("shopId", "category");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PartsInventory_shopId_partNumber_idx" ON "PartsInventory"("shopId", "partNumber");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PasswordResetToken_expiresAt_idx" ON "PasswordResetToken"("expiresAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Payment_shopId_paymentDate_idx" ON "Payment"("shopId", "paymentDate");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PurchaseOrder_shopId_status_idx" ON "PurchaseOrder"("shopId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Repair_shopId_status_idx" ON "Repair"("shopId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Repair_shopId_createdAt_idx" ON "Repair"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Repair_technicianId_status_idx" ON "Repair"("technicianId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RepairNote_repairId_createdAt_idx" ON "RepairNote"("repairId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RepairNote_userId_idx" ON "RepairNote"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RepairPartsUsed_addedByUserId_idx" ON "RepairPartsUsed"("addedByUserId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RepairTimelineEvent_repairId_createdAt_idx" ON "RepairTimelineEvent"("repairId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_shopId_status_idx" ON "Task"("shopId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_assignedToUserId_status_idx" ON "Task"("assignedToUserId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_createdByUserId_idx" ON "Task"("createdByUserId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_repairId_idx" ON "Task"("repairId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "auth_audit_logs_user_id_created_at_idx" ON "auth_audit_logs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "auth_audit_logs_email_hash_created_at_idx" ON "auth_audit_logs"("email_hash", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at");

