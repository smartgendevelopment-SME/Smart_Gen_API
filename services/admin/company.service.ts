import sharp, { type OutputInfo } from "sharp";
import { Prisma } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { AdminError } from "@/utils/adminErrors";
import { diff, writeAdminAudit } from "@/services/admin/adminAudit.service";
import { syncSetupSteps } from "@/services/admin/setup.service";
import { putObject, signedUrl } from "@/services/storage/storage.service";
import type { AdminActor } from "@/services/admin/adminAccess.service";
import type { BusinessSettingsInput, CompanyInput } from "@/validators/admin/setup.validator";

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_MAX_SIDE = 1024;

// ── Company profile ──────────────────────────────────────────────────────

type CompanyRow = { id: string; name: string; address: string | null; phone: string | null; tin: string | null; vatRegistered: boolean; logoPath: string | null; updatedAt: Date };
const COMPANY_SELECT = { id: true, name: true, address: true, phone: true, tin: true, vatRegistered: true, logoPath: true, updatedAt: true } as const;

function companyJson(c: CompanyRow) {
  return {
    id: c.id,
    name: c.name,
    address: c.address,
    phone: c.phone,
    tin: c.tin,
    vat_registered: c.vatRegistered,
    logo_url: c.logoPath ? signedUrl("company-assets", c.logoPath).url : null,
    updated_at: c.updatedAt.toISOString(),
  };
}

export async function getCompany(actor: AdminActor) {
  const company = await prisma.tenant.findUnique({ where: { id: actor.tenantId }, select: COMPANY_SELECT });
  if (!company) throw new AdminError("NOT_COMPANY_ADMIN");
  return companyJson(company);
}

export async function updateCompany(actor: AdminActor, input: CompanyInput) {
  if (input.vat_registered && !input.tin) throw new AdminError("TIN_REQUIRED", { errors: [{ field: "tin", message: "Required when vat_registered is true" }] });

  const result = await prisma.$transaction(async (tx) => {
    const before = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: COMPANY_SELECT });
    if (!before) throw new AdminError("NOT_COMPANY_ADMIN");

    const data = { name: input.name, address: input.address, phone: input.phone, tin: input.tin, vatRegistered: input.vat_registered };
    // Optimistic lock: only update the version the client saw.
    const updated = await tx.tenant.updateMany({ where: { id: actor.tenantId, updatedAt: new Date(input.updated_at) }, data });
    if (updated.count !== 1) throw new AdminError("STALE_UPDATE", { current_updated_at: before.updatedAt.toISOString() });

    const changes = diff(before, data);
    if (Object.keys(changes).length) {
      await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "COMPANY_UPDATED", entityType: "company", entityId: actor.tenantId, changes });
    }
    return tx.tenant.findUniqueOrThrow({ where: { id: actor.tenantId }, select: COMPANY_SELECT });
  });

  await syncSetupSteps(actor.tenantId, actor.id);
  return companyJson(result);
}

// ── Logo ────────────────────────────────────────────────────────────────

/** Type from the file's first bytes; the declared Content-Type is never trusted. */
export function sniffImageType(buf: Buffer): "png" | "jpeg" | "webp" | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

export async function uploadLogo(actor: AdminActor, file: Buffer | undefined) {
  if (!file || file.length === 0) throw new AdminError("FILE_REQUIRED");
  if (file.length > LOGO_MAX_BYTES) throw new AdminError("FILE_TOO_LARGE", { max_bytes: LOGO_MAX_BYTES });
  const type = sniffImageType(file);
  if (!type) throw new AdminError("UNSUPPORTED_TYPE");

  // Re-encode to PNG: this drops EXIF/XMP/ICC metadata (sharp keeps none unless asked), applies the
  // EXIF orientation first, and proves the file really is a decodable image.
  let png: Buffer;
  let info: OutputInfo;
  try {
    ({ data: png, info } = await sharp(file, { limitInputPixels: 40_000_000, failOn: "error" })
      .rotate()
      .resize({ width: LOGO_MAX_SIDE, height: LOGO_MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true }));
  } catch {
    throw new AdminError("UNSUPPORTED_TYPE");
  }

  const objectPath = `company/${actor.tenantId}/logo.png`;
  await putObject("company-assets", objectPath, png);

  await prisma.$transaction(async (tx) => {
    await tx.tenant.update({ where: { id: actor.tenantId }, data: { logoPath: objectPath } });
    await writeAdminAudit(tx, {
      companyId: actor.tenantId,
      actorId: actor.id,
      action: "COMPANY_LOGO_UPDATED",
      entityType: "company",
      entityId: actor.tenantId,
      changes: { source_type: type, source_bytes: file.length, stored_bytes: png.length, width: info.width, height: info.height },
    });
  });

  const { url, expires_at } = signedUrl("company-assets", objectPath);
  return { logo_url: url, expires_at, width: info.width, height: info.height };
}

