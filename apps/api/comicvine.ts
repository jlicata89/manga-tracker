import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../../packages/db";
import { providerCache } from "../../packages/db/provider-cache";
import { createComicVine } from "../../packages/providers/comicvine";
import { contract, idParams, ok } from "./contracts";
const searchQuery = z.object({ query: z.string().trim().min(1).max(200) });
const selection = z
  .object({
    externalId: z.string().regex(/^4050-[1-9]\d{0,15}$/),
    title: z.string().trim().min(1).max(600),
    sourceUrl: z.url().max(2048),
  })
  .refine((value) => {
    const u = new URL(value.sourceUrl);
    return (
      u.origin === "https://comicvine.gamespot.com" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname.split("/").filter(Boolean).at(-1) === value.externalId
    );
  }, "Expected matching Comic Vine volume URL")
  .describe(
    "Use an https://comicvine.gamespot.com URL whose final path segment equals externalId. Omit credentials, query parameters and fragments.",
  );
const linkUpdate = z.union([selection, z.object({ link: z.null() }).strict()]);
const searchResult = z.object({
  data: z
    .array(
      z.object({
        seriesId: selection.shape.externalId,
        title: selection.shape.title,
        sourceUrl: selection.shape.sourceUrl,
      }),
    )
    .max(20),
  fetchedAt: z.iso.datetime(),
  sourceUrl: z.url(),
  warnings: z.array(z.string()),
});
export function comicVineRoutes(app: FastifyInstance) {
  const provider = createComicVine({
    apiKey: process.env.COMICVINE_API_KEY || "",
    cache: providerCache,
  });
  app.get(
    "/api/v1/comicvine/search",
    contract(searchResult, {
      query: searchQuery,
      errors: [400, 409, 503],
    }),
    async (req, reply) => {
      if (!provider)
        return reply.code(409).send({ error: "comicvine_unconfigured" });
      const { query } = searchQuery.parse(req.query);
      try {
        return await provider.searchSeries(query);
      } catch {
        return reply.code(503).send({ error: "comicvine_unavailable" });
      }
    },
  );
  app.get(
    "/api/v1/series/:id/comicvine",
    contract(
      z.object({ configured: z.boolean(), link: selection.nullable() }),
      { params: idParams, errors: [400, 404] },
    ),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const r = await pool.query(
        `SELECT l.external_id,l.title,l.source_url FROM publication_series s LEFT JOIN series_source_links l ON l.series_id=s.id AND l.provider='comicvine' WHERE s.id=$1`,
        [id],
      );
      if (!r.rowCount) return reply.code(404).send({ error: "not_found" });
      const row = r.rows[0];
      return {
        configured: !!provider,
        link: row.external_id
          ? {
              externalId: row.external_id,
              title: row.title,
              sourceUrl: row.source_url,
            }
          : null,
      };
    },
  );
  app.put(
    "/api/v1/series/:id/comicvine",
    contract(ok, {
      params: idParams,
      body: linkUpdate,
      errors: [400, 404, 409],
    }),
    async (req, reply) => {
      const { id } = idParams.parse(req.params);
      const value = linkUpdate.parse(req.body);
      if ("link" in value) {
        await pool.query(
          "DELETE FROM series_source_links WHERE series_id=$1 AND provider='comicvine'",
          [id],
        );
        return { ok: true };
      }
      if (!provider)
        return reply.code(409).send({ error: "comicvine_unconfigured" });
      const result = await pool.query(
        `INSERT INTO series_source_links(series_id,provider,external_id,title,source_url) SELECT id,'comicvine',$2,$3,$4 FROM publication_series WHERE id=$1 ON CONFLICT(series_id,provider) DO UPDATE SET external_id=excluded.external_id,title=excluded.title,source_url=excluded.source_url,selected_at=now()`,
        [id, value.externalId, value.title, value.sourceUrl],
      );
      return result.rowCount
        ? { ok: true }
        : reply.code(404).send({ error: "not_found" });
    },
  );
}
