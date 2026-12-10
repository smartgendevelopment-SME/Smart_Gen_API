import { auditLog } from "@/services/audit/auditLog.service";
import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { v4 as uuidv4 } from "uuid";
import { RegisterShopRequest } from "@/types/dto/shop.dto";
import { sendAdminApprovalEmail, sendUserPaymentLinkEmail } from "@/services/email/email.service";
import { verifyPaymentIntent } from "@/services/stripe/stripe.service";
import { generateUniqueShopCode } from "@/services/shop/shop.service";
import { seedDefaultDepartments } from "@/services/admin/department.service";
import bcrypt from "bcrypt";

export const createRegistrationRequest = async (data: RegisterShopRequest) => {
  logger.info(`[RegistrationService] Creating request for shop: ${data.shop_name}`);

  // Check if email already exists in users or pending requests
  const existingUser = await prisma.user.findUnique({ where: { email: data.owner.email } });
  if (existingUser) throw { status: 400, message: "Email already registered" };

  const approvalToken = uuidv4();

  const request = await prisma.registrationRequest.create({
    data: {
      shopName: data.shop_name,
      ownerEmail: data.owner.email,
      ownerName: data.owner.name,
      fullData: data as any,
      approvalToken,
      status: "PENDING"
    }
  });

  await auditLog({
    action: "REGISTRATION_SUBMITTED",
    actorId: null,
    targetType: "onboarding_request",
    targetId: request.id,
    email: data.owner.email,
    metadata: { source: "shop_onboarding" },
  });

  try {
    await sendAdminApprovalEmail(request);
    logger.info(`[RegistrationService] Admin notification sent for request: ${request.id}`);
  } catch (error) {
    logger.error(`[RegistrationService] Failed to send admin email: ${error}`);
  }

  return { requestId: request.id, status: request.status };
};

export const approveRegistrationRequest = async (token: string) => {
  logger.info(`[RegistrationService] Approving a registration request`); // never log the token

  const request = await prisma.registrationRequest.findUnique({
    where: { approvalToken: token }
  });

  if (!request) throw { status: 404, message: "Registration request not found" };
  
  if (request.status === "COMPLETED") throw { status: 400, message: "Request is already COMPLETED" };
  
  // In development, allow APPROVED requests to be finalized again if they are stuck
  if (request.status !== "PENDING" && (process.env.NODE_ENV !== 'development' || request.status !== "APPROVED")) {
    throw { status: 400, message: `Request is already ${request.status}` };
  }

  const updatedRequest = await prisma.$transaction(async (tx) => {
    const updated = await tx.registrationRequest.update({
      where: { id: request.id },
      data: { status: "APPROVED" }
    });
    if (request.status === "PENDING") {
      // Approved through the link sent to the platform admin: no signed-in actor.
      await auditLog(
        { action: "REQUEST_APPROVED", actorId: null, targetType: "onboarding_request", targetId: request.id, email: request.ownerEmail, metadata: { source: "shop_onboarding" } },
        tx,
      );
    }
    return updated;
  });

  try {
    await sendUserPaymentLinkEmail(updatedRequest);
    logger.info(`[RegistrationService] Payment link sent to user: ${request.ownerEmail}`);
  } catch (error) {
    logger.error(`[RegistrationService] Failed to send payment email: ${error}`);
  }

  return { message: "Registration approved and payment link sent successfully" };
};

