-- Older imports recorded conflicts without advancing the release's observation time.
UPDATE releases AS r
SET last_seen = c.latest
FROM (
  SELECT release_id, max(observed_at) AS latest
  FROM release_identity_conflicts
  GROUP BY release_id
) AS c
WHERE r.id = c.release_id AND r.last_seen < c.latest;
