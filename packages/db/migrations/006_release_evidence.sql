CREATE TABLE release_identity_conflicts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 release_id uuid NOT NULL REFERENCES releases,
 field text NOT NULL,
 canonical_value text NOT NULL,
 observed_value text NOT NULL,
 source_url text,
 observed_at timestamptz NOT NULL,
 UNIQUE NULLS NOT DISTINCT(release_id,field,canonical_value,observed_value,source_url)
);
ALTER TABLE release_date_changes ADD COLUMN previous_precision text;
ALTER TABLE release_date_changes ADD COLUMN new_precision text;

CREATE FUNCTION publication_event(kind text, state text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT kind IN ('publication','on-sale') AND state IN ('announced','scheduled','released')
$$;

CREATE FUNCTION publication_period(observed date, p text) RETURNS daterange
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT CASE p
 WHEN 'day' THEN daterange(observed, observed + 1, '[)')
 WHEN 'month' THEN daterange(date_trunc('month',observed::timestamp)::date,
     (date_trunc('month',observed::timestamp)+interval '1 month')::date,'[)')
 WHEN 'year' THEN daterange(date_trunc('year',observed::timestamp)::date,
     (date_trunc('year',observed::timestamp)+interval '1 year')::date,'[)')
 END
$$;

CREATE FUNCTION catalog_search_key(input text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT trim(regexp_replace(regexp_replace(lower(normalize(input,NFKD)), U&'[\0300-\036F]', '', 'g'), '[^[:alnum:]]+', ' ', 'g'))
$$;
CREATE FUNCTION matches_title(title text, query text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT NOT EXISTS(SELECT 1 FROM regexp_split_to_table(catalog_search_key(query),' +') AS token
                   WHERE strpos(catalog_search_key(title),token)=0)
$$;
