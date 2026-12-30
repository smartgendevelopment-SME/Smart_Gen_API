import { prisma } from "@/db/prisma";
import { hashNewPassword } from "@/services/auth/passwordChange.service";
import { assertNoPendingRequest, rejectPendingRequestOnDisable } from "@/services/registration/requestSync.service";


export const getTenantUsers = async (tenantId: string) => {
  return prisma.user.findMany({
    where: { tenantId },
    select: { id: true, email: true, role: true, isActive: true, tenantId: true, shopId: true, createdAt: true, updatedAt: true },
  });
};

export const getTenantUserById = async (id: string, tenantId: string) => {
  const user = await prisma.user.findFirst({
    where: { id, tenantId },
    select: { id: true, email: true, role: true, isActive: true, tenantId: true, shopId: true, createdAt: true, updatedAt: true },
  });

  if (!user) {
    throw { status: 404, message: "User not found" };
  }

  return user;
};

export const createTenantUser = async (
  tenantId: string,
  data: {
    email: string;
    password: string;
    role: "ADMIN" | "MANAGER" | "TECHNICIAN" | "CUSTOMER";
    shopId?: string | null;
    fullName?: string;
  }
) => {
  const passwordHash = await hashNewPassword(data.password);
  try {
    return await prisma.user.create({
      data: {
        email: data.email.trim().toLowerCase(),
        fullName: data.fullName ?? data.email,
        password: passwordHash,
        role: data.role,
        status: "APPROVED",
        tenantId,
        shopId: data.shopId,
      },
      select: { id: true, email: true, role: true, isActive: true, tenantId: true, shopId: true, createdAt: true },
    });
  } catch (error: any) {
    if (error.code === "P2002") {
      throw { status: 409, message: "Email already exists" };
    }
    throw error;
  }
};

export const updateTenantUser = async (
  id: string,
  tenantId: string,
  data: { email?: string; role?: "ADMIN" | "MANAGER" | "TECHNICIAN" | "CUSTOMER"; isActive?: boolean; shopId?: string | null },
  actorId: string | null = null,
) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // A pending registration request is decided in registration review, not here (PR #3).
      if (data.isActive === true) await assertNoPendingRequest(tx, id);
      if (data.isActive === false) await rejectPendingRequestOnDisable(tx, id, actorId);
      return tx.user.update({
        where: { id, tenantId },
        data: {
          ...data,
          ...(data.isActive !== undefined ? { status: data.isActive ? "APPROVED" : "DISABLED" } : {}),
        },
        select: { id: true, email: true, role: true, isActive: true, shopId: true, updatedAt: true },
      });
    });
  } catch (error: any) {
    if (error.code === "P2025") {
      throw { status: 404, message: "User not found" };
    }
    throw error;
  }
};

export const deleteTenantUser = async (id: string, tenantId: string): Promise<void> => {
  try {
    await prisma.user.delete({
      where: { id, tenantId },
    });
  } catch (error: any) {
    if (error.code === "P2025") {
      throw { status: 404, message: "User not found" };
    }
    throw error;
  }
};
