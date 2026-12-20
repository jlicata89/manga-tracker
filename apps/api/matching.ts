import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { contract, idParams } from "./contracts";
import { GATE_IDS } from "../../packages/matching/decide";
import { LOCKABLE_FIELDS } from "../../packages/matching/evidence";
import { SIGNALS } from "../../packages/matching/score";
import {
  activateCalibration,
  getSettings,
  listCalibrations,
  listMatches,
  matchAndStore,
  MatchingError,
  MAX_INCLUDED_RELEASES,
  rejectRelease,
  runCalibration,
  selectRelease,
  setLock,
  storedMatch,
  updateSettings,
} from "../../packages/matching/service";

// The matching evidence API (MANGA-008). It reads and writes matching state only: no import, file write or catalog
// change happens here. Selections require the match revision the client saw and an Idempotency-Key header, and may
// name only a candidate of that match: a manual search result is first added with includeReleaseIds.

const prefix = "/api/v1";
const text = z.string();
const timestamp = z.iso.datetime();
const sourcedValue = z.object({ value: text, source: text, from: text });
const conflict = z.object({
  field: z.enum([
    "isbn",
    "title",
    "number",
    "publisher",
    "language",
    "edition",
    "format",
    "source",
  ]),
  note: text,
  file: z.array(sourcedValue),
  candidate: text.nullable(),
  sourceUrl: text.nullable(),
});
const featureEvidence = z.object({
  signal: z.enum(SIGNALS as [string, ...string[]]),
  weight: z.number(),
  outcome: z.enum(["match", "partial", "mismatch", "absent"]),
  value: z.number(),
  contribution: z.number(),
  file: z.array(sourcedValue),
  candidate: text.nullable(),
  note: text,
});
const candidateView = z.object({
  rank: z.int(),
  releaseId: z.uuid(),
  rawScore: z
    .number()
    .describe("Ranking score from provisional weights; not a probability"),
  calibratedConfidence: z
    .number()
    .nullable()
    .describe("Null until a demonstrated calibration is active"),
  release: z.object({
    title: text,
    number: text.nullable(),
    isbn13: text.nullable(),
    seriesId: z.uuid(),
    series: text,
    publisher: text,
    format: z.enum(["print", "digital", "unknown"]),
    edition: text,
    language: text,
    releaseDate: z.iso.date().nullable(),
    status: text,
    source: text,
    authoritative: z.boolean(),
  }),
  features: z.array(featureEvidence),
  conflicts: z.array(conflict),
  missingRate: z.number(),
  sourceUrls: z.array(text),
});
export const matchResponse = z.object({
  fileId: z.uuid(),
  relativePath: text,
  status: z.enum(["needs-review", "auto-approved", "approved"]),
  contentChanged: z
    .boolean()
    .describe(
      "The file's bytes changed since this match; it reads as needs-review until matched again",
    ),
  revision: z.int(),
  matchedAt: timestamp,
  decision: z.enum(["AUTO_APPROVED", "NEEDS_REVIEW"]),
  rule: z.enum(["calibrated", "exact-isbn"]).nullable(),
  policyVersion: text,
  threshold: z.number(),
  calibrationId: z.uuid().nullable(),
  explanation: text,
  reasons: z.array(text),
  gates: z.array(
    z.object({ id: z.enum(GATE_IDS), passed: z.boolean(), detail: text }),
  ),
  candidates: z.array(candidateView),
  conflicts: z.array(conflict),
  evidence: z.record(text, z.unknown()),
  includedReleaseIds: z
    .array(z.uuid())
    .describe("Releases added to this match by manual search"),
  selection: z
    .object({
      releaseId: z.uuid(),
      selectedBy: text,
      selectedAt: timestamp,
      current: z
        .boolean()
        .describe(
          "False when the selection was made on other file contents; it then approves nothing",
        ),
    })
    .nullable(),
});
const matchBody = z
  .object({
    includeReleaseIds: z
      .array(z.uuid())
      .max(MAX_INCLUDED_RELEASES)
      .optional()
      .describe(
        "Releases found by manual search, to score against the file and show before deciding on them",
      ),
  })
  .strict();
