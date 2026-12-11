/**
 * BE-13 private file storage. The project has no Supabase Storage, so files live in a private local
 * folder (STORAGE_DIR, default ./storage) and are only reachable through short-lived signed URLs
 * served by GET /api/v1/files/:bucket/*path. Swap this module for Supabase/S3 later: callers only
 * use putObject / getObject / deleteObject / signedUrl.
 */
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";

export const BUCKETS = ["company-assets"] as const;
export type Bucket = (typeof BUCKETS)[number];

const ROOT = path.resolve(process.env.STORAGE_DIR ?? path.join(process.cwd(), "storage"));
const SAFE_PATH = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)*$/;

function signingKey(): string {
  const secret = process.env.STORAGE_SIGNING_SECRET || process.env.ACCESS_TOKEN_SECRET;
  if (!secret) throw new Error("STORAGE_SIGNING_SECRET (or ACCESS_TOKEN_SECRET) must be set");
  return crypto.createHmac("sha256", secret).update("storage-signed-url").digest("hex");
}

/** Absolute file path; refuses anything that could leave the bucket folder. */
function filePath(bucket: Bucket, objectPath: string): string {
  if (!BUCKETS.includes(bucket) || !SAFE_PATH.test(objectPath) || objectPath.includes("..")) {
    throw new Error("Invalid storage path");
  }
  const full = path.join(ROOT, bucket, objectPath);
  if (!full.startsWith(path.join(ROOT, bucket) + path.sep)) throw new Error("Invalid storage path");
  return full;
}

export async function putObject(bucket: Bucket, objectPath: string, data: Buffer): Promise<void> {
  const target = filePath(bucket, objectPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // Write then rename: a reader never sees a half-written file.
  const tmp = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.rename(tmp, target);
}

export async function getObject(bucket: Bucket, objectPath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(filePath(bucket, objectPath));
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

export async function deleteObject(bucket: Bucket, objectPath: string): Promise<void> {
  await fs.rm(filePath(bucket, objectPath), { force: true });
}

function signature(bucket: string, objectPath: string, expires: number): string {
  return crypto.createHmac("sha256", signingKey()).update(`${bucket}\n${objectPath}\n${expires}`).digest("base64url");
}

/** A URL that works for ttlSeconds (default 1 h), then returns 403. */
export function signedUrl(bucket: Bucket, objectPath: string, ttlSeconds = 3600): { url: string; expires_at: string } {
  filePath(bucket, objectPath); // validates
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  // The API's public URL (API_URL); APP_URL is the frontend (BE-11 email links). Falls back for single-host setups.
  const base = (process.env.API_URL || process.env.APP_URL || "").replace(/\/+$/, "");
  const url = `${base}/api/v1/files/${bucket}/${objectPath}?expires=${expires}&sig=${signature(bucket, objectPath, expires)}`;
  return { url, expires_at: new Date(expires * 1000).toISOString() };
}

export function verifySignedUrl(bucket: string, objectPath: string, expires: string, sig: string): boolean {
  const exp = Number(expires);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  if (!BUCKETS.includes(bucket as Bucket)) return false;
  const expected = Buffer.from(signature(bucket, objectPath, exp));
  const given = Buffer.from(String(sig));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
