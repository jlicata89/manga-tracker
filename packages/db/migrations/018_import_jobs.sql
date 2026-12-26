-- A job owns one version of an inbox file. The durable COMMITTING row is the
-- publication intent. No request or queue message supplies a filesystem path.
CREATE TABLE import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid NOT NULL REFERENCES library_files,
  source_root text NOT NULL,
  relative_path text NOT NULL,
  source_sha256 text CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL,
  mtime_ns bigint NOT NULL,
  scan_id uuid NOT NULL REFERENCES scan_jobs,
  observations integer NOT NULL DEFAULT 1 CHECK (observations >= 0),
  stable_since timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'DISCOVERED' CHECK (state IN (
    'DISCOVERED','STABILIZING','VALIDATING','EXTRACTING','MATCHING',
    'AUTO_APPROVED','NEEDS_REVIEW','QUARANTINED','STAGING','WRITING_METADATA',
    'VERIFYING','COMMITTING','IMPORTED','FAILED_RETRYABLE','FAILED_PERMANENT','CANCELLED')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  release_id uuid REFERENCES releases,
  target_root text,
  root_identity text,
  stage_id uuid,
  destination_name text,
  output_sha256 text CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_json jsonb NOT NULL DEFAULT '{}',
  error_code text,
  retry_state text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state NOT IN ('COMMITTING','IMPORTED') OR
    (target_root IS NOT NULL AND root_identity IS NOT NULL AND destination_name IS NOT NULL
     AND release_id IS NOT NULL AND output_sha256 IS NOT NULL AND source_sha256 IS NOT NULL))
);
CREATE INDEX import_file_history ON import_jobs(file_id, created_at DESC);
CREATE INDEX import_queue ON import_jobs(state,updated_at);
CREATE INDEX import_release ON import_jobs(release_id) WHERE release_id IS NOT NULL;
-- Protect simultaneous approvals. Even a lost worker connection cannot
-- authorize a second destination while the first commit is uncertain.
CREATE UNIQUE INDEX import_active_file ON import_jobs(file_id)
  WHERE state NOT IN ('CANCELLED','IMPORTED','FAILED_PERMANENT','QUARANTINED');
CREATE UNIQUE INDEX import_reserved_name ON import_jobs(root_identity, destination_name)
  WHERE state IN ('AUTO_APPROVED','STAGING','WRITING_METADATA','VERIFYING','COMMITTING')
     OR retry_state = 'COMMITTING';

CREATE TABLE import_action_keys (
  idempotency_key text PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  request_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
