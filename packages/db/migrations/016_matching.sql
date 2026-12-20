-- MANGA-008: matching, hard gates and calibration. Additive only: no existing table is changed. Nothing here writes a
-- file or changes manual ownership; a match is evidence and a review state, not an import.

-- Admin actions with before and after values (spec section 11).
CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  before_json jsonb,
  after_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_entity ON audit_events (entity_type, entity_id, id);

-- Calibration runs over labeled examples: the fitted model, its held-out evaluation and whether it demonstrates the
-- threshold. Kept for audit; a run is used only after an admin activates a demonstrated one.
CREATE TABLE calibration_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_version text NOT NULL,
  threshold numeric NOT NULL,
  split jsonb NOT NULL,
  model jsonb,
  evaluation jsonb,
  demonstrated boolean NOT NULL,
  reasons jsonb NOT NULL DEFAULT '[]',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT demonstrated OR model IS NOT NULL)
);

-- One row of matching settings. The threshold defaults to 0.95; lowering it is an audited admin action with warnings.
-- The exact-ISBN rule is off until the owner enables it.
CREATE TABLE matching_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  threshold numeric NOT NULL DEFAULT 0.95 CHECK (threshold > 0.5 AND threshold <= 1),
  exact_isbn_rule boolean NOT NULL DEFAULT false,
  active_calibration_id uuid REFERENCES calibration_runs,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO matching_settings DEFAULT VALUES;

-- The latest matching result of each file: candidates, scores, evidence, gates and explanation. `revision` is the
-- token a selection must quote, and `evidence_fingerprint` hashes the file's bytes and metadata, its locks and the
-- catalog evidence of its candidates: a decision is refused when either no longer matches what was reviewed.
-- `file_sha256` is the content the match was computed on: when the file's bytes change, the stored status reads as
-- needs-review until the file is matched again. `included_release_ids` are releases the reviewer added by manual
-- search; a decision may name only a candidate of the stored match.
-- Only reconciled scanner rows are matched (the scanner deletes unreconciled rows when it settles a move).
CREATE TABLE file_matches (
  file_id uuid PRIMARY KEY REFERENCES library_files,
  status text NOT NULL CHECK (status IN ('needs-review', 'auto-approved', 'approved')),
  decision text NOT NULL CHECK (decision IN ('AUTO_APPROVED', 'NEEDS_REVIEW')),
  rule text CHECK (rule IN ('calibrated', 'exact-isbn')),
  release_id uuid REFERENCES releases,
  raw_score numeric,
  calibrated_confidence numeric CHECK (calibrated_confidence BETWEEN 0 AND 1),
  policy_version text NOT NULL,
  calibration_id uuid REFERENCES calibration_runs,
  result jsonb NOT NULL,
  evidence_fingerprint text NOT NULL CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  file_sha256 text CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  included_release_ids uuid[] NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1,
  matched_at timestamptz NOT NULL DEFAULT now(),
  CHECK (decision <> 'AUTO_APPROVED' OR (rule IS NOT NULL AND release_id IS NOT NULL))
);
CREATE INDEX file_matches_review ON file_matches (status, matched_at);

-- A user's choice of release for a file. It persists across catalog refreshes and rescans and is never replaced by
-- a recomputed match. It approves only the bytes it was made on (`file_sha256`): after the file's contents change it
-- is kept for the record but no longer approves the file.
CREATE TABLE file_match_selections (
  file_id uuid PRIMARY KEY REFERENCES library_files,
  release_id uuid NOT NULL REFERENCES releases,
  selected_by text NOT NULL,
  selected_at timestamptz NOT NULL DEFAULT now(),
  match_revision integer NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE INDEX file_match_selections_release ON file_match_selections (release_id);

-- Every idempotency key ever used for a selection, kept after the selection changes: a retry with the same key
-- replays, and a key is never accepted for a different request.
CREATE TABLE match_idempotency_keys (
  idempotency_key text PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  file_id uuid NOT NULL REFERENCES library_files,
  release_id uuid NOT NULL REFERENCES releases,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- User field locks (spec section 11 field_overrides). For a library file a locked value replaces what the file's
-- ComicInfo, name and directories say; rescans and catalog refreshes never change it.
CREATE TABLE field_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type text NOT NULL CHECK (entity_type IN ('library_file')),
  entity_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('series', 'number', 'isbn', 'publisher', 'language', 'edition', 'format')),
  value_json jsonb NOT NULL,
  locked boolean NOT NULL DEFAULT true,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, field)
);

-- Approved mappings from a file title to a series, for future similar files ("approval is persisted as a mapping").
CREATE TABLE series_mappings (
  title_key text PRIMARY KEY CHECK (length(title_key) BETWEEN 1 AND 500),
  series_id uuid NOT NULL REFERENCES publication_series,
  file_id uuid REFERENCES library_files,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Labeled review outcomes for calibration, one per file and scoring policy: the selected release (at most one, so a
-- corrected selection replaces the earlier approval), rejected releases, the matcher's own raw-ranked candidates
-- (never a release the reviewer supplied) with the features the scorer produced when the file was last decided, and
-- whether the top candidate passed the identity gates. `file_sha256` is the content the outcomes were reviewed on:
-- after the file's bytes change, the next decision starts a new record, so no outcome carries over to other contents.
CREATE TABLE match_labels (
  file_id uuid NOT NULL REFERENCES library_files,
  policy_version text NOT NULL,
  selected_release_id uuid REFERENCES releases,
  rejected_release_ids uuid[] NOT NULL DEFAULT '{}',
  candidates jsonb NOT NULL CHECK (jsonb_typeof(candidates) = 'array'),
  identity_gates_passed boolean NOT NULL,
  groups text[] NOT NULL DEFAULT '{}',
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, policy_version),
  CHECK (selected_release_id IS NULL OR NOT (selected_release_id = ANY (rejected_release_ids)))
);
