/**
 * Runs after the other auth suites (file order) and checks the contract as a whole (BE-12):
 *  - every documented response, and every error code each one lists, was returned at least once
 *    by a real request in this run (so the spec has no dead or untested entries);
 *  - every error code in the backend catalogues is documented (no undocumented code reaches the UI);
 *  - every Auth/Register/company lookup route the app mounts is documented, or explicitly out of scope.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { documentedResponses, HITS_FILE, matchTemplate, METHODS, spec, type Hit } from "./contract";

const key = (h: Hit) => `${h.op} ${h.status}${h.code ? ` ${h.code}` : ""}`;

/** Routes in these routers that are not part of BE-02 to BE-08. */
const OUT_OF_SCOPE = new Set([
  "PATCH /v1/auth/me", // profile edit (not an auth screen)
  "POST /v1/auth/init-admin", // one-off bootstrap of the first admin
]);

describe("OpenAPI contract coverage", () => {
  test("every documented response and error code was exercised by the auth suites", () => {
    assert.ok(fs.existsSync(HITS_FILE), `no contract hits recorded in ${HITS_FILE}: run the whole tests/auth suite`);
    const hits = new Set(
      fs
        .readFileSync(HITS_FILE, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => key(JSON.parse(l))),
    );
    const missing = documentedResponses().map(key).filter((k) => !hits.has(k));
    assert.deepEqual(missing, [], `documented but never returned in tests:\n${missing.join("\n")}`);
  });

  test("every error code in the backend catalogues is in the spec", async () => {
    const { AUTH_ERRORS } = await import("@/utils/authErrors");
    const { REGISTRATION_ERRORS } = await import("@/utils/registrationErrors");
    const { ResetError } = await import("@/services/auth/passwordReset.service");
    const resetCodes = ["VALIDATION_ERROR", "LINK_EXPIRED", "PASSWORD_POLICY", "PASSWORD_REUSED"];
    resetCodes.forEach((c) => assert.ok(new ResetError(c as any).status, c)); // throws if a code was renamed
    const documented = new Set<string>(spec.components.schemas.ErrorCode.enum);
    const used = [
      ...Object.keys(AUTH_ERRORS),
      ...Object.keys(REGISTRATION_ERRORS),
      ...resetCodes,
      // Codes set outside the catalogues (controllers, middleware, auth.service).
      "UNAUTHORIZED",
      "SESSION_REVOKED",
      "SESSION_EXPIRED",
      "TOO_MANY_REQUESTS",
      "INTERNAL_ERROR",
    ];
    const undocumented = [...new Set(used)].filter((c) => !documented.has(c));
    assert.deepEqual(undocumented, []);
  });

  test("every Auth, Register and company lookup route the app mounts is documented", async () => {
    const routers: Array<[string, any]> = [
      ["/v1/auth", (await import("@/routes/auth.routes")).default],
      ["/v1/register", (await import("@/routes/register.routes")).default],
      ["/v1/admin/registrations", (await import("@/routes/adminRegistrations.routes")).default],
      ["/v1/companies", (await import("@/routes/companies.routes")).default],
    ];
    const undocumented: string[] = [];
    for (const [prefix, router] of routers) {
      for (const layer of router.stack) {
        if (!layer.route) continue;
        const path = `${prefix}${layer.route.path === "/" ? "" : layer.route.path}`;
        for (const m of Object.keys(layer.route.methods)) {
          const op = `${m.toUpperCase()} ${path}`;
          if (OUT_OF_SCOPE.has(op)) continue;
          const template = matchTemplate(`/api${path.replace(/:(\w+)/g, "x")}`);
          if (!template || !spec.paths[template][m]) undocumented.push(op);
        }
      }
    }
    assert.deepEqual(undocumented, []);
  });

  test("every operation has an operationId, a tag and at least one success response", () => {
    for (const [p, item] of Object.entries<any>(spec.paths)) {
      for (const m of METHODS) {
        const op = item[m];
        if (!op) continue;
        assert.ok(op.operationId, `${m} ${p}: operationId`);
        assert.ok(op.tags?.length, `${m} ${p}: tags`);
        assert.ok(Object.keys(op.responses).some((s) => s.startsWith("2")), `${m} ${p}: 2xx`);
      }
    }
  });
});
