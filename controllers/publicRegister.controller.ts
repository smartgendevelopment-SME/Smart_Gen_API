import type { Request, Response } from "express";
import crypto from "crypto";
import bcrypt from "bcrypt";
import { z } from "zod";
import { prisma } from "@/db/prisma";
import { runAsSystem } from "@/db/rlsContext";
import { signRegistrationToken } from "@/utils/jwt.util";
import { logger } from "@/config/logger.config";
import { sendVerificationOtpSms } from "@/services/sms/textlk.service";

const BCRYPT_ROUNDS = 12;
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_SECONDS = 45;

const registerSchema = z.object({
  full_name: z.string().trim().min(2, "Full name is required").max(100),
  email: z.string().trim().toLowerCase().email("Valid email is required"),
  phone: z.string().trim().min(6, "Valid phone number is required").max(30),
  password: z.string().min(8, "Password must be at least 8 characters"),
  role: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .transform((v) => (v === "STAFF" ? "TECHNICIAN" : v))
    .pipe(z.enum(["ADMIN", "MANAGER", "TECHNICIAN", "FRONT_DESK"])),
  invite_code: z.string().trim().optional(),
});

const verifyEmailSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  code: z.string().trim().length(6, "Code must be 6 digits"),
  user_id: z.string().trim().optional(),
});

const resendSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  user_id: z.string().trim().optional(),
});

function generateOtp(): string {
  return String(crypto.randomInt(100000, 999999));
}

async function resolveDefaultTenantAndShop() {
  const shop = await runAsSystem(() =>
    prisma.shop.findFirst({
      where: { isActive: true },
      orderBy: { createdAt: "asc" },
      select: { id: true, tenantId: true, shopCode: true, name: true },
    }),
  );
  if (!shop) {
    throw new Error("No active shop/company found. Run prisma/seed-admin.ts first.");
  }
  return shop;
}

/** POST /api/v1/auth/register */
export async function publicRegister(req: Request, res: Response) {
  const parsed = registerSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(422).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: parsed.error.issues[0]?.message || "Invalid registration details",
      errors: parsed.error.issues.map((i) => ({
        field: i.path.join("."),
        message: i.message,
      })),
    });
  }

  const { full_name, email, phone, password, role, invite_code } = parsed.data;

  if (role === "ADMIN" && !invite_code) {
    return res.status(403).json({
      success: false,
      code: "INVITE_REQUIRED",
      message: "Admin accounts need an invitation",
    });
  }

  try {
    const existing = await runAsSystem(() =>
      prisma.user.findUnique({ where: { email }, select: { id: true, status: true } }),
    );
    if (existing) {
      return res.status(409).json({
        success: false,
        code: "EMAIL_EXISTS",
        message: "Email already registered",
      });
    }

    const defaultShop = await resolveDefaultTenantAndShop();
    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    const user = await runAsSystem(async () => {
      const created = await prisma.user.create({
        data: {
          tenantId: defaultShop.tenantId,
          shopId: defaultShop.id,
          fullName: full_name,
          name: full_name,
          email,
          phone,
          password: hashedPassword,
          role,
          status: "REGISTERED",
          isEmailVerified: false,
          isActive: true,
        },
        select: { id: true, email: true, role: true, tenantId: true, shopId: true },
      });

      await prisma.emailVerificationToken.create({
        data: {
          userId: created.id,
          token: `${created.id}:${otp}`,
          expiresAt,
        },
      });

      return created;
    });

    const registrationToken = signRegistrationToken(user.id);
    const isProd = process.env.NODE_ENV === "production";

    logger.info(`[PublicRegister] Verification code for ${email}: ${otp}`);
    const smsResult = await sendVerificationOtpSms(phone, {
      name: full_name,
      otp,
      expiresInMinutes: Math.round(OTP_TTL_MS / 60000),
    });

    return res.status(201).json({
      success: true,
      user_id: user.id,
      email: user.email,
      registration_token: registrationToken,
      company_id: defaultShop.tenantId,
      shop_code: defaultShop.shopCode,
      cooldown_seconds: RESEND_COOLDOWN_SECONDS,
      sms_sent: smsResult.sent,
      ...(isProd ? {} : { dev_verification_code: otp }),
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      return res.status(409).json({
        success: false,
        code: "EMAIL_EXISTS",
        message: "Email or mobile number is already registered",
      });
    }
    logger.error({ err: err?.message }, "[PublicRegister] failed");
    return res.status(500).json({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Could not create your account. Please try again.",
    });
  }
}