export const finalizeRegistration = async (requestId: string, paymentIntentId: string) => {
  logger.info(`[RegistrationService] Finalizing registration for request: ${requestId}`);

  const request = await prisma.registrationRequest.findUnique({
    where: { id: requestId }
  });

  if (!request) throw { status: 404, message: "Request not found" };
  if (request.status !== "APPROVED") throw { status: 400, message: "Request must be approved before payment" };

  // Verify Stripe Status (Bypass in TEST mode)
  if (process.env.PAYMENT_MODE === 'TEST') {
    logger.info(`[RegistrationService] MOCK PAYMENT VERIFIED for request: ${requestId}`);
  } else {
    const isPaid = await verifyPaymentIntent(paymentIntentId, requestId);
    if (!isPaid) throw { status: 400, message: "Payment not verified" };
  }

  const data = request.fullData as unknown as RegisterShopRequest;
  const hashedPassword = await bcrypt.hash(data.owner.password, 10);

  // atomic creation
  try {
    logger.info(`[RegistrationService] Starting transaction for request: ${requestId}`);
    const result = await prisma.$transaction(async (tx) => {
      const shopCode = await generateUniqueShopCode(tx);
      
      logger.info(`[RegistrationService] Upserting tenant: ${data.tenant_id}`);
      const tenant = await tx.tenant.upsert({
        where: { id: data.tenant_id },
        update: { name: data.shop_name },
        create: { id: data.tenant_id, name: data.shop_name },
      });
      await seedDefaultDepartments(tx, tenant.id); // BE-13 (idempotent)

      logger.info(`[RegistrationService] Upserting shop: ${data.shop_id}`);
      const shop = await tx.shop.upsert({
        where: { id: data.shop_id },
        update: {
          name: data.shop_name,
          brn: data.brn,
          address: data.address,
          city: data.city,
          phone: data.phone,
        },
        create: { 
          id: data.shop_id, 
          tenantId: data.tenant_id, 
          shopCode,
          name: data.shop_name, 
          brn: data.brn,
          address: data.address,
          city: data.city,
          country: data.country,
          phone: data.phone,
          branches: data.branches,
          repairTypes: data.repairTypes || [],
          plan: data.plan,
          subscriptionStatus: 'ACTIVE',
          subscriptionStartDate: new Date(),
          isActive: true
        },
      });

      const ownerEmail = data.owner.email.toLowerCase();
      const before = await tx.user.findUnique({ where: { email: ownerEmail }, select: { id: true, role: true, shopId: true } });
      const user = await tx.user.upsert({
        where: { email: data.owner.email.toLowerCase() },
        update: {
          password: hashedPassword,
          fullName: data.owner.name,
          role: "ADMIN",
          isSuperAdmin: true, // shop owner
          isActive: true,
          isEmailVerified: true
        },
        create: {
          tenantId: data.tenant_id,
          shopId: data.shop_id,
          fullName: data.owner.name,
          name: data.owner.name,
          email: data.owner.email.toLowerCase(),
          password: hashedPassword,
          role: "ADMIN",
          isSuperAdmin: true, // shop owner
          isEmailVerified: true,
          isActive: true
        }
      });

      if (!before) {
        await auditLog(
          { action: "ACCOUNT_CREATED", actorId: user.id, targetType: "user", targetId: user.id, tenantId: user.tenantId, branchId: user.shopId, email: ownerEmail, metadata: { source: "shop_onboarding", role: "ADMIN", request_id: requestId } },
          tx,
        );
      } else if (before.role !== "ADMIN") {
        await auditLog(
          { action: "ROLE_CHANGED", actorId: user.id, targetType: "user", targetId: user.id, tenantId: user.tenantId, branchId: user.shopId, email: ownerEmail, metadata: { source: "shop_onboarding", from_role: before.role, to_role: "ADMIN", request_id: requestId } },
          tx,
        );
      }
      logger.info(`[RegistrationService] Marking request as COMPLETED: ${requestId}`);
      await tx.registrationRequest.update({
        where: { id: requestId },
        data: { status: "COMPLETED", paymentId: paymentIntentId }
      });

      return { tenant, shop, user };
    });

    logger.info(`[RegistrationService] Registration finalized for request ${requestId}`);
    return result;
  } catch (error: any) {
    logger.error(`[RegistrationService] TRANSACTION FAILED: ${error.message}`);
    throw { status: 500, message: `Finalization failed: ${error.message}` };
  }
};

export const getRegistrationRequestStatus = async (id: string) => {
  const request = await prisma.registrationRequest.findUnique({
    where: { id },
    select: { id: true, status: true, shopName: true, ownerEmail: true, ownerName: true, createdAt: true, fullData: true }
  });
  if (!request) throw { status: 404, message: "Request not found" };
  return request;
};

export const getAllRegistrationRequests = async (status?: string) => {
  return await prisma.registrationRequest.findMany({
    where: status ? { status: status as any } : {},
    orderBy: { createdAt: "desc" }
  });
};

export const resendAdminApprovalEmail = async (id: string) => {
  logger.info(`[RegistrationService] Resending admin notification for request: ${id}`);

  const request = await prisma.registrationRequest.findUnique({
    where: { id }
  });

  if (!request) {
    throw { status: 404, message: "Registration request not found" };
  }

  if (request.status === "COMPLETED") {
    throw { status: 400, message: "This registration has already been completed." };
  }

  try {
    await sendAdminApprovalEmail(request);
    logger.info(`[RegistrationService] Admin notification resent for request: ${id}`);
  } catch (error) {
    logger.error(`[RegistrationService] Failed to resend admin email: ${error}`);
    throw { status: 500, message: "Failed to send admin notification email." };
  }

  return { message: "Admin notification resent successfully" };
};

export const createStaffMember = async (data: any) => {
  logger.info(`[RegistrationService] Creating staff member request`);

  // 1. Verify shopId exists
  const shop = await prisma.shop.findUnique({
    where: { id: data.shopId }
  });

  if (!shop) {
    throw { status: 404, message: "Invalid Shop ID provided. Please get the correct Shop ID from your manager." };
  }

  // 2. Check if email exists
  const existingUser = await prisma.user.findUnique({ where: { email: data.email } });
  if (existingUser) {
    throw { status: 400, message: "Email is already registered" };
  }

  // 3. Hash password
  const hashedPassword = await bcrypt.hash(data.password, 10);

  // 4. Create user linked to shop's tenant and shopId
  const user = await prisma.$transaction(async (tx) => {
   const created = await tx.user.create({
    data: {
      tenantId: shop.tenantId,
      shopId: shop.id,
      fullName: `${data.firstName} ${data.lastName}`.trim(),
      name: `${data.firstName} ${data.lastName}`.trim(),
      email: data.email,
      password: hashedPassword,
      role: "TECHNICIAN", // default assigned role
      isActive: false, // Must be approved by manager/admin
      status: "PENDING",
      isEmailVerified: true
    }
   });
   const audit = { actorId: created.id, targetType: "user" as const, targetId: created.id, tenantId: shop.tenantId, branchId: shop.id, email: data.email, metadata: { source: "onboarding_staff_request", role: "TECHNICIAN" } };
   await auditLog({ ...audit, action: "ACCOUNT_CREATED" }, tx);
   await auditLog({ ...audit, action: "REGISTRATION_SUBMITTED" }, tx);
   return created;
  });

  logger.info(`[RegistrationService] Successfully created staff ${user.id} in shop ${shop.id}`);
  return { message: "Staff registration successful", user: { id: user.id, email: user.email, shopId: user.shopId } };
};
