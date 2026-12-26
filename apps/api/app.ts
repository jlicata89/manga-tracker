import Fastify from "fastify";
import { catalogRoutes } from "./routes";
import { comicVineRoutes } from "./comicvine";
import { matchingRoutes } from "./matching";
import { importRoutes } from "./imports";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import { z } from "zod";
import { contract, items, jobRun } from "./contracts";
import { Queue } from "bullmq";
import { pool } from "../../packages/db";
import { dashboard } from "../../packages/db/catalog";
import { redisConnection, required } from "../../packages/config";
import { authorized, createSession, equal, revoke } from "./auth";
// Keep the known API prefix of an unmatched path. Unknown segments may contain private identifiers.
function unmatchedPath(url: string) {
  const path = url.split("?", 1)[0];
  const prefix = path.match(
    /^\/(?:api\/v1\/(?:series|providers|jobs|releases|library|comicvine|matching|reviews|inbox)|api\/v1|health)(?=\/|$)/,
  )?.[0];
  return (prefix ?? "") + "/[unmatched]";
}

export async function buildApp(
  logStream?: { write(message: string): void },
  libraryQueueName = "library",
) {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || "info",
      ...(logStream && { stream: logStream }),
      // Log route templates only. Search terms, provider queries and URL parameters stay private.
      serializers: {
        req: (req) => ({
          method: req.method,
          route: req.routeOptions?.url ?? unmatchedPath(req.url),
        }),
      },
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
  const appUrl = new URL(required("APP_URL"));
  if (!["http:", "https:"].includes(appUrl.protocol))
    throw Error("APP_URL requires an HTTP or HTTPS origin");
  const origin = appUrl.origin;
  const cookieFlags =
    "; Path=/; HttpOnly; SameSite=Strict" +
    (origin.startsWith("https:") ? "; Secure" : "");
  const queueOptions = {
    connection: {
      ...redisConnection(),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    },
  };
  const queue = new Queue("catalog", queueOptions);
  const libraryQueue = new Queue(libraryQueueName, queueOptions);
  for (const client of [queue, libraryQueue])
    client.on("error", () => app.log.warn("Queue unavailable"));
  app.addHook("onClose", async () => {
    await Promise.all([queue.close(), libraryQueue.close()]);
    await pool.end();
  });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
  await app.register(swagger, {
    openapi: { info: { title: "Manga Tracker", version: "1.0.0" } },
  });
  // Fastify's default 404 line includes the raw query, independently of its request serializer.
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({
      statusCode: 404,
      error: "Not Found",
      message: `Route ${req.method}:${unmatchedPath(req.url)} not found`,
    }),
  );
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
      !(await authorized(req.headers.cookie, admin))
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
          (await createSession(admin)) +
          cookieFlags +
          "; Max-Age=604800",
      );
      return { ok: true };
    },
  );
  app.post("/api/v1/logout", async (req, reply) => {
    await revoke(req.headers.cookie, admin);
    reply.header("set-cookie", "mt_session=" + cookieFlags + "; Max-Age=0");
    return { ok: true };
  });
  catalogRoutes(app, queue);
  comicVineRoutes(app);
  matchingRoutes(app);
  importRoutes(app, libraryQueue);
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
