import fs from "fs";
import path from "path";
import { Router } from "express";
import swaggerUi from "swagger-ui-express";
import { parse } from "yaml";

/**
 * BE-12: API reference for the frontend. Mounted at /docs when ENABLE_DOCS is true (staging);
 * set ENABLE_DOCS=false in production.
 *   /docs           Swagger UI
 *   /docs/auth.yaml the OpenAPI file (also /docs/auth.json)
 */
const SPEC_FILE = path.resolve(__dirname, "../docs/api/auth.yaml");
const specText = fs.readFileSync(SPEC_FILE, "utf8");
const spec = parse(specText);

const router = Router();

router.get("/auth.yaml", (_req, res) => {
  res.type("application/yaml").send(specText);
});
router.get("/auth.json", (_req, res) => {
  res.json(spec);
});
router.use(
  "/",
  swaggerUi.serve,
  swaggerUi.setup(spec, {
    customSiteTitle: "Smart Gen API - Auth and Registration",
    swaggerOptions: { withCredentials: true, persistAuthorization: true },
  }),
);

export default router;
