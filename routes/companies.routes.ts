import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { listBranchesHandler, searchCompaniesHandler } from "@/controllers/companyLookup.controller";

/**
 * BE-06 public company and branch lookup, mounted at /v1/companies (no token).
 * One budget per client IP for both endpoints, so the company list can't be scraped by
 * alternating between them. The IP comes through the trusted proxy (TRUST_PROXY, BE-10).
 */
export const companyLookupRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.COMPANY_LOOKUP_RATE_LIMIT_PER_MIN ?? 30),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `company-lookup:${ipKeyGenerator(req.ip ?? "unknown")}`,
  handler: (req, res) => {
    const resetTime = (req as any).rateLimit?.resetTime as Date | undefined;
    const seconds = Math.max(1, Math.ceil(((resetTime?.getTime() ?? Date.now() + 60_000) - Date.now()) / 1000));
    res.set("Retry-After", String(seconds));
    res.set("Cache-Control", "no-store");
    res.status(429).json({
      success: false,
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests, please try again later.",
      retry_after_seconds: seconds,
    });
  },
});

const router = Router();
router.get("/", companyLookupRateLimiter, searchCompaniesHandler);
router.get("/:id/branches", companyLookupRateLimiter, listBranchesHandler);

export default router;
