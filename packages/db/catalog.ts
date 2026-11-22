import type { PoolClient } from "pg";
import { pool, transaction } from "./index";
import { candidate, isbn, type ReleaseCandidate } from "../providers";
async function saveClaims(
  c: PoolClient,
  releaseId: string,
  r: ReleaseCandidate,
  source: string,
  version: string,
  fetchedAt: string,
  claimUrl: string | null,
) {
  const claims = Object.entries(r)
    .filter(([, value]) => value !== null)
    .map(([field, value]) => ({ field, value }));
  await c.query(
    `INSERT INTO metadata_claims(release_id,field,value,source,source_url,fetched_at,parser_version)
 SELECT $1,x.field,x.value,$2,$3,$4,$5 FROM jsonb_to_recordset($6) x(field text,value jsonb)
 WHERE x.value IS DISTINCT FROM (SELECT m.value FROM metadata_claims m WHERE m.release_id=$1 AND m.field=x.field AND m.source=$2 AND m.source_url IS NOT DISTINCT FROM $3 ORDER BY m.fetched_at DESC LIMIT 1)`,
    [releaseId, source, claimUrl, fetchedAt, version, JSON.stringify(claims)],
  );
}
export async function ingest(
  source: string,
  version: string,
  input: ReleaseCandidate,
  fetchedAt: string,
  claimUrl = input.sourceUrl,
  warnings?: Set<string>,
) {
  const r = candidate.parse(input);
  return transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify([source, r.seriesId]),
    ]);
    let series: { id: string; publisher_id: string } | undefined;
    if (
      source === "seven-seas" &&
      r.format === "digital" &&
      r.number &&
      r.seriesId !== r.productId &&
      /\[ebook\]$/i.test(r.title)
    ) {
      // The earlier parser stored each numbered ebook under its product path.
      // Reuse that release until its series-level follows and links can be reconciled.
      series = (
        await c.query(
          `SELECT s.id,s.publisher_id FROM publication_series s
           JOIN editions e ON e.series_id=s.id
           JOIN releases b ON b.edition_id=e.id
           WHERE s.source=$1 AND s.source_id=$2 AND e.format='digital' AND e.label=$3
             AND b.source=$1 AND b.source_id=$2`,
          [source, r.productId, r.edition],
        )
      ).rows[0];
      if (series)
        warnings?.add(
          "Review legacy Seven Seas ebook series for " + r.productId,
        );
    }
    series ??= (
      await c.query(
        "SELECT id,publisher_id FROM publication_series WHERE source=$1 AND source_id=$2",
        [source, r.seriesId],
      )
    ).rows[0];
    const publisher = (
      await c.query(
        "INSERT INTO publishers(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET name=excluded.name RETURNING id",
        [r.publisher],
      )
    ).rows[0];
    if (!series) {
      const work = (
        await c.query("INSERT INTO works(title) VALUES($1) RETURNING id", [
          r.series,
        ])
      ).rows[0];
      series = (
        await c.query<{ id: string; publisher_id: string }>(
          "INSERT INTO publication_series(work_id,publisher_id,title,language,market,source,source_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,publisher_id",
          [
            work.id,
            publisher.id,
            r.series,
            r.language,
            r.market,
            source,
            r.seriesId,
          ],
        )
      ).rows[0];
    } else if (series.publisher_id !== publisher.id) {
      throw Error("Publisher identity conflict");
    }
    const edition = (
      await c.query(
        "INSERT INTO editions(series_id,format,label) VALUES($1,$2,$3) ON CONFLICT(series_id,format,label) DO UPDATE SET label=excluded.label RETURNING id",
        [series.id, r.format, r.edition],
      )
    ).rows[0];
    const prev = (
      await c.query(
        `SELECT *, last_seen < $6 AND NOT (
           publication_period(release_date,precision) && publication_period($4,$5)
         ) AS newer_disjoint_period
         FROM releases WHERE edition_id=$1 AND source=$2 AND source_id=$3 FOR UPDATE`,
        [edition.id, source, r.productId, r.date, r.precision, fetchedAt],
      )
    ).rows[0];
    if (prev && new Date(fetchedAt) < new Date(prev.last_seen))
      return prev.id as string;
    const previousIsbn = prev?.isbn13 ? isbn.safeParse(prev.isbn13).data : null;
    if (prev) {
      const conflicts = [
        { field: "isbn", canonical: previousIsbn, observed: r.isbn },
        { field: "number", canonical: prev.number_label, observed: r.number },
      ].filter(
        (item) =>
          item.canonical && item.observed && item.canonical !== item.observed,
      );
      if (conflicts.length) {
        for (const item of conflicts)
          await c.query(
            "INSERT INTO release_identity_conflicts(release_id,field,canonical_value,observed_value,source_url,observed_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(release_id,field,canonical_value,observed_value,source_url) DO UPDATE SET observed_at=greatest(release_identity_conflicts.observed_at,excluded.observed_at)",
            [
              prev.id,
              item.field,
              item.canonical,
              item.observed,
              claimUrl,
              fetchedAt,
            ],
          );
        await saveClaims(c, prev.id, r, source, version, fetchedAt, claimUrl);
        return prev.id as string;
      }
    }
    const ranks = { day: 3, month: 2, year: 1 };
    const publicationKind = (kind: string) =>
      kind === "publication" || kind === "on-sale";
    const publication = publicationKind(r.dateKind);
    const wasPublication = prev && publicationKind(prev.date_kind);
    const downgradeKind = wasPublication && !publication;
    const comparable =
      prev?.date_kind === r.dateKind || (wasPublication && publication);
    const useDate =
      r.date &&
      r.precision &&
      !downgradeKind &&
      (!prev?.precision ||
        (publication && !wasPublication) ||
        (comparable &&
          (ranks[r.precision] >= ranks[prev.precision as keyof typeof ranks] ||
            (publication && prev.newer_disjoint_period))));
    const date = useDate ? r.date : (prev?.release_date ?? null);
    const values = [
      edition.id,
      source,
      r.productId,
      r.title,
      r.number,
      previousIsbn ?? r.isbn,
      date,
      useDate ? r.precision : prev?.precision,
      useDate ? r.dateKind : (prev?.date_kind ?? r.dateKind),
      downgradeKind ? prev.status : r.status,
      r.sourceUrl,
      r.coverUrl,
      r.description,
      fetchedAt,
    ];
    const release = (
      await c.query(
        `INSERT INTO releases(edition_id,source,source_id,title,number_label,isbn13,release_date,precision,date_kind,status,source_url,cover_url,description,last_seen)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(edition_id,source,source_id) DO UPDATE SET
 title=excluded.title,number_label=coalesce(excluded.number_label,releases.number_label),isbn13=excluded.isbn13, release_date=excluded.release_date,precision=excluded.precision,date_kind=excluded.date_kind,
 status=CASE WHEN excluded.status='unknown' THEN releases.status ELSE excluded.status END,source_url=coalesce(excluded.source_url,releases.source_url),cover_url=coalesce(excluded.cover_url,releases.cover_url),description=coalesce(excluded.description,releases.description),last_seen=excluded.last_seen RETURNING id`,
        values,
      )
    ).rows[0];
    if (
      prev?.release_date &&
      useDate &&
      (date !== prev.release_date || prev.precision !== r.precision)
    )
      await c.query(
        "INSERT INTO release_date_changes(release_id,previous_date,new_date,observed_at,previous_precision,new_precision) VALUES($1,$2,$3,$4,$5,$6)",
        [
          release.id,
          prev.release_date,
          date,
          fetchedAt,
          prev.precision,
          r.precision,
        ],
      );
    await saveClaims(c, release.id, r, source, version, fetchedAt, claimUrl);
    return release.id as string;
  });
}
export async function dashboard() {
  return (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM catalog_series) series,(SELECT count(*)::int FROM catalog_releases) releases,(SELECT count(*)::int FROM follows) followed,(SELECT count(*)::int FROM manual_tracking WHERE status='owned') owned,(SELECT count(*)::int FROM catalog_releases WHERE release_date BETWEEN CURRENT_DATE AND CURRENT_DATE+30 AND precision='day' AND publication_event(date_kind,status)) upcoming`,
    )
  ).rows[0];
}
