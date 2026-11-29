-- A work created behind a disputed first delivery has the placeholder title. Before this correction a later
-- unambiguous delivery renamed only its publication series. Repair a work only while it still has the
-- placeholder and every one of its series has an observed title other than the placeholder, all the same.
-- Running it again changes nothing.
UPDATE works w SET title=s.title
FROM (
  SELECT work_id, min(title) AS title FROM publication_series
  GROUP BY work_id
  HAVING bool_and(title_observed_at IS NOT NULL AND title <> 'Series title pending')
     AND count(DISTINCT title) = 1
) s
WHERE w.id = s.work_id AND w.title = 'Series title pending';
