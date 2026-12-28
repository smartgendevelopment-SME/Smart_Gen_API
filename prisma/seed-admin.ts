import "dotenv/config";
import bcrypt from "bcrypt";
import { prisma } from "../db/prisma";

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase() || "admin@smartgen.lk";
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD || "SmartGen@123";
const ADMIN_NAME = process.env.SEED_ADMIN_NAME || "Nimal Perera";
const TENANT_ID = "smartgen-tenant-main";
const SHOP_ID = "smartgen-shop-main";
const SHOP_CODE = "SG-MAIN";

async function main() {
  console.log("Seeding SmartGen admin account into Supabase Postgres...");

  const tenant = await prisma.tenant.upsert({
    where: { id: TENANT_ID },
    update: { name: "SmartGen Lanka" },
    create: {
      id: TENANT_ID,
      name: "SmartGen Lanka",
    },
  });

  const shop = await prisma.shop.upsert({
    where: { shopCode: SHOP_CODE },
    update: {
      name: "SmartGen HQ",
      isActive: true,
      subscriptionStatus: "ACTIVE",
    },
    create: {
      id: SHOP_ID,
      tenantId: tenant.id,
      shopCode: SHOP_CODE,
      name: "SmartGen HQ",
      address: "24 Galle Road",
      city: "Colombo 03",
      country: "Sri Lanka",
      phone: "+94 11 234 5678",
      email: ADMIN_EMAIL,
      subscriptionPlan: "ENTERPRISE",
      subscriptionStatus: "ACTIVE",
      isActive: true,
    },
  });

  const hashedPassword = await bcrypt.hash(ADMIN_PASSWORD, 12);

  const user = await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {
      fullName: ADMIN_NAME,
      name: ADMIN_NAME,
      password: hashedPassword,
      role: "ADMIN",
      status: "APPROVED",
      isSuperAdmin: true,
      isActive: true,
      isEmailVerified: true,
      tenantId: tenant.id,
      shopId: shop.id,
      sessionsValidAfter: null,
    },
    create: {
      tenantId: tenant.id,
      shopId: shop.id,
      fullName: ADMIN_NAME,
      name: ADMIN_NAME,
      email: ADMIN_EMAIL,
      password: hashedPassword,
      role: "ADMIN",
      status: "APPROVED",
      isSuperAdmin: true,
      isActive: true,
      isEmailVerified: true,
    },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      status: true,
      isSuperAdmin: true,
      shopId: true,
    },
  });

  console.log("✅ Admin account seeded successfully:", user);
  console.log(`   Email:    ${ADMIN_EMAIL}`);
  console.log(`   Password: ${ADMIN_PASSWORD}`);
}

main()
  .catch((err) => {
    console.error("❌ Failed to seed admin account:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
