-- MANGA-004: read-only library scanner. Additive only: no existing table is changed. File presence is tracked here and
-- never touches manual_tracking, so manual ownership stays independent of what the scanner finds on disk.
CREATE TABLE library_roots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL UNIQUE CHECK (length(label) BETWEEN 1 AND 100),
  path text NOT NULL UNIQUE,
  kind text NOT NULL DEFAULT 'library' CHECK (kind IN ('library', 'inbox')),
  enabled boolean NOT NULL DEFAULT true,
  missing_grace interval NOT NULL DEFAULT interval '24 hours' CHECK (missing_grace >= interval '0'),
  excluded_names text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_completed_scan_at timestamptz,
  last_unavailable_at timestamptz
);

CREATE TABLE scan_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  root_id uuid NOT NULL REFERENCES library_roots,
  mode text NOT NULL CHECK (mode IN ('incremental', 'full', 'dry-run')),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'root-unavailable', 'failed')),
  -- The current owner of a running scan. Every write of a running scan is fenced on it, so a scan taken over after
  -- it stopped responding cannot keep writing.
  lease uuid,
  checkpoint jsonb NOT NULL DEFAULT '{}',
  counters jsonb NOT NULL DEFAULT '{}',
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
-- One running scan per root; an interrupted scan is resumed from its checkpoint rather than started again.
CREATE UNIQUE INDEX scan_jobs_one_running ON scan_jobs (root_id) WHERE status = 'running';
CREATE INDEX scan_jobs_recent ON scan_jobs (root_id, started_at DESC);

CREATE TABLE library_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  root_id uuid NOT NULL REFERENCES library_roots,
  relative_path text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  mtime_ns bigint NOT NULL,
  file_id text,
  sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  archive_status text NOT NULL CHECK (archive_status IN ('valid', 'corrupt', 'unreadable')),
  page_count integer CHECK (page_count >= 0),
  problems jsonb NOT NULL DEFAULT '[]',
  comicinfo jsonb,
  path_evidence jsonb NOT NULL DEFAULT '{}',
  inspector_version integer NOT NULL,
  first_seen_scan_id uuid NOT NULL REFERENCES scan_jobs,
  last_seen_scan_id uuid NOT NULL REFERENCES scan_jobs,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  inspected_at timestamptz NOT NULL DEFAULT now(),
  unseen_since timestamptz,
  missing_since timestamptz,
  -- False until a completed, not-held scan has decided whether the row is a new file or a moved one.
  reconciled boolean NOT NULL DEFAULT false,
  UNIQUE (root_id, relative_path)
);
CREATE INDEX library_files_sha256 ON library_files (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX library_files_file_id ON library_files (root_id, file_id) WHERE file_id IS NOT NULL;
CREATE INDEX library_files_seen ON library_files (root_id, last_seen_scan_id);
CREATE INDEX library_files_pending ON library_files (root_id) WHERE NOT reconciled;

-- Append-only history of what scans observed. Nothing here deletes or changes a file on disk.
CREATE TABLE library_file_events (
  id bigserial PRIMARY KEY,
  file_id uuid NOT NULL REFERENCES library_files,
  scan_id uuid NOT NULL REFERENCES scan_jobs,
  kind text NOT NULL CHECK (kind IN ('added', 'changed', 'moved', 'unseen', 'missing', 'restored')),
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX library_file_events_file ON library_file_events (file_id, id);