/** POST /api/v1/auth/verify-email */
export async function publicVerifyEmail(req: Request, res: Response) {
  const parsed = verifyEmailSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(422).json({
      success: false,
      code: "CODE_INVALID",
      message: "Please enter a valid 6-digit code.",
    });
  }

  const { email, code } = parsed.data;

  try {
    const user = await runAsSystem(() =>
      prisma.user.findUnique({
        where: { email },
        select: { id: true, tenantId: true, shopId: true, isEmailVerified: true },
      }),
    );
    if (!user) {
      return res.status(422).json({
        success: false,
        code: "CODE_INVALID",
        message: "Invalid verification code.",
      });
    }

    const tokenRecord = await runAsSystem(() =>
      prisma.emailVerificationToken.findFirst({
        where: {
          userId: user.id,
          token: `${user.id}:${code}`,
          used: false,
        },
        orderBy: { createdAt: "desc" },
      }),
    );

    if (!tokenRecord) {
      return res.status(422).json({
        success: false,
        code: "CODE_INVALID",
        message: "Invalid verification code. Please check your code and try again.",
      });
    }

    if (tokenRecord.expiresAt.getTime() < Date.now()) {
      return res.status(410).json({
        success: false,
        code: "CODE_EXPIRED",
        message: "This code has expired. Please request a new one.",
      });
    }

    await runAsSystem(async () => {
      await prisma.emailVerificationToken.update({
        where: { id: tokenRecord.id },
        data: { used: true },
      });
      await prisma.user.update({
        where: { id: user.id },
        data: { isEmailVerified: true },
      });
    });

    const registrationToken = signRegistrationToken(user.id);

    return res.status(200).json({
      success: true,
      registration_token: registrationToken,
      company_id: user.tenantId,
      message: "Email verified successfully.",
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[PublicVerifyEmail] failed");
    return res.status(500).json({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Unable to verify email right now.",
    });
  }
}

/** POST /api/v1/auth/resend-verification */
export async function publicResendVerification(req: Request, res: Response) {
  const parsed = resendSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(422).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: "Valid email is required.",
    });
  }

  const { email } = parsed.data;

  try {
    const user = await runAsSystem(() =>
      prisma.user.findUnique({ where: { email }, select: { id: true, fullName: true, phone: true } }),
    );
    if (!user) {
      return res.status(200).json({
        success: true,
        cooldown_seconds: RESEND_COOLDOWN_SECONDS,
        message: "Verification code sent.",
      });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    await runAsSystem(() =>
      prisma.emailVerificationToken.create({
        data: {
          userId: user.id,
          token: `${user.id}:${otp}`,
          expiresAt,
        },
      }),
    );

    const isProd = process.env.NODE_ENV === "production";
    logger.info(`[PublicResend] New verification code for ${email}: ${otp}`);
    const smsResult = await sendVerificationOtpSms(user.phone, {
      name: user.fullName,
      otp,
      expiresInMinutes: Math.round(OTP_TTL_MS / 60000),
    });

    return res.status(200).json({
      success: true,
      cooldown_seconds: RESEND_COOLDOWN_SECONDS,
      sms_sent: smsResult.sent,
      message: smsResult.sent
        ? "A new verification code has been sent to your mobile number."
        : "A new verification code has been sent.",
      ...(isProd ? {} : { dev_verification_code: otp }),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[PublicResend] failed");
    return res.status(500).json({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Unable to resend verification code right now.",
    });
  }
}

/** GET /api/v1/register/company?code=SG-MAIN */
export async function lookupCompanyByCode(req: Request, res: Response) {
  const code = String(req.query.code ?? "").trim().toUpperCase();
  if (!code) {
    return res.status(422).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: "Company code is required.",
    });
  }

  try {
    const shop = await runAsSystem(() =>
      prisma.shop.findFirst({
        where: { shopCode: code, isActive: true },
        select: {
          id: true,
          shopCode: true,
          name: true,
          tenantId: true,
          tenant: {
            select: {
              id: true,
              name: true,
              shops: {
                where: { isActive: true },
                select: {
                  id: true,
                  shopCode: true,
                  name: true,
                  address: true,
                  city: true,
                },
                orderBy: { name: "asc" },
              },
            },
          },
        },
      }),
    );

    if (!shop) {
      return res.status(404).json({
        success: false,
        code: "COMPANY_NOT_FOUND",
        message: "No active company found for that code.",
      });
    }

    return res.status(200).json({
      success: true,
      company: {
        id: shop.tenant.id,
        name: shop.tenant.name,
        code: shop.shopCode,
        initials: shop.tenant.name
          .split(/\s+/)
          .slice(0, 2)
          .map((p) => p[0]?.toUpperCase() || "")
          .join(""),
      },
      branches: shop.tenant.shops.map((b) => ({
        id: b.id,
        code: b.shopCode,
        name: b.name,
        address: [b.address, b.city].filter(Boolean).join(", ") || "Active branch",
      })),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[LookupCompany] failed");
    return res.status(500).json({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Unable to look up company right now.",
    });
  }
}

/** GET /api/v1/register/approvers?company_id=...&branch_id=...&q=... */
export async function listApprovers(req: Request, res: Response) {
  const companyId = String(req.query.company_id ?? "").trim();
  const branchId = String(req.query.branch_id ?? "").trim();
  const q = String(req.query.q ?? "").trim().toLowerCase();

  try {
    const approvers = await runAsSystem(() =>
      prisma.user.findMany({
        where: {
          ...(companyId ? { tenantId: companyId } : {}),
          status: "APPROVED",
          isActive: true,
          OR: branchId
            ? [{ role: "ADMIN" }, { role: "MANAGER", shopId: branchId }]
            : [{ role: "ADMIN" }, { role: "MANAGER" }],
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          role: true,
          shop: { select: { name: true } },
        },
        orderBy: { fullName: "asc" },
        take: 25,
      }),
    );

    const filtered = q
      ? approvers.filter(
          (a) =>
            a.fullName.toLowerCase().includes(q) ||
            (a.email ?? "").toLowerCase().includes(q),
        )
      : approvers;

    return res.status(200).json({
      success: true,
      approvers: filtered.map((a) => ({
        id: a.id,
        fullName: a.fullName,
        email: a.email ?? "",
        role: a.role,
        branchName: a.shop?.name ?? "All branches",
      })),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "[ListApprovers] failed");
    return res.status(500).json({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Unable to load approvers right now.",
    });
  }
}