// ── Business settings ───────────────────────────────────────────────────

type SettingsRow = Prisma.BusinessSettingsGetPayload<{}>;

function settingsJson(s: SettingsRow | null) {
  if (!s) {
    return {
      saved: false,
      vat_rate: 0,
      invoice_numbering: "per_branch",
      invoice_prefix: "INV",
      next_invoice_no: 1,
      currency: "LKR",
      default_language: "en",
      timezone: "Asia/Colombo",
      updated_at: null,
    };
  }
  return {
    saved: true,
    vat_rate: Number(s.vatRate),
    invoice_numbering: s.invoiceNumbering,
    invoice_prefix: s.invoicePrefix,
    next_invoice_no: Number(s.nextInvoiceNo),
    currency: s.currency,
    default_language: s.defaultLanguage,
    timezone: s.timezone,
    updated_at: s.updatedAt.toISOString(),
  };
}

export async function getBusinessSettings(actor: AdminActor) {
  return settingsJson(await prisma.businessSettings.findUnique({ where: { companyId: actor.tenantId } }));
}

export async function saveBusinessSettings(actor: AdminActor, input: BusinessSettingsInput) {
  const data = {
    vatRate: new Prisma.Decimal(input.vat_rate.toFixed(2)),
    invoiceNumbering: input.invoice_numbering,
    invoicePrefix: input.invoice_prefix,
    nextInvoiceNo: BigInt(input.next_invoice_no),
    currency: input.currency,
    defaultLanguage: input.default_language,
    timezone: input.timezone,
  };
  const plain = (d: typeof data | SettingsRow) => ({
    vat_rate: Number(d.vatRate),
    invoice_numbering: d.invoiceNumbering,
    invoice_prefix: d.invoicePrefix,
    next_invoice_no: Number(d.nextInvoiceNo),
    currency: d.currency,
    default_language: d.defaultLanguage,
    timezone: d.timezone,
  });

  let saved: SettingsRow;
  try {
    saved = await prisma.$transaction(async (tx) => {
      const before = await tx.businessSettings.findUnique({ where: { companyId: actor.tenantId } });
      if (before) {
        if (!input.updated_at) {
          throw new AdminError("VALIDATION_ERROR", { errors: [{ field: "updated_at", message: "Required when settings already exist" }] });
        }
        const updated = await tx.businessSettings.updateMany({ where: { companyId: actor.tenantId, updatedAt: new Date(input.updated_at) }, data });
        if (updated.count !== 1) throw new AdminError("STALE_UPDATE", { current_updated_at: before.updatedAt.toISOString() });
      } else {
        await tx.businessSettings.create({ data: { companyId: actor.tenantId, ...data } });
      }
      const changes = before ? diff(plain(before), plain(data)) : plain(data);
      await writeAdminAudit(tx, { companyId: actor.tenantId, actorId: actor.id, action: "SETTINGS_UPDATED", entityType: "business_settings", entityId: actor.tenantId, changes });
      return tx.businessSettings.findUniqueOrThrow({ where: { companyId: actor.tenantId } });
    });
  } catch (e) {
    // Two first saves at the same time: the second one lost the race.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AdminError("STALE_UPDATE");
    throw e;
  }

  await syncSetupSteps(actor.tenantId, actor.id);
  return settingsJson(saved);
}
