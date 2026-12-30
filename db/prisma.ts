import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { RlsPool } from "@/db/rlsPool";

const rawUrl = process.env.DATABASE_URL ?? "";
const needsSsl =
  rawUrl.includes("supabase.com") ||
  rawUrl.includes("supabase.co") ||
  rawUrl.includes("sslmode=require");

let connectionString = rawUrl;
if (needsSsl && rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    // Strip sslmode so pg uses the explicit ssl object below instead of rejecting Supabase's pooler CA chain
    parsed.searchParams.delete("sslmode");
    connectionString = parsed.toString();
  } catch {
    connectionString = rawUrl;
  }
}

// BE-09: queries inside an authenticated request run as the RLS role (see db/rlsPool.ts).
const pool = new RlsPool({
  connectionString,
  ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});

export const prisma = new PrismaClient({
  adapter: new PrismaPg(pool),
});
