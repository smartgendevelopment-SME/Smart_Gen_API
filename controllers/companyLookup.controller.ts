import type { Request, Response } from "express";
import { logger } from "@/config/logger.config";
import {
  listCompanyBranches,
  searchCompanies,
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
} from "@/services/registration/companyLookup.service";
import { RegistrationError } from "@/utils/registrationErrors";

/** Public lookups change rarely: browsers and proxies may reuse an answer for 60 s (BE-06). */
const CACHE_OK = "public, max-age=60";

function sendError(res: Response, error: unknown, where: string) {
  res.set("Cache-Control", "no-store");
  if (error instanceof RegistrationError) return res.status(error.status).json(error.toJSON());
  logger.error({ err: (error as any)?.message }, `[CompanyLookup] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

/** GET /v1/companies?q= (BE-06) */
export const searchCompaniesHandler = async (req: Request, res: Response) => {
  const raw = req.query.q;
  const q = typeof raw === "string" ? raw.trim() : "";
  if (q.length < SEARCH_MIN_LENGTH || q.length > SEARCH_MAX_LENGTH) {
    return sendError(
      res,
      new RegistrationError("VALIDATION_ERROR", {
        errors: [{ field: "q", message: `Enter ${SEARCH_MIN_LENGTH} to ${SEARCH_MAX_LENGTH} characters` }],
      }),
      "search",
    );
  }
  try {
    const companies = await searchCompanies(q);
    res.set("Cache-Control", CACHE_OK);
    return res.status(200).json(companies);
  } catch (error) {
    return sendError(res, error, "search");
  }
};

/** GET /v1/companies/:id/branches (BE-06) */
export const listBranchesHandler = async (req: Request, res: Response) => {
  try {
    const branches = await listCompanyBranches(String(req.params.id ?? ""));
    res.set("Cache-Control", CACHE_OK);
    return res.status(200).json(branches);
  } catch (error) {
    return sendError(res, error, "branches");
  }
};
