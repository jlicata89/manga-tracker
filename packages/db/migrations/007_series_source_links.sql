CREATE TABLE series_source_links (
 series_id uuid NOT NULL REFERENCES publication_series,
 provider text NOT NULL,
 external_id text NOT NULL,
 title text NOT NULL,
 source_url text NOT NULL,
 selected_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (series_id,provider)
);
