import { z } from "zod";
// PostgreSQL's calendar has no year zero.
export const isoDay = z.iso.date().refine((date) => !date.startsWith("0000-"));
export const isbn = z
  .string()
  .regex(/^97[89]\d{10}$/, "Expected an ISBN-13 with a 978 or 979 prefix")
  .refine(
    (v) =>
      [...v].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0) % 10 === 0,
    "Invalid ISBN checksum",
  );
export const candidate = z
  .object({
    seriesId: z.string().min(1).max(600),
    productId: z.string().min(1).max(600),
    series: z.string().trim().min(1).max(500),
    publisher: z.string().trim().min(1).max(150),
    title: z.string().trim().min(1).max(600),
    language: z.literal("en"),
    market: z.literal("US"),
    format: z.enum(["print", "digital", "unknown"]),
    edition: z.string().min(1).max(200),
    number: z.string().trim().min(1).max(80).nullable(),
    isbn: isbn.nullable(),
    date: isoDay.nullable(),
    dateWithdrawn: z.literal(true).optional(),
    precision: z.enum(["day", "month", "year"]).nullable(),
    dateKind: z.enum([
      "on-sale",
      "publication",
      "announcement",
      "preorder",
      "unknown",
    ]),
    status: z.enum([
      "announced",
      "scheduled",
      "released",
      "delayed",
      "cancelled",
      "unknown",
    ]),
    sourceUrl: z.url({ protocol: /^https$/ }).nullable(),
    coverUrl: z.url({ protocol: /^https$/ }).nullable(),
    description: z.string().max(16000).nullable(),
  })
  .refine(
    (r) => Boolean(r.date) === Boolean(r.precision),
    "Date precision required with date",
  )
  .refine(
    (r) =>
      !r.dateWithdrawn ||
      (r.date === null &&
        r.dateKind === "publication" &&
        (r.status === "delayed" || r.status === "cancelled")),
    "A withdrawn date requires an undated, delayed or cancelled publication",
  );
export type ReleaseCandidate = z.infer<typeof candidate>;
export type ProviderResult<T> = {
  data: T;
  sourceUrl: string;
  fetchedAt: string;
  warnings: string[];
  exclusions?: {
    productId: string;
    format: ReleaseCandidate["format"];
    title: string;
    classification: string;
  }[];
  cursor?: string;
};
export interface MetadataProvider {
  id: string;
  version: string;
  capabilities: ReadonlySet<
    "getCalendar" | "searchSeries" | "getReleases" | "getRelease" | "getSeries"
  >;
  getCalendar?(
    range: { from: string; to: string },
    cursor?: string,
    scheduledFor?: number,
  ): Promise<ProviderResult<ReleaseCandidate[]>>;
  searchSeries?(
    query: string,
  ): Promise<ProviderResult<{ seriesId: string; title: string }[]>>;
  getSeries?(
    id: string,
  ): Promise<ProviderResult<{ seriesId: string; title: string }>>;
  getReleases?(id: string): Promise<ProviderResult<ReleaseCandidate[]>>;
  getRelease?(id: string): Promise<ProviderResult<ReleaseCandidate>>;
}
