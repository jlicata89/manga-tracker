import { transaction } from "./index";
import { saveClaims } from "./catalog";
import type { ProviderResult, ReleaseCandidate } from "../providers";

export type ListingObservation =
  | ReleaseCandidate
  | NonNullable<ProviderResult<ReleaseCandidate[]>["exclusions"]>[number];

export async function recordListingIssue(
  source: string,
  version: string,
  rows: ListingObservation[],
  fetchedAt: string,
  sourceUrl: string,
  issue: "contradiction" | "exclusion",
) {
  const { productId, format } = rows[0];
  await transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify([source, productId, format]),
    ]);
    await c.query(
      `INSERT INTO publisher_listing_issues
       (source,product_id,format,issue,source_url,parser_version,observation,observation_hash,first_seen,last_seen)
       SELECT $1,$2,$3,$4,$5,$6,value,sha256(convert_to(value::text,'UTF8')),$7,$7
       FROM (SELECT DISTINCT value FROM jsonb_array_elements($8::jsonb)) observations
       ON CONFLICT (source,product_id,format,issue,source_url,parser_version,observation_hash)
       DO UPDATE SET first_seen=least(publisher_listing_issues.first_seen,excluded.first_seen),
                     last_seen=greatest(publisher_listing_issues.last_seen,excluded.last_seen)`,
      [
        source,
        productId,
        format,
        issue,
        sourceUrl,
        version,
        fetchedAt,
        JSON.stringify(rows),
      ],
    );
    const matches = await c.query<{ id: string }>(
      `SELECT r.id FROM releases r JOIN editions e ON e.id=r.edition_id
       WHERE r.source=$1 AND r.source_id=$2 AND e.format=$3 LIMIT 2 FOR UPDATE OF r`,
      [source, productId, format],
    );
    if (matches.rows.length !== 1) return;
    const { id } = matches.rows[0];
    for (const row of rows)
      await saveClaims(c, id, row, source, version, fetchedAt, sourceUrl);
    await c.query(
      "UPDATE releases SET last_seen=greatest(last_seen,$2) WHERE id=$1",
      [id, fetchedAt],
    );
  });
}
