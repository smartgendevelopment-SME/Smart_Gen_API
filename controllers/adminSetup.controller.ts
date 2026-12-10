import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { z } from "zod";
import { logger } from "@/config/logger.config";
import { prisma } from "@/db/prisma";
import type { AuthRequest } from "@/types/auth.types";
import { AdminError } from "@/utils/adminErrors";
import { zodFieldErrors } from "@/validators/auth/registration.validator";
import {
  acceptInvitationSchema,
  businessSettingsSchema,
  companySchema,
  createBranchSchema,
  createDepartmentSchema,
  createInvitationSchema,
  listInvitationsQuery,
  listStatusQuery,
  updateBranchSchema,
  updateDepartmentSchema,
} from "@/validators/admin/setup.validator";
import { loadAdmin, loadCompanyAdmin, type AdminActor } from "@/services/admin/adminAccess.service";
import { dismissSetup, getSetupStatus, skipStep } from "@/services/admin/setup.service";
import { getBusinessSettings, getCompany, LOGO_MAX_BYTES, saveBusinessSettings, updateCompany, uploadLogo } from "@/services/admin/company.service";
import { createBranch, listBranches, updateBranch } from "@/services/admin/branch.service";
import { createDepartment, deleteDepartment, listDepartments, updateDepartment } from "@/services/admin/department.service";
import {
  acceptInvitation,
  createInvitation,
  listInvitations,
  previewInvitation,
  resendInvitation,
  revokeInvitation,
} from "@/services/admin/invitation.service";
import { getUserBranches } from "@/services/auth/branches.service";
import { getObject, verifySignedUrl, type Bucket } from "@/services/storage/storage.service";

type AdminRequest = AuthRequest & { admin?: AdminActor };

function sendError(res: Response, error: unknown, where: string) {
  if (error instanceof AdminError) return res.status(error.status).json(error.toJSON());
  logger.error({ err: (error as any)?.message }, `[AdminSetup] ${where} unexpected failure`);
  return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Unexpected failure" });
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) throw new AdminError("VALIDATION_ERROR", { errors: zodFieldErrors(parsed.error) });
  return parsed.data;
}

/** Wraps a handler: JSON result with the given status, AdminError -> its status/code. */
const handle =
  (where: string, fn: (req: AdminRequest, res: Response) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response) => {
    try {
      const result = await fn(req as AdminRequest, res);
      if (!res.headersSent) return result === undefined ? res.status(204).end() : res.status(status).json(result);
    } catch (error) {
      return sendError(res, error, where);
    }
  };

// ── Guards (run after authenticate) ─────────────────────────────────────

/** Company owner (super admin): setup, company profile, settings, departments, new branches. */
export async function requireCompanyAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    (req as AdminRequest).admin = await loadCompanyAdmin((req as AuthRequest).user!.id);
    return next();
  } catch (error) {
    return sendError(res, error, "requireCompanyAdmin");
  }
}

/** Any admin (owner, or ADMIN of at least one branch): branch details and invitations, scoped per branch. */
export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    (req as AdminRequest).admin = await loadAdmin((req as AuthRequest).user!.id);
    return next();
  } catch (error) {
    return sendError(res, error, "requireAdmin");
  }
}

const actor = (req: AdminRequest) => req.admin!;

// ── Setup ─────────────────────────────────────────────────────────────────
export const getSetup = handle("getSetup", (req) => getSetupStatus(actor(req)));
export const postDismiss = handle("dismiss", (req) => dismissSetup(actor(req)));
export const postSkipStep = handle("skipStep", (req) => skipStep(actor(req), String(req.params.key)));

// ── Company ───────────────────────────────────────────────────────────────
export const getCompanyProfile = handle("getCompany", (req) => getCompany(actor(req)));
export const putCompany = handle("putCompany", (req) => updateCompany(actor(req), parse(companySchema, req.body)));
export const getSettings = handle("getSettings", (req) => getBusinessSettings(actor(req)));
export const putSettings = handle("putSettings", (req) => saveBusinessSettings(actor(req), parse(businessSettingsSchema, req.body)));

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LOGO_MAX_BYTES, files: 1, fields: 5 } }).single("logo");

