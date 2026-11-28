-- 012 copied last_seen even when the observation was a rejected identity claim.
-- A repeated conflict may have advanced observed_at since that backfill. Its
-- original field, value and citation can still identify the rejected evidence.
UPDATE releases r SET classification_seen=NULL
WHERE r.source='seven-seas' AND EXISTS (
  SELECT 1 FROM release_identity_conflicts c WHERE c.release_id=r.id AND (
    c.observed_at=r.classification_seen OR EXISTS (
      SELECT 1 FROM metadata_claims m WHERE m.release_id=r.id AND m.fetched_at=r.classification_seen
        AND m.field=c.field AND m.value=to_jsonb(c.observed_value)
        AND m.source_url IS NOT DISTINCT FROM c.source_url
    )
  )
);

CREATE FUNCTION catalog_release_is_excluded(r releases, edition_format text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT (r.source='seven-seas' AND r.title ~* '\((light novel|novel|audiobook)\)') OR EXISTS (
    SELECT 1 FROM publisher_listing_issues i
    WHERE i.source=r.source AND i.product_id=r.source_id AND i.format=edition_format
      AND i.issue='exclusion' AND (r.classification_seen IS NULL OR i.last_seen >= r.classification_seen)
  )
$$;

CREATE OR REPLACE VIEW catalog_releases AS
SELECT r.id,r.edition_id,r.source,r.source_id,r.title,r.number_label,r.isbn13,
       r.release_date,r.precision,r.date_kind,r.status,r.source_url,r.cover_url,
       r.description,r.first_seen,r.last_seen
FROM releases r JOIN editions e ON e.id=r.edition_id
WHERE NOT catalog_release_is_excluded(r,e.format);
