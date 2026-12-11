/**
 * Contract checks against docs/api/auth.yaml (BE-12).
 *
 * Every response the auth suites receive goes through `assertContract`:
 *  - the path, method and status must be documented;
 *  - a JSON body must match the documented schema (so an error `code` must be one the operation lists);
 *  - a documented header (Retry-After) must be present, and a documented empty response must be empty.
 * Each match is recorded in a hits file, and zz-contract-coverage.spec.ts checks that every documented
 * response and every documented error code was seen at least once.
 */
import fs from "fs";
import path from "path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { parse } from "yaml";

export const SPEC_FILE = path.resolve(__dirname, "../../docs/api/auth.yaml");
/**
 * Each test file runs in its own process, so hits are shared through this file. The npm test scripts
 * delete it before a run; zz-contract-coverage.spec.ts reads it at the end.
 */
export const HITS_FILE = process.env.CONTRACT_HITS_FILE ?? path.resolve(__dirname, "../../reports/contract-hits.jsonl");
fs.mkdirSync(path.dirname(HITS_FILE), { recursive: true });

export const spec: any = parse(fs.readFileSync(SPEC_FILE, "utf8"));
const SPEC_ID = "auth.yaml";
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ ...spec, $id: SPEC_ID });

export const METHODS = ["get", "post", "put", "patch", "delete"] as const;

const pointer = (...parts: string[]) => parts.map((p) => p.replace(/~/g, "~0").replace(/\//g, "~1")).join("/");

/** Follows a local "#/..." $ref inside the spec. */
export function deref(node: any): any {
  let n = node;
  while (n && typeof n.$ref === "string") {
    n = n.$ref
      .slice(2)
      .split("/")
      .reduce((o: any, k: string) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
  }
  return n;
}

/** The JSON pointer of a response object, following a $ref to components/responses. */
function responsePointer(template: string, method: string, status: string): string {
  const raw = spec.paths[template][method].responses[status];
  if (raw.$ref) return raw.$ref.slice(1);
  return "/" + pointer("paths", template, method, "responses", status);
}

const validators = new Map<string, ReturnType<typeof ajv.compile>>();
function validatorFor(responsePtr: string) {
  let v = validators.get(responsePtr);
  if (!v) {
    v = ajv.compile({ $ref: `${SPEC_ID}#${responsePtr}/content/application~1json/schema` });
    validators.set(responsePtr, v);
  }
  return v;
}

/** "/api/v1/register/request?x=1" -> "/v1/register/request" matched to its template ("/v1/admin/registrations/{id}/approve"). */
export function matchTemplate(url: string): string | undefined {
  const p = new URL(url, "http://x").pathname.replace(/^\/api(?=\/)/, "");
  for (const template of Object.keys(spec.paths)) {
    const re = new RegExp("^" + template.replace(/\{[^}]+\}/g, "[^/]+") + "$");
    if (re.test(p)) return template;
  }
  return undefined;
}

export type Hit = { op: string; status: string; code?: string };

export function assertContract(
  method: string,
  url: string,
  status: number,
  headers: Headers,
  bodyText: string,
): Hit {
  const m = method.toLowerCase();
  const template = matchTemplate(url);
  const where = `${method.toUpperCase()} ${template ?? url} -> ${status}`;
  if (!template || !spec.paths[template][m]) throw new Error(`Undocumented operation: ${where}`);
  const responses = spec.paths[template][m].responses;
  if (!responses[String(status)]) {
    throw new Error(`Undocumented status ${where}: ${bodyText.slice(0, 300)}`);
  }
  const response = deref(responses[String(status)]);

  for (const name of Object.keys(response.headers ?? {})) {
    if (name.toLowerCase() === "set-cookie") continue; // fetch does not expose Set-Cookie reliably
    if (!headers.get(name)) throw new Error(`${where}: documented header ${name} missing`);
  }

  let code: string | undefined;
  const json = response.content?.["application/json"];
  if (json) {
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      throw new Error(`${where}: expected JSON, got ${bodyText.slice(0, 200)}`);
    }
    const validate = validatorFor(responsePointer(template, m, String(status)));
    if (!validate(body)) {
      throw new Error(`${where}: response does not match the spec\n${ajv.errorsText(validate.errors, { separator: "\n" })}\nbody: ${bodyText.slice(0, 500)}`);
    }
    code = (body as any)?.success === false ? (body as any).code : undefined;
  } else if (bodyText.length > 0) {
    throw new Error(`${where}: documented without a body, got ${bodyText.slice(0, 200)}`);
  }

  const hit: Hit = { op: `${m.toUpperCase()} ${template}`, status: String(status), ...(code ? { code } : {}) };
  fs.appendFileSync(HITS_FILE, JSON.stringify(hit) + "\n");
  return hit;
}

/** Every error code a response schema allows, from `code: {const}` / `code: {enum}` (through $ref and allOf). */
export function documentedCodes(schema: any): string[] {
  const s = deref(schema);
  if (!s || typeof s !== "object") return [];
  // The generic Error schema points `code` at the full ErrorCode list ($ref): that says nothing about
  // this response, so only an inline const/enum counts.
  const raw = s.properties?.code;
  const fromOwn: string[] = raw && !raw.$ref ? (raw.const ? [raw.const] : (raw.enum ?? [])) : [];
  const nested = (s.allOf ?? []).flatMap((x: any) => documentedCodes(x));
  return [...new Set([...fromOwn, ...nested])];
}

/** Every (operation, status, code) the spec promises. Error responses list one entry per code. */
export function documentedResponses(): Hit[] {
  const out: Hit[] = [];
  for (const [template, item] of Object.entries<any>(spec.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      for (const [status, raw] of Object.entries<any>(op.responses)) {
        const schema = deref(raw).content?.["application/json"]?.schema;
        const codes = Number(status) >= 400 && schema ? documentedCodes(schema) : [];
        const base = { op: `${m.toUpperCase()} ${template}`, status };
        if (codes.length) codes.forEach((code) => out.push({ ...base, code }));
        else out.push(base);
      }
    }
  }
  return out;
}
