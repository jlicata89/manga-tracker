-- A rejected observation can advance last_seen without affirming classification.
ALTER TABLE releases ADD COLUMN classification_seen timestamptz;
UPDATE releases SET classification_seen=last_seen;

-- Evidence can precede discovery of a catalog release. Keep it by source product
-- and format, including when there is no release to attach a claim to yet.
CREATE TABLE publisher_listing_issues (
  source text NOT NULL, product_id text NOT NULL, format text NOT NULL,
  issue text NOT NULL CHECK (issue IN ('contradiction', 'exclusion')),
  source_url text NOT NULL, parser_version text NOT NULL,
  observation jsonb NOT NULL, observation_hash bytea NOT NULL,
  first_seen timestamptz NOT NULL, last_seen timestamptz NOT NULL,
  PRIMARY KEY (source, product_id, format, issue, source_url, parser_version, observation_hash)
);
CREATE INDEX listing_exclusions ON publisher_listing_issues(source, product_id, format, last_seen DESC)
  WHERE issue='exclusion';

CREATE OR REPLACE VIEW catalog_releases AS
SELECT r.id,r.edition_id,r.source,r.source_id,r.title,r.number_label,r.isbn13,
       r.release_date,r.precision,r.date_kind,r.status,r.source_url,r.cover_url,
       r.description,r.first_seen,r.last_seen
FROM releases r JOIN editions e ON e.id=r.edition_id
WHERE (r.source <> 'seven-seas' OR r.title !~* '\((light novel|novel|audiobook)\)')
  AND NOT EXISTS (
    SELECT 1 FROM publisher_listing_issues i
    WHERE i.source=r.source AND i.product_id=r.source_id AND i.format=e.format
      AND i.issue='exclusion' AND i.last_seen >= coalesce(r.classification_seen,r.last_seen)
  );
