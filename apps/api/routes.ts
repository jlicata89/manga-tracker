import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { z } from "zod";
import { pool } from "../../packages/db";
import { ingest, ManualIdentityConflict } from "../../packages/db/catalog";
import { sources } from "../../packages/providers/publishers";
import { candidate, isoDay } from "../../packages/providers";
import {
  contract,
  idParams as params,
  items,
  jobDetail,
  ok,
  pageOf,
  providerStatus,
  release,
  releaseDetail,
  seriesDetail,
  seriesItem,
  tracking,
} from "./contracts";
const filter = z
  .object({
    activity: z.enum(["new", "changed"]).optional(),
    scope: z.enum(["all", "calendar", "upcoming"]).optional(),
    from: isoDay.optional(),
    to: isoDay.optional(),
    query: z.string().max(200).default(""),
    publisher: z.string().max(150).default(""),
    format: z.enum(["print", "digital", "unknown"]).optional(),
    followed: z.enum(["true", "false"]).optional(),
    series: params.shape.id.optional(),
    tracking: z
      .enum(["owned", "wanted", "missing", "not-owned", "ignored"])
      .optional(),
    cursor: z.coerce.number().int().min(0).max(10000000).default(0),
    limit: z.coerce.number().int().min(1).max(250).default(100),
  })
  .refine((x) => !x.from || !x.to || x.from <= x.to, "Invalid date range");
const seriesQuery = z.object({
  query: filter.shape.query,
  followed: filter.shape.followed,
  publisher: filter.shape.publisher,
  cursor: filter.shape.cursor,
  limit: filter.shape.limit,
});
const follow = z.object({ seriesId: params.shape.id, follow: z.boolean() });
const preferences = z.object({
  format: z.enum(["print", "digital"]).nullable(),
  edition: z.string().max(200).nullable(),
});
const trackingBody = z.object({ status: tracking.nullable() });
const jobParams = z.object({ id: z.string().max(200) });
const prefix = "/api/v1";
function releaseRows(table: "releases" | "catalog_releases", detail = false) {
  return `SELECT r.id,r.edition_id,r.source,r.source_id,r.title,r.number_label,r.isbn13,
 r.release_date,r.precision,r.date_kind,r.status,r.source_url,r.cover_url,r.description,r.first_seen,r.last_seen,
 ${detail ? "catalog_release_is_excluded(r,e.format) excluded," : ""}
 s.id series_id,s.title series,p.name publisher,e.format,e.label edition,
 (f.series_id IS NOT NULL) followed,m.status tracking,
 publication_event(r.date_kind,r.status) is_publication,
 (r.status='released' AND publication_event(r.date_kind,r.status) AND upper(publication_period(r.release_date,r.precision))-1<=CURRENT_DATE AND f.series_id IS NOT NULL AND (f.preferred_format IS NULL OR f.preferred_format=e.format) AND (f.preferred_edition IS NULL OR f.preferred_edition=e.label) AND coalesce(m.status,'') NOT IN ('owned','ignored')) inferred_missing,
 EXISTS(SELECT 1 FROM release_date_changes d WHERE d.release_id=r.id) date_changed
 FROM ${table} r JOIN editions e ON e.id=r.edition_id JOIN publication_series s ON s.id=e.series_id JOIN publishers p ON p.id=s.publisher_id LEFT JOIN follows f ON f.series_id=s.id LEFT JOIN manual_tracking m ON m.release_id=r.id`;
}
function page<T>(rows: T[], cursor: number, limit: number) {
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? cursor + limit : null,
  };
}
async function present(
  table: "releases" | "publication_series",
  value: string,
) {
  const r = await pool.query("SELECT 1 FROM " + table + " WHERE id=$1", [
    value,
  ]);
  if (!r.rowCount)
    throw Object.assign(Error("Resource missing"), { statusCode: 404 });
}
// A restored PostgreSQL history can outlive Redis's job counter. Retries still use the same ID.
export function enqueuePublisherSync(queue: Queue, sourceId: string) {
  return queue.add(
    sourceId,
    {},
    {
      jobId: "sync-" + randomUUID(),
      deduplication: { id: "sync-" + sourceId },
      attempts: 4,
      backoff: { type: "exponential", delay: 60000, jitter: 0.25 },
      removeOnComplete: 100,
      removeOnFail: 200,
    },
  );
}