/** multer first (size limit while streaming), then the service sniffs, re-encodes and stores. */
export function postLogo(req: Request, res: Response) {
  logoUpload(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") return sendError(res, new AdminError("FILE_TOO_LARGE", { max_bytes: LOGO_MAX_BYTES }), "logo");
      return sendError(res, new AdminError("FILE_REQUIRED"), "logo");
    }
    if (err) return sendError(res, new AdminError("UNSUPPORTED_TYPE"), "logo");
    return handle("logo", (r) => uploadLogo(actor(r), (r as any).file?.buffer))(req, res);
  });
}

// ── Branches ──────────────────────────────────────────────────────────────
export const getBranches = handle("getBranches", (req) => listBranches(actor(req), parse(listStatusQuery, req.query).status));
export const postBranch = handle("postBranch", (req) => createBranch(actor(req), parse(createBranchSchema, req.body)), 201);
export const patchBranch = handle("patchBranch", (req) => updateBranch(actor(req), String(req.params.id), parse(updateBranchSchema, req.body)));

// ── Departments ───────────────────────────────────────────────────────────
export const getDepartments = handle("getDepartments", (req) => listDepartments(actor(req), parse(listStatusQuery, req.query).status));
export const postDepartment = handle("postDepartment", (req) => createDepartment(actor(req), parse(createDepartmentSchema, req.body)), 201);
export const patchDepartment = handle("patchDepartment", (req) => updateDepartment(actor(req), String(req.params.id), parse(updateDepartmentSchema, req.body)));
export const removeDepartment = handle("deleteDepartment", async (req) => {
  await deleteDepartment(actor(req), String(req.params.id));
});

// ── Invitations (admin) ───────────────────────────────────────────────────
export const postInvitation = handle("postInvitation", (req) => createInvitation(actor(req), parse(createInvitationSchema, req.body)), 201);
export const getInvitations = handle("getInvitations", (req) => listInvitations(actor(req), parse(listInvitationsQuery, req.query)));
export const deleteInvitation = handle("deleteInvitation", (req) => revokeInvitation(actor(req), String(req.params.id)));
export const postResend = handle("resendInvitation", (req) => resendInvitation(actor(req), String(req.params.id)));

// ── Invitations (public, token) ───────────────────────────────────────────
export const getInvitationByToken = handle("previewInvitation", (req) => previewInvitation(String(req.params.token)));
export const postAccept = handle("acceptInvitation", (req) => acceptInvitation(parse(acceptInvitationSchema, req.body)), 201);

// ── Me ────────────────────────────────────────────────────────────────────
/** GET /me/branches: the branches the signed-in user works in (any role). */
export const getMyBranches = handle("myBranches", async (req) => {
  const me = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { id: true, role: true, tenantId: true, shopId: true, isSuperAdmin: true },
  });
  if (!me) return { items: [] };
  const branches = await getUserBranches(me);
  const details = await prisma.shop.findMany({ where: { id: { in: branches.map((b) => b.id) } }, select: { id: true, code: true, isActive: true } });
  const byId = new Map(details.map((d) => [d.id, d]));
  return {
    items: branches.map((b) => ({ id: b.id, name: b.name, code: byId.get(b.id)?.code ?? null, status: byId.get(b.id)?.isActive === false ? "inactive" : "active" })),
  };
});

// ── Signed file URLs ──────────────────────────────────────────────────────
/** GET /files/:bucket/*path?expires&sig: private files, only through a valid, unexpired signature. */
export async function getSignedFile(req: Request, res: Response) {
  const bucket = String(req.params.bucket);
  const parts = (req.params as any).objectPath;
  const objectPath = Array.isArray(parts) ? parts.join("/") : String(parts ?? "");
  try {
    if (!verifySignedUrl(bucket, objectPath, String(req.query.expires ?? ""), String(req.query.sig ?? ""))) {
      return res.status(403).json({ success: false, code: "LINK_EXPIRED", message: "This link has expired or is invalid" });
    }
    const data = await getObject(bucket as Bucket, objectPath);
    if (!data) return res.status(404).json({ success: false, code: "NOT_FOUND", message: "File not found" });
    res.set({
      "Content-Type": objectPath.endsWith(".png") ? "image/png" : "application/octet-stream",
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      // The FE is on another site in production and shows the logo in an <img>.
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    return res.status(200).send(data);
  } catch (error) {
    return sendError(res, error, "file");
  }
}
