import Fastify from "fastify";
import { catalogRoutes } from "./routes";
import { comicVineRoutes } from "./comicvine";
import { matchingRoutes } from "./matching";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import { z } from "zod";
import { contract, items, jobRun } from "./contracts";
import { Queue } from "bullmq";
import { pool } from "../../packages/db";
import { dashboard } from "../../packages/db/catalog";
import { redisConnection, required } from "../../packages/config";
import { authorized, createSession, equal, revoke } from "./auth";
export async function buildApp() {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || "info",
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "res.headers.set-cookie",
      ],
    },
    bodyLimit: 65536,
  });
  const admin = required("ADMIN_PASSWORD");
  if (admin.length < 16)
    throw Error("Use an admin password of at least 16 characters");
  const origin = new URL(required("APP_URL")).origin;
  const cookieFlags =
    "; Path=/; HttpOnly; SameSite=Strict" +
    (origin.startsWith("https:") ? "; Secure" : "");
  const queue = new Queue("catalog", {
    connection: {
      ...redisConnection(),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    },
  });
  queue.on("error", () => app.log.warn("Queue unavailable"));
  app.addHook("onClose", async () => {
    await queue.close();
    await pool.end();
  });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
  await app.register(swagger, {
    openapi: { info: { title: "Manga Tracker", version: "1.0.0" } },
  });
  app.setErrorHandler((e: Error & { statusCode?: number }, req, reply) => {
    const code = e.name === "ZodError" ? 400 : e.statusCode || 500;
    if (code >= 500)
      req.log.error({
        event: "request_failed",
        name: e.name,
        code: (e as { code?: string }).code,
        requestId: req.id,
      });
    return reply.code(code).send({
      error:
        code >= 500
          ? "service_unavailable"
          : code === 429
            ? "rate_limited"
            : "invalid_request",
    });
  });
  app.addHook("onRequest", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.headers.origin !== origin
    )
      return reply.code(403).send({ error: "invalid_origin" });
    if (
      !["/health/live", "/health/ready", "/api/v1/login"].includes(
        req.url.split("?")[0],
      ) &&
      !(await authorized(req.headers.cookie))
    )
      return reply.code(401).send({ error: "sign_in_required" });
  });
  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_req, reply) => {
    try {
      await pool.query("SELECT 1 FROM sessions LIMIT 1");
      await queue.getJobCounts("active");
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });
  app.post<{ Body: { password: string } }>(
    "/api/v1/login",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["password"],
          additionalProperties: false,
          properties: { password: { type: "string", maxLength: 1024 } },
        },
      },
    },
    async (req, reply) => {
      if (!equal(req.body.password, admin))
        return reply.code(401).send({ error: "invalid_password" });
      reply.header(
        "set-cookie",
        "mt_session=" +
          (await createSession()) +
          cookieFlags +
          "; Max-Age=604800",
      );
      return { ok: true };
    },
  );
  app.post("/api/v1/logout", async (req, reply) => {
    await revoke(req.headers.cookie);
    reply.header("set-cookie", "mt_session=" + cookieFlags + "; Max-Age=0");
    return { ok: true };
  });
  catalogRoutes(app, queue);
  comicVineRoutes(app);
  matchingRoutes(app);
  app.get(
    "/api/v1/dashboard",
    contract(
      z.object({
        series: z.int(),
        releases: z.int(),
        followed: z.int(),
        owned: z.int(),
        upcoming: z.int(),
      }),
    ),
    dashboard,
  );
  const jobFilters = z.object({
    scope: z.enum(["all", "publisher"]).optional(),
  });
  app.get(
    "/api/v1/jobs",
    contract(items(jobRun), { query: jobFilters, errors: [400] }),
    async (req) => {
      const { scope } = jobFilters.parse(req.query);
      const { rows } = await pool.query(
        `SELECT * FROM job_runs WHERE ($1 = 'all' OR source <> 'catalog-health')
         ORDER BY started_at DESC LIMIT 50`,
        [scope ?? "all"],
      );
      return { items: rows };
    },
  );
  app.get("/api/v1/openapi.json", async () => app.swagger());
  return app;
}
