import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { RlsPool } from "@/db/rlsPool";

// BE-09: queries inside an authenticated request run as the RLS role (see db/rlsPool.ts).
const pool = new RlsPool({ connectionString: process.env.DATABASE_URL });

export const prisma = new PrismaClient({
  adapter: new PrismaPg(pool),
});
