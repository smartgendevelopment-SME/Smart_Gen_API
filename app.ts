import httpLoggerMiddleware from "@/middlewares/httpLogger.middleware";
import { notFoundMiddleware } from "@/middlewares/notFound.middleware";
import router from "@/routes/index";
import compression from "compression";
import cookieParser from "cookie-parser";
import cors from "cors";
import "dotenv/config";
import express, { Application, Request, Response } from "express";
import helmet from "helmet";

const app: Application = express();

if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

const allowedOrigins = Array.from(
  new Set(
    [
      ...(process.env.CORS_ORIGIN?.split(",") ?? []),
      process.env.FRONTEND_URL ?? "",
      process.env.APP_URL ?? "",
      "https://smartgen-mu.vercel.app",
      "http://localhost:3000",
    ]
      .map((o) => o.trim().replace(/\/+$/, ""))
      .filter(Boolean),
  ),
);

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const clean = origin.trim().replace(/\/+$/, "");
    if (allowedOrigins.includes(clean) || /^https:\/\/smartgen[a-z0-9-]*\.vercel\.app$/i.test(clean)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Idempotency-Key"],
};

app.use(cors(corsOptions));
app.options("/{*splat}", cors(corsOptions));

// set security HTTP headers
app.use(
  express.json({
    limit: "5mb",
    verify: (req: any, _res, buf) => {
      if (req.originalUrl.includes("/webhook")) {
        req.rawBody = buf;
      }
    },
  }),
);

// parse urlencoded request body
app.use(
  express.urlencoded({
    extended: false,
    parameterLimit: 10,
    limit: "5mb",
  }),
);
app.use(cookieParser());
app.use(httpLoggerMiddleware);
app.use(helmet());
app.use(compression({ threshold: 2048 }));


app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" });
});

app.use("/api", router);
app.use("/v1/api", router);
// 404 then error handler (must be last)
app.use(notFoundMiddleware);

export default app;