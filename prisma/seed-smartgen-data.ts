import "dotenv/config";
import bcrypt from "bcrypt";
import { prisma } from "../db/prisma";

const TENANT_ID = "smartgen-tenant-main";
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase() || "admin@smartgen.lk";
const DEFAULT_PASSWORD = process.env.SEED_ADMIN_PASSWORD || "SmartGen@123";

function daysAgo(days: number, hoursAgo = 0): Date {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(d.getHours() - hoursAgo);
  return d;
}

async function main() {
  console.log("Seeding SmartGen Lanka real database records into Supabase Postgres...");

  const tenant = await prisma.tenant.upsert({
    where: { id: TENANT_ID },
    update: { name: "SmartGen Lanka" },
    create: { id: TENANT_ID, name: "SmartGen Lanka" },
  });

  // 1. Branches (5 real Sri Lankan branches)
  const branchDefs = [
    { id: "smartgen-shop-main", shopCode: "SG-MAIN", name: "Colombo", address: "24 Galle Road", city: "Colombo 03", phone: "+94 11 234 5678" },
    { id: "smartgen-shop-kandy", shopCode: "SG-KDY", name: "Kandy", address: "112 Peradeniya Road", city: "Kandy", phone: "+94 81 222 4567" },
    { id: "smartgen-shop-galle", shopCode: "SG-GAL", name: "Galle", address: "45 Wakwella Road", city: "Galle", phone: "+94 91 223 7890" },
    { id: "smartgen-shop-negombo", shopCode: "SG-NEG", name: "Negombo", address: "78 Main Street", city: "Negombo", phone: "+94 31 222 3344" },
    { id: "smartgen-shop-jaffna", shopCode: "SG-JFN", name: "Jaffna", address: "19 Hospital Road", city: "Jaffna", phone: "+94 21 222 9988" },
  ];

  const shops = new Map<string, { id: string; name: string }>();
  for (const b of branchDefs) {
    const shop = await prisma.shop.upsert({
      where: { shopCode: b.shopCode },
      update: { name: b.name, address: b.address, city: b.city, phone: b.phone, isActive: true, subscriptionStatus: "ACTIVE" },
      create: {
        id: b.id,
        tenantId: tenant.id,
        shopCode: b.shopCode,
        name: b.name,
        address: b.address,
        city: b.city,
        country: "Sri Lanka",
        phone: b.phone,
        email: `${b.name.toLowerCase()}@smartgen.lk`,
        subscriptionPlan: "ENTERPRISE",
        subscriptionStatus: "ACTIVE",
        isActive: true,
      },
      select: { id: true, name: true },
    });
    shops.set(b.name, shop);
  }

  const colomboId = shops.get("Colombo")!.id;
  const kandyId = shops.get("Kandy")!.id;
  const galleId = shops.get("Galle")!.id;
  const negomboId = shops.get("Negombo")!.id;
  const jaffnaId = shops.get("Jaffna")!.id;

  // 2. Staff & Technicians (keeping existing admin@smartgen.lk intact)
  const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 12);
  const staffDefs = [
    { id: "sg-user-admin", email: ADMIN_EMAIL, fullName: "Nimal Perera", role: "ADMIN" as const, shopId: colomboId, isSuperAdmin: true, phone: "94771000001", staffDisplayId: "EMP-0001" },
    { id: "sg-user-kasun", email: "kasun.p@smartgen.lk", fullName: "Kasun Perera", role: "TECHNICIAN" as const, shopId: colomboId, isSuperAdmin: false, phone: "94771000002", staffDisplayId: "EMP-0101" },
    { id: "sg-user-dilini", email: "dilini.s@smartgen.lk", fullName: "Dilini Silva", role: "TECHNICIAN" as const, shopId: kandyId, isSuperAdmin: false, phone: "94771000003", staffDisplayId: "EMP-0102" },
    { id: "sg-user-ruwan", email: "ruwan.a@smartgen.lk", fullName: "Ruwan Amarasinghe", role: "TECHNICIAN" as const, shopId: galleId, isSuperAdmin: false, phone: "94771000004", staffDisplayId: "EMP-0103" },
    { id: "sg-user-tharindu", email: "tharindu.m@smartgen.lk", fullName: "Tharindu Madushanka", role: "TECHNICIAN" as const, shopId: negomboId, isSuperAdmin: false, phone: "94771000005", staffDisplayId: "EMP-0104" },
    { id: "sg-user-nuwan", email: "nuwan.j@smartgen.lk", fullName: "Nuwan Jayawardena", role: "MANAGER" as const, shopId: kandyId, isSuperAdmin: false, phone: "94771000006", staffDisplayId: "EMP-0105" },
    { id: "sg-user-sanduni", email: "sanduni.f@smartgen.lk", fullName: "Sanduni Fernando", role: "FRONT_DESK" as const, shopId: colomboId, isSuperAdmin: false, phone: "94771000007", staffDisplayId: "EMP-0106" },
    { id: "sg-user-hasini", email: "hasini.k@smartgen.lk", fullName: "Hasini Kumari", role: "FRONT_DESK" as const, shopId: jaffnaId, isSuperAdmin: false, phone: "94771000008", staffDisplayId: "EMP-0107" },
  ];

  const userIds = new Map<string, string>();
  for (const u of staffDefs) {
    const existingByEmail = await prisma.user.findUnique({ where: { email: u.email }, select: { id: true } });
    if (existingByEmail) {
      const updated = await prisma.user.update({
        where: { id: existingByEmail.id },
        data: {
          tenantId: tenant.id,
          shopId: u.shopId,
          fullName: u.fullName,
          name: u.fullName,
          role: u.role,
          status: "APPROVED",
          isActive: true,
          isEmailVerified: true,
          isSuperAdmin: u.isSuperAdmin,
          staffDisplayId: u.staffDisplayId,
        },
        select: { id: true },
      });
      userIds.set(u.id, updated.id);
    } else {
      const created = await prisma.user.create({
        data: {
          id: u.id,
          tenantId: tenant.id,
          shopId: u.shopId,
          fullName: u.fullName,
          name: u.fullName,
          email: u.email,
          phone: u.phone,
          password: passwordHash,
          role: u.role,
          status: "APPROVED",
          isActive: true,
          isEmailVerified: true,
          isSuperAdmin: u.isSuperAdmin,
          staffDisplayId: u.staffDisplayId,
        },
        select: { id: true },
      });
      userIds.set(u.id, created.id);
    }
  }

  const techKasun = userIds.get("sg-user-kasun")!;
  const techDilini = userIds.get("sg-user-dilini")!;
  const techRuwan = userIds.get("sg-user-ruwan")!;
  const techTharindu = userIds.get("sg-user-tharindu")!;
  const adminUserId = userIds.get("sg-user-admin")!;

  // 3. Customers & Devices
  const customerDefs = [
    { id: "sg-cust-1", shopId: colomboId, name: "Ashan Wickramasinghe", phone: "0772341001", email: "ashan.w@gmail.com" },
    { id: "sg-cust-2", shopId: kandyId, name: "Kavindi Ratnayake", phone: "0772341002", email: "kavindi.r@gmail.com" },
    { id: "sg-cust-3", shopId: galleId, name: "Dinesh Gamage", phone: "0772341003", email: "dinesh.g@gmail.com" },
    { id: "sg-cust-4", shopId: negomboId, name: "Malsha Fernando", phone: "0772341004", email: "malsha.f@gmail.com" },
    { id: "sg-cust-5", shopId: jaffnaId, name: "Suresh Kumar", phone: "0772341005", email: "suresh.k@gmail.com" },
    { id: "sg-cust-6", shopId: colomboId, name: "Chathura De Silva", phone: "0772341006", email: "chathura.ds@gmail.com" },
    { id: "sg-cust-7", shopId: kandyId, name: "Ishini Bandara", phone: "0772341007", email: "ishini.b@gmail.com" },
    { id: "sg-cust-8", shopId: galleId, name: "Pradeep Jayasinghe", phone: "0772341008", email: "pradeep.j@gmail.com" },
  ];

  for (const c of customerDefs) {
    await prisma.customer.upsert({
      where: { id: c.id },
      update: { name: c.name, phone: c.phone, email: c.email, shopId: c.shopId },
      create: { ...c, tenantId: tenant.id, tier: "Silver" },
    });
  }

  const deviceDefs = [
    { id: "sg-dev-1", customerId: "sg-cust-1", shopId: colomboId, brand: "Apple", model: "iPhone 14 Pro", type: "Smartphone", imei: "359812000000001" },
    { id: "sg-dev-2", customerId: "sg-cust-2", shopId: kandyId, brand: "Samsung", model: "Galaxy S23", type: "Smartphone", imei: "359812000000002" },
    { id: "sg-dev-3", customerId: "sg-cust-3", shopId: galleId, brand: "Apple", model: "MacBook Air M2", type: "Laptop", imei: "359812000000003" },
    { id: "sg-dev-4", customerId: "sg-cust-4", shopId: negomboId, brand: "Xiaomi", model: "Redmi Note 13", type: "Smartphone", imei: "359812000000004" },
    { id: "sg-dev-5", customerId: "sg-cust-5", shopId: jaffnaId, brand: "Dell", model: "Inspiron 15", type: "Laptop", imei: "359812000000005" },
    { id: "sg-dev-6", customerId: "sg-cust-6", shopId: colomboId, brand: "Apple", model: "iPhone 13", type: "Smartphone", imei: "359812000000006" },
    { id: "sg-dev-7", customerId: "sg-cust-7", shopId: kandyId, brand: "Samsung", model: "Galaxy A54", type: "Smartphone", imei: "359812000000007" },
    { id: "sg-dev-8", customerId: "sg-cust-8", shopId: galleId, brand: "HP", model: "Pavilion 14", type: "Laptop", imei: "359812000000008" },
  ];

  for (const d of deviceDefs) {
    await prisma.device.upsert({
      where: { id: d.id },
      update: { brand: d.brand, model: d.model, shopId: d.shopId },
      create: { ...d, tenantId: tenant.id, status: "IN_SERVICE" },
    });
  }

  // 4. Suppliers & Inventory Parts (includes low-stock & out-of-stock for real alerts)
  const supplier = await prisma.supplier.upsert({
    where: { id: "sg-sup-1" },
    update: { name: "Lanka Mobile Spares (Pvt) Ltd", status: "ACTIVE" },
    create: {
      id: "sg-sup-1",
      tenantId: tenant.id,
      shopId: colomboId,
      name: "Lanka Mobile Spares (Pvt) Ltd",
      contactName: "Rohan Silva",
      phone: "+94 11 555 2233",
      email: "orders@lankamobilespares.lk",
      category: "Parts",
      status: "ACTIVE",
    },
  });

  const partsDefs = [
    { id: "sg-part-1", shopId: colomboId, partName: "iPhone 13 Screen OLED", partNumber: "SCR-IP13-OLED", category: "Phone screens", quantityInStock: 24, minimumStockLevel: 8, unitCost: 22000, sellingPrice: 28500 },
    { id: "sg-part-2", shopId: kandyId, partName: "Samsung A52 Battery", partNumber: "BAT-SA52", category: "Batteries", quantityInStock: 3, minimumStockLevel: 10, unitCost: 3000, sellingPrice: 4500 },
    { id: "sg-part-3", shopId: colomboId, partName: "USB-C Fast Charger 20W", partNumber: "CHG-USBC-20", category: "Chargers", quantityInStock: 58, minimumStockLevel: 15, unitCost: 1900, sellingPrice: 3200 },
    { id: "sg-part-4", shopId: galleId, partName: "Tempered Glass Universal", partNumber: "TG-UNI-01", category: "Cases", quantityInStock: 0, minimumStockLevel: 30, unitCost: 350, sellingPrice: 800 },
    { id: "sg-part-5", shopId: colomboId, partName: "Screwdriver Precision Set", partNumber: "TL-SD-PRC", category: "Tools", quantityInStock: 12, minimumStockLevel: 5, unitCost: 1700, sellingPrice: 2750 },
    { id: "sg-part-6", shopId: kandyId, partName: "Phone Case Silicone", partNumber: "CS-SIL-02", category: "Cases", quantityInStock: 41, minimumStockLevel: 10, unitCost: 650, sellingPrice: 1200 },
    { id: "sg-part-7", shopId: galleId, partName: "Lightning Cable 1m", partNumber: "CBL-LTG-1M", category: "Chargers", quantityInStock: 4, minimumStockLevel: 15, unitCost: 900, sellingPrice: 1650 },
    { id: "sg-part-8", shopId: negomboId, partName: "Oppo A57 Screen", partNumber: "SCR-OP-A57", category: "Phone screens", quantityInStock: 2, minimumStockLevel: 6, unitCost: 8500, sellingPrice: 13500 },
    { id: "sg-part-9", shopId: jaffnaId, partName: "MacBook M2 Keyboard", partNumber: "KBD-MB-M2", category: "Laptop parts", quantityInStock: 0, minimumStockLevel: 3, unitCost: 32000, sellingPrice: 46000 },
    { id: "sg-part-10", shopId: colomboId, partName: "iPhone 14 Pro OLED Display", partNumber: "SCR-IP14P", category: "Phone screens", quantityInStock: 16, minimumStockLevel: 5, unitCost: 48000, sellingPrice: 64000 },
    { id: "sg-part-11", shopId: colomboId, partName: "Galaxy S23 Battery", partNumber: "BAT-S23", category: "Batteries", quantityInStock: 5, minimumStockLevel: 8, unitCost: 5200, sellingPrice: 8200 },
    { id: "sg-part-12", shopId: jaffnaId, partName: "Laptop SSD 512GB NVMe", partNumber: "SSD-512-NVME", category: "Laptop parts", quantityInStock: 14, minimumStockLevel: 5, unitCost: 11500, sellingPrice: 16500 },
  ];

  for (const p of partsDefs) {
    await prisma.partsInventory.upsert({
      where: { id: p.id },
      update: { quantityInStock: p.quantityInStock, minimumStockLevel: p.minimumStockLevel, unitCost: p.unitCost, sellingPrice: p.sellingPrice },
      create: { ...p, tenantId: tenant.id, supplierId: supplier.id, supplierName: supplier.name, compatibleBrands: ["Apple", "Samsung"], compatibleModels: [] },
    });
  }

  // 5. Purchase Orders (in transit for Inventory snapshot)
  const poDefs = [
    { id: "sg-po-1", orderNumber: "PO-2026-101", shopId: colomboId, status: "SENT", totalAmount: 425000 },
    { id: "sg-po-2", orderNumber: "PO-2026-102", shopId: kandyId, status: "SENT", totalAmount: 168000 },
    { id: "sg-po-3", orderNumber: "PO-2026-103", shopId: galleId, status: "DRAFT", totalAmount: 94000 },
  ];
  for (const po of poDefs) {
    await prisma.purchaseOrder.upsert({
      where: { orderNumber: po.orderNumber },
      update: { status: po.status, totalAmount: po.totalAmount },
      create: { ...po, tenantId: tenant.id, supplierId: supplier.id, expectedDelivery: daysAgo(-3) },
    });
  }

  // 6. Repair Jobs (real statuses + overdue + completed today)
  const repairDefs = [
    { ref: "SG-1041", shopId: colomboId, customerId: "sg-cust-1", deviceId: "sg-dev-1", tech: techKasun, status: "IN_PROGRESS" as const, issue: "Cracked OLED display", est: 64000, final: null, created: daysAgo(1), due: daysAgo(-2) },
    { ref: "SG-1042", shopId: kandyId, customerId: "sg-cust-2", deviceId: "sg-dev-2", tech: techDilini, status: "PAID" as const, issue: "Battery replacement", est: 8500, final: 8500, created: daysAgo(2), due: daysAgo(0) },
    { ref: "SG-1043", shopId: galleId, customerId: "sg-cust-3", deviceId: "sg-dev-3", tech: techRuwan, status: "READY_TO_TAKE" as const, issue: "Keyboard liquid spill", est: 48000, final: 46500, created: daysAgo(3), due: daysAgo(1) },
    { ref: "SG-1044", shopId: negomboId, customerId: "sg-cust-4", deviceId: "sg-dev-4", tech: techTharindu, status: "NOT_STARTED" as const, issue: "Charging port fault", est: 6500, final: null, created: daysAgo(0, 3), due: daysAgo(-1) },
    { ref: "SG-1045", shopId: jaffnaId, customerId: "sg-cust-5", deviceId: "sg-dev-5", tech: techDilini, status: "IN_PROGRESS" as const, issue: "NVMe SSD upgrade & OS install", est: 19500, final: null, created: daysAgo(4), due: daysAgo(2) },
    { ref: "SG-1046", shopId: colomboId, customerId: "sg-cust-6", deviceId: "sg-dev-6", tech: techKasun, status: "DELIVERED" as const, issue: "Screen replacement & face ID test", est: 28500, final: 28500, created: daysAgo(1, 5), due: daysAgo(0) },
    { ref: "SG-1047", shopId: kandyId, customerId: "sg-cust-7", deviceId: "sg-dev-7", tech: techDilini, status: "IN_PROGRESS" as const, issue: "No power / board short", est: 16500, final: null, created: daysAgo(5), due: daysAgo(2) },
    { ref: "SG-1048", shopId: galleId, customerId: "sg-cust-8", deviceId: "sg-dev-8", tech: techRuwan, status: "PAID" as const, issue: "Hinge replacement", est: 14500, final: 14500, created: daysAgo(0, 6), due: daysAgo(0) },
    { ref: "SG-1049", shopId: colomboId, customerId: "sg-cust-1", deviceId: "sg-dev-1", tech: techKasun, status: "PAID" as const, issue: "Back glass repair", est: 18500, final: 18500, created: daysAgo(3), due: daysAgo(2) },
    { ref: "SG-1050", shopId: kandyId, customerId: "sg-cust-2", deviceId: "sg-dev-2", tech: techDilini, status: "PAID" as const, issue: "Speaker cleaning & mic swap", est: 7200, final: 7200, created: daysAgo(5), due: daysAgo(3) },
    { ref: "SG-1051", shopId: negomboId, customerId: "sg-cust-4", deviceId: "sg-dev-4", tech: techTharindu, status: "DELIVERED" as const, issue: "Display flex replacement", est: 12000, final: 12000, created: daysAgo(6), due: daysAgo(4) },
    { ref: "SG-1052", shopId: colomboId, customerId: "sg-cust-6", deviceId: "sg-dev-6", tech: techKasun, status: "NOT_STARTED" as const, issue: "Water damage diagnostic", est: 9000, final: null, created: daysAgo(0, 2), due: daysAgo(-3) },
    { ref: "SG-1053", shopId: galleId, customerId: "sg-cust-3", deviceId: "sg-dev-3", tech: techRuwan, status: "IN_PROGRESS" as const, issue: "Trackpad calibration", est: 15000, final: null, created: daysAgo(6), due: daysAgo(3) },
    { ref: "SG-1054", shopId: jaffnaId, customerId: "sg-cust-5", deviceId: "sg-dev-5", tech: techTharindu, status: "PAID" as const, issue: "Cooling fan replacement", est: 11000, final: 11000, created: daysAgo(4), due: daysAgo(2) },
  ];

  const repairIds = new Map<string, string>();
  for (const r of repairDefs) {
    const rec = await prisma.repair.upsert({
      where: { reference: r.ref },
      update: { status: r.status, estimatedCost: r.est, finalCost: r.final, technicianId: r.tech },
      create: {
        tenantId: tenant.id,
        shopId: r.shopId,
        customerId: r.customerId,
        deviceId: r.deviceId,
        reference: r.ref,
        status: r.status,
        issue: r.issue,
        estimatedCost: r.est,
        finalCost: r.final,
        technicianId: r.tech,
        priority: r.due < new Date() && !["PAID", "DELIVERED"].includes(r.status) ? "HIGH" : "MEDIUM",
        estimatedCompletionDate: r.due,
        createdAt: r.created,
        updatedAt: r.created,
      },
      select: { id: true },
    });
    repairIds.set(r.ref, rec.id);
  }

  // 7. Payments / Invoices across 7 days & branches (for real revenue chart + branch comparison)
  const paymentDefs = [
    { ref: "INV-SG-1001", shopId: colomboId, repair: "SG-1049", cust: "sg-cust-1", amount: 185000, method: "CARD" as const, status: "COMPLETED" as const, date: daysAgo(0, 2) },
    { ref: "INV-SG-1002", shopId: kandyId, repair: "SG-1042", cust: "sg-cust-2", amount: 99500, method: "CASH" as const, status: "COMPLETED" as const, date: daysAgo(0, 4) },
    { ref: "INV-SG-1003", shopId: colomboId, repair: "SG-1046", cust: "sg-cust-6", amount: 142000, method: "BANK_TRANSFER" as const, status: "COMPLETED" as const, date: daysAgo(1) },
    { ref: "INV-SG-1004", shopId: galleId, repair: "SG-1048", cust: "sg-cust-8", amount: 118500, method: "CARD" as const, status: "COMPLETED" as const, date: daysAgo(2) },
    { ref: "INV-SG-1005", shopId: negomboId, repair: "SG-1051", cust: "sg-cust-4", amount: 89300, method: "CASH" as const, status: "COMPLETED" as const, date: daysAgo(3) },
    { ref: "INV-SG-1006", shopId: kandyId, repair: "SG-1050", cust: "sg-cust-2", amount: 129400, method: "CARD" as const, status: "COMPLETED" as const, date: daysAgo(4) },
    { ref: "INV-SG-1007", shopId: colomboId, repair: null, cust: "sg-cust-1", amount: 215400, method: "BANK_TRANSFER" as const, status: "COMPLETED" as const, date: daysAgo(5) },
    { ref: "INV-SG-1008", shopId: jaffnaId, repair: "SG-1054", cust: "sg-cust-5", amount: 94100, method: "MOBILE_PAYMENT" as const, status: "COMPLETED" as const, date: daysAgo(6) },
    { ref: "INV-SG-1009", shopId: galleId, repair: "SG-1043", cust: "sg-cust-3", amount: 68500, method: "CASH" as const, status: "PENDING" as const, date: daysAgo(1) },
    { ref: "INV-SG-1010", shopId: colomboId, repair: "SG-1041", cust: "sg-cust-1", amount: 64000, method: "CARD" as const, status: "PENDING" as const, date: daysAgo(0, 1) },
    { ref: "INV-SG-1011", shopId: kandyId, repair: null, cust: "sg-cust-7", amount: 112000, method: "CARD" as const, status: "COMPLETED" as const, date: daysAgo(14) },
    { ref: "INV-SG-1012", shopId: negomboId, repair: null, cust: "sg-cust-4", amount: 76500, method: "CASH" as const, status: "COMPLETED" as const, date: daysAgo(21) },
  ];

  for (const pay of paymentDefs) {
    await prisma.payment.upsert({
      where: { transactionReference: pay.ref },
      update: { amount: pay.amount, status: pay.status, paymentDate: pay.date },
      create: {
        tenantId: tenant.id,
        shopId: pay.shopId,
        repairId: pay.repair ? repairIds.get(pay.repair) ?? null : null,
        customerId: pay.cust,
        paymentMethod: pay.method,
        paymentType: pay.status === "COMPLETED" ? "FULL" : "PARTIAL",
        amount: pay.amount,
        transactionReference: pay.ref,
        status: pay.status,
        paymentDate: pay.date,
        userId: adminUserId,
      },
    });
  }

  // 8. Repair Timeline Events (if empty, add initial entries for Recent Activity)
  const existingEvents = await prisma.repairTimelineEvent.count();
  if (existingEvents === 0) {
    await prisma.repairTimelineEvent.createMany({
      data: [
        { repairId: repairIds.get("SG-1042")!, type: "STATUS_CHANGE", description: "Job SG-1042 completed", userId: techDilini, createdAt: daysAgo(0, 0) },
        { repairId: repairIds.get("SG-1041")!, type: "NOTE_ADDED", description: "OLED display ordered for SG-1041", userId: techKasun, createdAt: daysAgo(0, 1) },
        { repairId: repairIds.get("SG-1043")!, type: "STATUS_CHANGE", description: "Job SG-1043 marked Ready for pickup", userId: techRuwan, createdAt: daysAgo(0, 2) },
        { repairId: repairIds.get("SG-1046")!, type: "STATUS_CHANGE", description: "Job SG-1046 delivered to customer", userId: techKasun, createdAt: daysAgo(0, 4) },
        { repairId: repairIds.get("SG-1048")!, type: "STATUS_CHANGE", description: "Job SG-1048 paid and closed", userId: techRuwan, createdAt: daysAgo(0, 6) },
      ],
    });
  }

  console.log("✅ SmartGen Lanka real data seeded successfully!");
  console.log("   Branches: 5 (Colombo, Kandy, Galle, Negombo, Jaffna)");
  console.log("   Staff: 8 | Customers: 8 | Devices: 8 | Inventory Parts: 12");
  console.log("   Repairs: 14 | Payments/Invoices: 12 | Purchase Orders: 3");
}

main()
  .catch((err) => {
    console.error("❌ Failed to seed SmartGen data:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
