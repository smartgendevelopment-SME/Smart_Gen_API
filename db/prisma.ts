import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { RlsPool } from "@/db/rlsPool";

// BE-09: queries inside an authenticated request run as the RLS role (see db/rlsPool.ts).
// BE-14: pool size is configurable (pg's default is 10). Each request makes several short queries,
// so under concurrent load requests queue for a connection; see the load-test results in the BE-14 doc.
const pool = new RlsPool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DB_POOL_MAX ?? 10) });

export const prisma = new PrismaClient({
  adapter: new PrismaPg(pool),
});
