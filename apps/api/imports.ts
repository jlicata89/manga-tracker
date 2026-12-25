import type { Queue } from "bullmq";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  actOnImport,
  approveBatch,
  getImport,
  IMPORT_STATES,
  ImportError,
  listImports,
  previewImport,
} from "../../packages/importer/service";
import { contract, idParams, pageOf } from "./contracts";

const prefix = "/api/v1";
const revision = z.int().positive();
const view = z.object({
  id: z.uuid(),
  fileId: z.uuid(),
  state: z.enum(IMPORT_STATES),
  revision,
  attempts: z.int().nonnegative(),
  relativePath: z.string(),
  releaseId: z.uuid().nullable(),
  errorCode: z.string().nullable(),
  manifest: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const paging = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.coerce.number().int().min(0).max(10000000).default(0),
};
const jobs = z.strictObject({ ...paging, status: view.shape.state.optional() });
const reviews = z.strictObject({
  ...paging,
  status: z.enum(["open", "all"]).default("open"),
});
const empty = z.strictObject({});
const preview = z.strictObject({
  revision,
  collision: z
    .enum(["review", "skip-identical", "keep-both"])
    .default("review"),
});
const decision = z.strictObject({ revision });
const approval = decision.extend({ confirm: z.literal(true) });
const batch = z
  .strictObject({
    items: z
      .array(decision.extend({ id: z.uuid() }))
      .min(1)
      .max(20),
    count: z.int().min(1).max(20),
    confirm: z.literal(true),
  })
  .refine(
    ({ items, count }) =>
      count === items.length &&
      new Set(items.map(({ id }) => id.toLowerCase())).size === count,
  );
const headers = z.object({
  "idempotency-key": z
    .string()
    .min(8)
    .max(200)
    .regex(/^[^\s,]+$/),
});
const errors = [400, 404, 409];

async function handled<T>(reply: FastifyReply, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    // Keep paths and operating system diagnostics out of HTTP errors.
    if (error instanceof ImportError)
      return reply.code(error.statusCode).send({ error: error.code });
    throw error;
  }
}

export function importRoutes(app: FastifyInstance, library: Queue) {
  app.get(
    prefix + "/inbox/jobs",
    contract(pageOf(view), { query: jobs, errors: [400] }),
    async (req) => listImports(jobs.parse(req.query)),
  );
  app.post(
    prefix + "/inbox/reconcile",
    contract(z.object({ id: z.string() }), {
      status: 202,
      body: empty,
      errors: [400],
    }),
    async (req, reply) => {
      empty.parse(req.body === undefined ? {} : req.body);
      const job = await library.add(
        "inbox-reconcile",
        {},
        {
          deduplication: { id: "inbox-reconcile" },
          removeOnComplete: 50,
          removeOnFail: 100,
        },
      );
      return reply.code(202).send({ id: job.id });
    },
  );
  app.get(
    prefix + "/reviews",
    contract(pageOf(view), { query: reviews, errors: [400] }),
    async (req) => {
      const { status, ...page } = reviews.parse(req.query);
      return listImports({ ...page, open: status === "open" });
    },
  );
  app.get(
    prefix + "/reviews/:id",
    contract(view, { params: idParams, errors }),
    async (req, reply) =>
      handled(reply, () => getImport(idParams.parse(req.params).id)),
  );
  app.post(
    prefix + "/reviews/:id/preview",
    contract(view, { params: idParams, body: preview, errors }),
    async (req, reply) =>
      handled(reply, () =>
        previewImport(idParams.parse(req.params).id, preview.parse(req.body)),
      ),
  );

  // A decision can refer only to an existing job and the revision shown to the
  // reviewer. Paths, metadata and the chosen release come from server state.
  for (const action of [
    "approve",
    "reject",
    "ignore",
    "retry",
    "cancel",
  ] as const) {
    const body = action === "approve" ? approval : decision;
    app.post(
      prefix + "/reviews/:id/" + action,
      contract(view, { params: idParams, body, headers, errors }),
      async (req, reply) => {
        const { id } = idParams.parse(req.params);
        const input = body.parse(req.body);
        const key = headers.safeParse(req.headers);
        if (!key.success)
          return reply.code(400).send({ error: "idempotency_key_required" });
        return handled(reply, () =>
          actOnImport(id, action, {
            ...input,
            idempotencyKey: key.data["idempotency-key"],
          }),
        );
      },
    );
  }
  app.post(
    prefix + "/reviews/approve-batch",
    contract(z.array(view), { body: batch, headers, errors }),
    async (req, reply) => {
      const { items, count } = batch.parse(req.body);
      const key = headers.safeParse(req.headers);
      if (!key.success)
        return reply.code(400).send({ error: "idempotency_key_required" });
      return handled(reply, () =>
        approveBatch(items, count, key.data["idempotency-key"]),
      );
    },
  );
}
