import { prisma } from "@/db/prisma";
import { logger } from "@/config/logger.config";
import { v4 as uuidv4 } from "uuid";
import { RegisterShopRequest } from "@/types/dto/shop.dto";
import { sendAdminApprovalEmail, sendUserPaymentLinkEmail } from "@/services/email/email.service";
import { verifyPaymentIntent } from "@/services/stripe/stripe.service";
import { generateUniqueShopCode } from "@/services/shop/shop.service";
import bcrypt from "bcrypt";

/**
 * What fullData stores for the owner: the bcrypt hash only, never the password itself.
 * (Requests made before this change held the plain password; the 20261219120000 migration hashes them.)
 */
type StoredOwner = { name: string; email: string; password_hash?: string; password?: string };
type StoredRegistrationData = Omit<RegisterShopRequest, "owner"> & { owner: StoredOwner };

const ONBOARDING_BCRYPT_ROUNDS = 10;

/** The owner's password hash from a stored request; hashes a legacy plain password if one is left. */
async function ownerPasswordHash(owner: StoredOwner): Promise<string> {
  if (owner.password_hash) return owner.password_hash;
  if (owner.password) return bcrypt.hash(owner.password, ONBOARDING_BCRYPT_ROUNDS);
  throw { status: 500, message: "Registration request has no owner password" };
}

export const createRegistrationRequest = async (data: RegisterShopRequest) => {
  logger.info(`[RegistrationService] Creating request for shop: ${data.shop_name}`);

  // Check if email already exists in users or pending requests
  const existingUser = await prisma.user.findUnique({ where: { email: data.owner.email } });
  if (existingUser) throw { status: 400, message: "Email already registered" };

  const approvalToken = uuidv4();

  // Hash now: the request waits for approval and payment, and the plain password must never be stored.
  const { password, ...owner } = data.owner;
  const stored: StoredRegistrationData = {
    ...data,
    owner: { ...owner, password_hash: await bcrypt.hash(password, ONBOARDING_BCRYPT_ROUNDS) },
  };

  const request = await prisma.registrationRequest.create({
    data: {
      shopName: data.shop_name,
      ownerEmail: data.owner.email,
      ownerName: data.owner.name,
      fullData: stored as any,
      approvalToken,
      status: "PENDING"
    }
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
  logger.info(`[RegistrationService] Approving request with token: ${token}`);

  const request = await prisma.registrationRequest.findUnique({
    where: { approvalToken: token }
  });

  if (!request) throw { status: 404, message: "Registration request not found" };
  
  if (request.status === "COMPLETED") throw { status: 400, message: "Request is already COMPLETED" };
  
  // In development, allow APPROVED requests to be finalized again if they are stuck
  if (request.status !== "PENDING" && (process.env.NODE_ENV !== 'development' || request.status !== "APPROVED")) {
    throw { status: 400, message: `Request is already ${request.status}` };
  }

  const updatedRequest = await prisma.registrationRequest.update({
    where: { id: request.id },
    data: { status: "APPROVED" }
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

  const data = request.fullData as unknown as StoredRegistrationData;
  const hashedPassword = await ownerPasswordHash(data.owner);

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

      logger.info(`[RegistrationService] Upserting admin user: ${data.owner.email.toLowerCase()}`);
      const user = await tx.user.upsert({
        where: { email: data.owner.email.toLowerCase() },
        update: {
          password: hashedPassword,
          fullName: data.owner.name,
          role: "ADMIN",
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
          status: "APPROVED",
          isEmailVerified: true,
          isActive: true
        }
      });

      logger.info(`[RegistrationService] Marking request as COMPLETED: ${requestId}`);
      await tx.registrationRequest.update({
        where: { id: requestId },
        data: { status: "COMPLETED", paymentId: paymentIntentId }
      });

      return { tenant, shop, user };
    });

    logger.info(`[RegistrationService] Registration finalized successfully for ${data.owner.email}`);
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
  logger.info(`[RegistrationService] Creating staff member request for: ${data.email}`);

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
  const user = await prisma.user.create({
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

  logger.info(`[RegistrationService] Successfully created staff ${user.id} in shop ${shop.id}`);
  return { message: "Staff registration successful", user: { id: user.id, email: user.email, shopId: user.shopId } };
};
