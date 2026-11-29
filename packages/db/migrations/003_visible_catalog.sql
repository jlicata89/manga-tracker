-- Preserve earlier source observations and manual links when the publisher's
-- manga category conflicts with an explicit novel label on the same product.
CREATE VIEW catalog_releases AS
SELECT * FROM releases
WHERE source <> 'seven-seas' OR title !~* '\((light novel|novel|audiobook)\)';
CREATE VIEW catalog_series AS
SELECT s.* FROM publication_series s
WHERE EXISTS (SELECT 1 FROM editions e JOIN catalog_releases r ON r.edition_id=e.id WHERE e.series_id=s.id)
   OR EXISTS (SELECT 1 FROM follows f WHERE f.series_id=s.id);