export function catalogRoutes(app: FastifyInstance, queue: Queue) {
  app.get(prefix + "/publishers", contract(items(z.string())), async () => ({
    items: (
      await pool.query("SELECT name FROM publishers ORDER BY name")
    ).rows.map((r) => r.name),
  }));
  app.get(
    prefix + "/providers/status",
    contract(items(providerStatus)),
    async () => {
      const runs = (
        await pool.query(
          "SELECT DISTINCT ON(source) source,state,detail,started_at,finished_at FROM job_runs ORDER BY source,started_at DESC",
        )
      ).rows;
      const last = (
        await pool.query(
          "SELECT source,max(finished_at) synced FROM job_runs WHERE state='completed' GROUP BY source",
        )
      ).rows;
      return {
        items: sources.map((s) => ({
          ...s,
          run: runs.find((r) => r.source === s.id) ?? null,
          lastSuccess: last.find((r) => r.source === s.id)?.synced ?? null,
        })),
      };
    },
  );
  app.post(
    prefix + "/providers/:id/sync",
    contract(z.object({ id: z.string() }), {
      params: z.object({ id: z.string() }),
      status: 202,
      errors: [409],
    }),
    async (req, reply) => {
      const source = sources.find(
        (s) => s.id === (req.params as { id: string }).id,
      );
      if (!source?.enabled)
        return reply.code(409).send({ error: "source_unavailable" });
      const job = await enqueuePublisherSync(queue, source.id);
      return reply.code(202).send({ id: job.id });
    },
  );
  app.get(
    prefix + "/jobs/:id",
    contract(jobDetail, { params: jobParams, errors: [404] }),
    async (req, reply) => {
      const { id: key } = jobParams.parse(req.params);
      const job = await queue.getJob(key);
      const run = (
        await pool.query("SELECT * FROM job_runs WHERE id=$1", [key])
      ).rows[0];
      if (!job && !run) return reply.code(404).send({ error: "not_found" });
      return {
        run,
        state: job ? await job.getState() : run.state,
        progress: job?.progress,
      };
    },
  );
  app.get(
    prefix + "/series",
    contract(pageOf(seriesItem), { query: seriesQuery }),
    async (req) => {
      const q = filter.parse(req.query);
      const result = await pool.query(
        `SELECT s.id,s.title,p.name publisher, (f.series_id IS NOT NULL) followed,count(r.id)::int volumes
 FROM catalog_series s JOIN publishers p ON p.id=s.publisher_id LEFT JOIN follows f ON f.series_id=s.id LEFT JOIN editions e ON e.series_id=s.id LEFT JOIN catalog_releases r ON r.edition_id=e.id
 WHERE (matches_title(s.title,$1) OR EXISTS(SELECT 1 FROM work_aliases a WHERE a.work_id=s.work_id AND matches_title(a.title,$1))) AND ($2='' OR p.name=$2) AND ($3=false OR f.series_id IS NOT NULL)
 GROUP BY s.id,s.title,p.name,f.series_id ORDER BY lower(s.title),s.id LIMIT $4 OFFSET $5`,
        [q.query, q.publisher, q.followed === "true", q.limit + 1, q.cursor],
      );
      return page(result.rows, q.cursor, q.limit);
    },
  );
  app.get(
    prefix + "/series/:id",
    contract(seriesDetail, { params, errors: [404] }),
    async (req, reply) => {
      const { id } = params.parse(req.params);
      const s = (
        await pool.query(
          "SELECT s.id,s.title,s.source,s.market,s.language,f.preferred_format,f.preferred_edition,p.name publisher,(f.series_id IS NOT NULL) followed FROM publication_series s JOIN publishers p ON p.id=s.publisher_id LEFT JOIN follows f ON f.series_id=s.id WHERE s.id=$1",
          [id],
        )
      ).rows[0];
      return s ?? reply.code(404).send({ error: "not_found" });
    },
  );
  app.put(
    prefix + "/series/:id/preferences",
    contract(ok, { params, body: preferences, errors: [409] }),
    async (req, reply) => {
      const { id } = params.parse(req.params);
      const p = preferences.parse(req.body);
      const saved = await pool.query(
        "UPDATE follows SET preferred_format=$2,preferred_edition=$3 WHERE series_id=$1 RETURNING series_id",
        [id, p.format, p.edition],
      );
      return saved.rowCount
        ? { ok: true }
        : reply.code(409).send({ error: "follow_series_first" });
    },
  );
  app.post(
    prefix + "/series/follow",
    contract(z.object({ followed: z.boolean() }), {
      body: follow,
      errors: [404],
    }),
    async (req) => {
      const b = follow.parse(req.body);
      await present("publication_series", b.seriesId);
      if (b.follow)
        await pool.query(
          "INSERT INTO follows(series_id) VALUES($1) ON CONFLICT DO NOTHING",
          [b.seriesId],
        );
      else
        await pool.query("DELETE FROM follows WHERE series_id=$1", [
          b.seriesId,
        ]);
      return { followed: b.follow };
    },
  );
  app.get(
    prefix + "/releases",
    contract(pageOf(release), { query: filter }),
    async (req) => {
      const q = filter.parse(req.query);
      const scope = q.scope ?? (q.from || q.to ? "calendar" : "all");
      const table =
        scope === "all" && q.tracking === "owned"
          ? "releases"
          : "catalog_releases";
      const result = await pool.query(
        `SELECT * FROM (${releaseRows(table)}) a WHERE (($1::date IS NULL AND $2::date IS NULL) OR publication_period(release_date,precision) && daterange($1::date,$2::date,'[]')) AND ($12='all' OR (is_publication AND release_date IS NOT NULL)) AND ($12<>'upcoming' OR (precision='day' AND release_date>=CURRENT_DATE)) AND ($3='' OR publisher=$3) AND ($4::text IS NULL OR format=$4) AND ($5=false OR followed)
 AND (matches_title(title,$6) OR matches_title(series,$6) OR EXISTS(
   SELECT 1 FROM publication_series s JOIN work_aliases alias ON alias.work_id=s.work_id
   WHERE s.id=a.series_id AND matches_title(alias.title,$6)
 )) AND ($7::uuid IS NULL OR series_id=$7) AND ($8::text IS NULL OR tracking=$8 OR ($8='missing' AND inferred_missing)) AND ($11::text IS NULL OR ($11='new' AND first_seen>=now()-interval '7 days') OR ($11='changed' AND date_changed)) ORDER BY release_date NULLS LAST,title,format,id LIMIT $9 OFFSET $10`,
        [
          q.from,
          q.to,
          q.publisher,
          q.format,
          q.followed === "true",
          q.query,
          q.series,
          q.tracking,
          q.limit + 1,
          q.cursor,
          q.activity,
          scope,
        ],
      );
      return page(result.rows, q.cursor, q.limit);
    },
  );
  app.get(
    prefix + "/releases/:id",
    contract(releaseDetail, { params, errors: [404] }),
    async (req, reply) => {
      const { id } = params.parse(req.params);
      const r = (
        await pool.query(releaseRows("releases", true) + " WHERE r.id=$1", [id])
      ).rows[0];
      if (!r) return reply.code(404).send({ error: "not_found" });
      const claims = (
        await pool.query(
          "SELECT field,value,source,source_url,fetched_at,parser_version FROM metadata_claims WHERE release_id=$1 ORDER BY fetched_at DESC,field",
          [id],
        )
      ).rows;
      return {
        ...r,
        claims,
        listing_issues: (
          await pool.query(
            `SELECT issue,source_url,parser_version,first_seen,last_seen,observation
             FROM publisher_listing_issues WHERE source=$1 AND product_id=$2 AND format=$3
             ORDER BY last_seen DESC, first_seen DESC, issue, source_url, parser_version, observation_hash`,
            [r.source, r.source_id, r.format],
          )
        ).rows,
        conflicts: (
          await pool.query(
            "SELECT field,canonical_value,observed_value,source_url,observed_at FROM release_identity_conflicts WHERE release_id=$1 ORDER BY observed_at DESC",
            [id],
          )
        ).rows,
        changes: (
          await pool.query(
            "SELECT previous_date,new_date,previous_precision,new_precision,observed_at FROM release_date_changes WHERE release_id=$1 ORDER BY observed_at DESC",
            [id],
          )
        ).rows,
      };
    },
  );
  app.put(
    prefix + "/releases/:id/tracking",
    contract(trackingBody, { params, body: trackingBody, errors: [404] }),
    async (req) => {
      const { id } = params.parse(req.params);
      const b = trackingBody.parse(req.body);
      await present("releases", id);
      if (b.status === null)
        await pool.query("DELETE FROM manual_tracking WHERE release_id=$1", [
          id,
        ]);
      else
        await pool.query(
          "INSERT INTO manual_tracking(release_id,status) VALUES($1,$2) ON CONFLICT(release_id) DO UPDATE SET status=excluded.status,updated_at=now()",
          [id, b.status],
        );
      return { status: b.status };
    },
  );
  app.post(
    prefix + "/releases/manual",
    contract(z.object({ id: z.uuid() }), {
      body: candidate.describe(
        "Date and precision must both be supplied or both be null. ISBNs must pass the ISBN-13 checksum. Source and cover URLs must use HTTPS.",
      ),
      status: 201,
      errors: [
        400,
        [
          409,
          z.object({
            error: z.string(),
            existingReleaseId: z.uuid().optional(),
          }),
        ],
      ],
    }),
    async (req, reply) => {
      const input = candidate.parse(req.body);
      try {
        const releaseId = await ingest(
          "manual",
          "1",
          input,
          new Date().toISOString(),
        );
        return reply.code(201).send({ id: releaseId });
      } catch (error) {
        if (!(error instanceof ManualIdentityConflict)) throw error;
        return reply
          .code(409)
          .send({ error: error.message, existingReleaseId: error.releaseId });
      }
    },
  );
}
