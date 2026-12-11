/**
 * Prints access tokens for the load-test users as JSON (for k6: TOKENS=$(...) k6 run ...).
 * Uses ACCESS_TOKEN_SECRET from .env, so the API under test must use the same secret.
 */
import "dotenv/config";
import { signAccessToken } from "@/utils/jwt.util";

const user = (sub: string, role: string, shopId: string) =>
  signAccessToken({ sub, email: `${sub}@lt.test`, role: role as any, tenantId: "lt_co", shopId });

const tokens = {
  owner: user("lt_owner", "ADMIN", "lt_b1"),
  admins: [1, 2, 3, 4, 5].map((b) => user(`lt_u_${b}_admin1`, "ADMIN", `lt_b${b}`)),
  desks: [1, 2, 3, 4, 5].flatMap((b) => [1, 2].map((n) => user(`lt_u_${b}_desk${n}`, "FRONT_DESK", `lt_b${b}`))),
};
process.stdout.write(JSON.stringify(tokens));
