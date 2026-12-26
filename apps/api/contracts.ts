import { z } from "zod";
import { candidate } from "../../packages/providers";

// Swagger consumes wire schemas here. Handlers still run the original Zod
// refinements and Fastify keeps its normal JSON serialization.
export function contract(
  result: z.ZodType,
  options: {
    params?: z.ZodType;
    query?: z.ZodType;
    body?: z.ZodType;
    headers?: z.ZodType;
    status?: number;
    errors?: (number | [number, z.ZodType])[];
  } = {},
) {
  const schema = (value: z.ZodType) =>
    z.toJSONSchema(value, {
      target: "openapi-3.0",
      io: "input",
      override: ({ jsonSchema }) => {
        // OpenAPI 3.0 applies enum even when nullable is true.
        if (
          jsonSchema.nullable &&
          jsonSchema.enum &&
          !jsonSchema.enum.includes(null)
        )
          jsonSchema.enum = [...jsonSchema.enum, null];
      },
    });
  const error = schema(z.object({ error: z.string() }));
  return {
    config: {
      swaggerTransform: ({ url }: { url: string }) => ({
        url,
        schema: {
          ...(options.params && { params: schema(options.params) }),
          ...(options.query && { querystring: schema(options.query) }),
          ...(options.body && { body: schema(options.body) }),
          ...(options.headers && { headers: schema(options.headers) }),
          response: {
            [options.status ?? 200]: schema(result),
            ...Object.fromEntries(
              (options.errors ?? []).map((entry) =>
                typeof entry === "number"
                  ? [entry, error]
                  : [entry[0], schema(entry[1])],
              ),
            ),
            default: error,
          },
        },
      }),
    },
  };
}

export const idParams = z.object({ id: z.uuid() });
export const tracking = z.enum([
  "owned",
  "wanted",
  "missing",
  "not-owned",
  "ignored",
]);
export const ok = z.object({ ok: z.literal(true) });
export const items = (item: z.ZodType) => z.object({ items: z.array(item) });
export const pageOf = (item: z.ZodType) =>
  items(item).extend({ nextCursor: z.int().nullable() });
const text = z.string();
const timestamp = z.iso.datetime();
const series = z.object({
  id: z.uuid(),
  title: text,
  publisher: text,
  followed: z.boolean(),
});
export const seriesItem = series.extend({ volumes: z.int() });
export const seriesDetail = series.extend({
  source: text,
  market: text,
  language: text,
  preferred_format: z.enum(["print", "digital"]).nullable(),
  preferred_edition: text.nullable(),
});
const r = candidate.shape;
export const release = z.object({
  id: z.uuid(),
  edition_id: z.uuid(),
  source: text,
  source_id: text,
  title: text,
  number_label: r.number,
  isbn13: text.nullable(),
  release_date: r.date,
  precision: r.precision,
  date_kind: r.dateKind,
  status: r.status,
  source_url: r.sourceUrl,
  cover_url: r.coverUrl,
  description: r.description,
  first_seen: timestamp,
  last_seen: timestamp,
  series_id: z.uuid(),
  series: text,
  publisher: text,
  format: r.format,
  edition: text,
  followed: z.boolean(),
  tracking: tracking.nullable(),
  is_publication: z.boolean(),
  inferred_missing: z.boolean().nullable(),
  date_changed: z.boolean(),
});
export const releaseDetail = release.extend({
  excluded: z.boolean(),
  listing_issues: z.array(
    z.object({
      issue: z.enum(["contradiction", "exclusion"]),
      source_url: text,
      parser_version: text,
      first_seen: timestamp,
      last_seen: timestamp,
      observation: z.record(text, z.unknown()),
    }),
  ),
  claims: z.array(
    z.object({
      field: text,
      value: z.unknown(),
      source: text,
      source_url: r.sourceUrl,
      fetched_at: timestamp,
      parser_version: text,
    }),
  ),
  conflicts: z.array(
    z.object({
      field: text,
      canonical_value: text,
      observed_value: text,
      source_url: r.sourceUrl,
      observed_at: timestamp,
    }),
  ),
  changes: z.array(
    z.object({
      previous_date: r.date,
      previous_precision: r.precision,
      new_date: r.date,
      new_precision: r.precision,
      observed_at: timestamp,
    }),
  ),
});
const run = z.object({
  source: text,
  state: text,
  detail: text.nullable(),
  started_at: timestamp.nullable(),
  finished_at: timestamp.nullable(),
});
export const jobRun = run.extend({ id: text, attempts: z.int() });
export const jobDetail = z.object({
  run: jobRun.optional(),
  state: text,
  progress: z.union([z.number(), z.object({ checked: z.int() })]).optional(),
});
export const providerStatus = z.object({
  id: text,
  name: text,
  url: z.url(),
  enabled: z.boolean(),
  note: text,
  lastSuccess: timestamp.nullable(),
  run: run.nullable(),
});
