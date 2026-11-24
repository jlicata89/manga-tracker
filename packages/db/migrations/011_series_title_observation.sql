ALTER TABLE publication_series ADD COLUMN title_observed_at timestamptz;

-- Existing series kept their initial title. Use its recorded observations as
-- the lower bound so a later corrected title can still be applied on replay.
UPDATE publication_series s
SET title_observed_at=(
  SELECT max(m.fetched_at) FROM editions e JOIN releases r ON r.edition_id=e.id
    JOIN metadata_claims m ON m.release_id=r.id
  WHERE e.series_id=s.id AND m.field='series' AND m.value=to_jsonb(s.title)
);