const decisionBody = z.object({
  releaseId: z.uuid(),
  revision: z.int().min(1),
});
const idempotencyHeader = z.string().min(8).max(200);
const lockBody = z.object({
  field: z.enum(LOCKABLE_FIELDS),
  value: z.string().trim().min(1).max(500).nullable(),
});
const settings = z.object({
  threshold: z.number(),
  defaultThreshold: z.number(),
  exactIsbnRule: z.boolean(),
  activeCalibration: z
    .object({
      id: z.uuid(),
      threshold: z.number(),
      policyVersion: text,
      createdAt: timestamp,
    })
    .nullable(),
  warnings: z.array(text),
});
const settingsBody = z
  .object({
    threshold: z.number().gt(0.5).max(1).optional(),
    confirmLowerThreshold: z.boolean().optional(),
    exactIsbnRule: z.boolean().optional(),
    confirmExactIsbnRule: z.boolean().optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict();
const calibrationRun = z.object({
  id: z.uuid(),
  policyVersion: text,
  threshold: z.number(),
  split: z.record(text, z.unknown()),
  model: z.record(text, z.unknown()).nullable(),
  evaluation: z.record(text, z.unknown()).nullable(),
  demonstrated: z.boolean(),
  reasons: z.array(text),
  createdAt: timestamp,
});
const listQuery = z.object({
  status: z
    .enum(["needs-review", "auto-approved", "approved"])
    .default("needs-review"),
  cursor: z.coerce.number().int().min(0).max(10000000).default(0),
  limit: z.coerce.number().int().min(1).max(250).default(100),
});
const matchItem = z.object({
  fileId: z.uuid(),
  relativePath: text,
  status: text,
  contentChanged: z.boolean(),
  decision: text,
  releaseId: z.uuid().nullable(),
  rawScore: z.number().nullable(),
  calibratedConfidence: z.number().nullable(),
  revision: z.int(),
  matchedAt: timestamp,
});

async function handled<T>(reply: FastifyReply, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MatchingError)
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message });
    throw error;
  }
}

const errorBody = z.object({ error: text, message: text.optional() });

export function matchingRoutes(app: FastifyInstance) {
  app.get(
    prefix + "/library/matches",
    contract(
      z.object({ items: z.array(matchItem), nextCursor: z.int().nullable() }),
      { query: listQuery, errors: [400] },
    ),
    async (req) => {
      const q = listQuery.parse(req.query);
      return listMatches(q.status, q.cursor, q.limit);
    },
  );
  app.get(
    prefix + "/library/files/:id/match",
    contract(matchResponse, { params: idParams, errors: [[404, errorBody]] }),
    async (req, reply) =>
      handled(reply, () => storedMatch(idParams.parse(req.params).id)),
  );
  app.post(
    prefix + "/library/files/:id/match",
    contract(matchResponse, {
      params: idParams,
      body: matchBody,
      errors: [400, [404, errorBody], [409, errorBody]],
    }),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const body = matchBody.parse(req.body ?? {});
      return handled(reply, () =>
        matchAndStore(id, body.includeReleaseIds ?? []),
      );
    },
  );
  app.post(
    prefix + "/library/files/:id/match/selection",
    contract(matchResponse, {
      params: idParams,
      body: decisionBody,
      errors: [400, [404, errorBody], [409, errorBody]],
    }),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const body = decisionBody.parse(req.body);
      const key = idempotencyHeader.safeParse(req.headers["idempotency-key"]);
      if (!key.success)
        return reply.code(400).send({
          error: "idempotency_key_required",
          message: "Send an Idempotency-Key header of 8 to 200 characters",
        });
      return handled(reply, async () => {
        const result = await selectRelease(
          id,
          body.releaseId,
          body.revision,
          key.data,
        );
        if (result.replayed) reply.header("idempotent-replayed", "true");
        return result.match;
      });
    },
  );
  app.post(
    prefix + "/library/files/:id/match/rejections",
    contract(matchResponse, {
      params: idParams,
      body: decisionBody,
      errors: [400, [404, errorBody], [409, errorBody]],
    }),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const body = decisionBody.parse(req.body);
      return handled(reply, () =>
        rejectRelease(id, body.releaseId, body.revision),
      );
    },
  );
  app.put(
    prefix + "/library/files/:id/locks",
    contract(matchResponse, {
      params: idParams,
      body: lockBody,
      errors: [400, [404, errorBody]],
    }),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const body = lockBody.parse(req.body);
      return handled(reply, () => setLock(id, body.field, body.value));
    },
  );
  app.get(prefix + "/matching/settings", contract(settings), async () =>
    getSettings(),
  );
  app.patch(
    prefix + "/matching/settings",
    contract(settings, { body: settingsBody, errors: [400, [409, errorBody]] }),
    async (req, reply) =>
      handled(reply, () => updateSettings(settingsBody.parse(req.body))),
  );
  app.get(
    prefix + "/matching/calibrations",
    contract(z.object({ items: z.array(calibrationRun) })),
    async () => ({ items: await listCalibrations() }),
  );
  app.post(
    prefix + "/matching/calibrations",
    contract(calibrationRun, { status: 201 }),
    async (_req, reply) => reply.code(201).send(await runCalibration()),
  );
  app.post(
    prefix + "/matching/calibrations/:id/activate",
    contract(settings, {
      params: idParams,
      errors: [
        [404, errorBody],
        [409, errorBody],
      ],
    }),
    async (req, reply) =>
      handled(reply, () => activateCalibration(idParams.parse(req.params).id)),
  );
}
