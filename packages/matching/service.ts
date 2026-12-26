// Matching on PostgreSQL: candidate retrieval, stored results, manual selections, field locks, labels, settings and
// calibration runs. It writes only the matching tables and audit_events: never a file, a catalog release or manual
// ownership.
import { createHash } from "node:crypto";
import type pg from "pg";
import { pool, transaction } from "../db/index.ts";
import { sources } from "../providers/publishers.ts";
import {
  calibrate,
  calibrationFeatures,
  type CalibrationModel,
  type CalibrationRun,
  type LabeledFile,
} from "./calibration.ts";
import {
  DEFAULT_THRESHOLD,
  IDENTITY_GATES,
  matchFile,
  type MatchContext,
  type MatchResult,
  type RankedCandidate,
} from "./decide.ts";
import {
  fileEvidence,
  LOCKABLE_FIELDS,
  type FieldLocks,
  type FileEvidence,
  type LockableField,
  type ScannedFile,
} from "./evidence.ts";
import { titleKey } from "./normalize.ts";
import {
  candidateEditionTypes,
  SCORING_POLICY,
  type CatalogCandidate,
} from "./score.ts";

export const ACTOR = "admin";
/** Publisher adapters whose releases count as authoritative identity evidence. Manual and fixture data do not. */
export const AUTHORITATIVE_SOURCES: ReadonlySet<string> = new Set(
  sources.map((s) => s.id),
);
const MAX_SERIES = 50;
const MAX_RELEASES = 400;
/** Releases a reviewer may add to a match by manual search, per request. */
export const MAX_INCLUDED_RELEASES = 20;

export class MatchingError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Db = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------------------

export interface MatchingSettings {
  threshold: number;
  defaultThreshold: number;
  exactIsbnRule: boolean;
  activeCalibration: {
    id: string;
    threshold: number;
    policyVersion: string;
    createdAt: string;
  } | null;
  warnings: string[];
}

async function settingsRow(db: Db, lock = false) {
  const { rows } = await db.query(
    `SELECT s.threshold::float8 AS threshold, s.exact_isbn_rule, s.active_calibration_id,
            c.model, c.threshold::float8 AS calibration_threshold, c.policy_version, c.demonstrated, c.created_at
     FROM matching_settings s LEFT JOIN calibration_runs c ON c.id = s.active_calibration_id
     ${lock ? "FOR UPDATE OF s" : ""}`,
  );
  return rows[0] as {
    threshold: number;
    exact_isbn_rule: boolean;
    active_calibration_id: string | null;
    model: CalibrationModel | null;
    calibration_threshold: number | null;
    policy_version: string | null;
    demonstrated: boolean | null;
    created_at: Date | null;
  };
}

function settingsWarnings(threshold: number, exactIsbnRule: boolean) {
  const warnings: string[] = [];
  if (threshold < DEFAULT_THRESHOLD)
    warnings.push(
      `The threshold ${threshold} is below the default ${DEFAULT_THRESHOLD}. More files would be approved automatically, and more of them wrongly.`,
    );
  if (exactIsbnRule)
    warnings.push(
      "The exact-ISBN rule is enabled: a file whose single valid ISBN identifies one publisher release may be approved without calibration.",
    );
  return warnings;
}

/** The calibration model in use: the active run, only if demonstrated, for this scoring policy and this threshold. */
function usableModel(row: Awaited<ReturnType<typeof settingsRow>>) {
  return row.model &&
    row.demonstrated &&
    row.policy_version === SCORING_POLICY.version &&
    row.calibration_threshold === row.threshold
    ? row.model
    : null;
}

export async function getSettings(db: Db = pool): Promise<MatchingSettings> {
  const row = await settingsRow(db);
  return {
    threshold: row.threshold,
    defaultThreshold: DEFAULT_THRESHOLD,
    exactIsbnRule: row.exact_isbn_rule,
    activeCalibration:
      row.active_calibration_id && usableModel(row)
        ? {
            id: row.active_calibration_id,
            threshold: row.calibration_threshold!,
            policyVersion: row.policy_version!,
            createdAt: row.created_at!.toISOString(),
          }
        : null,
    warnings: settingsWarnings(row.threshold, row.exact_isbn_rule),
  };
}

export interface SettingsChange {
  threshold?: number;
  /** Required, with a reason, to set a threshold lower than the current one or lower than 0.95. */
  confirmLowerThreshold?: boolean;
  exactIsbnRule?: boolean;
  /** Required, with a reason, to enable the exact-ISBN rule: the owner's explicit approval. */
  confirmExactIsbnRule?: boolean;
  reason?: string;
}

export async function updateSettings(change: SettingsChange, actor = ACTOR) {
  return transaction(async (c) => {
    const before = await settingsRow(c, true);
    const threshold = change.threshold ?? before.threshold;
    const exactIsbnRule = change.exactIsbnRule ?? before.exact_isbn_rule;
    const reason = change.reason?.trim() ?? "";
    const lowering =
      threshold < before.threshold ||
      (threshold < DEFAULT_THRESHOLD && threshold !== before.threshold);
    if (lowering && (!change.confirmLowerThreshold || reason.length < 10))
      throw new MatchingError(
        409,
        "confirmation_required",
        `Lowering the threshold to ${threshold} lets more matches be approved automatically and raises the false-acceptance rate. Repeat with confirmLowerThreshold and a reason of at least 10 characters.`,
      );
    const enabling = exactIsbnRule && !before.exact_isbn_rule;
    if (enabling && (!change.confirmExactIsbnRule || reason.length < 10))
      throw new MatchingError(
        409,
        "confirmation_required",
        "Enabling the exact-ISBN rule requires the owner's approval. Repeat with confirmExactIsbnRule and a reason of at least 10 characters.",
      );
    const warnings = settingsWarnings(threshold, exactIsbnRule);
    // A calibration is evaluated at one threshold; a different threshold needs its own demonstration.
    let activeCalibration = before.active_calibration_id;
    if (activeCalibration && before.calibration_threshold !== threshold) {
      activeCalibration = null;
      warnings.push(
        "The active calibration was evaluated at another threshold and has been deactivated. Run and activate a calibration at the new threshold.",
      );
    }
    await c.query(
      `UPDATE matching_settings SET threshold = $1, exact_isbn_rule = $2, active_calibration_id = $3,
         updated_by = $4, updated_at = now()`,
      [threshold, exactIsbnRule, activeCalibration, actor],
    );
    await audit(
      c,
      actor,
      "matching.settings.update",
      "matching_settings",
      null,
      {
        threshold: before.threshold,
        exactIsbnRule: before.exact_isbn_rule,
        activeCalibrationId: before.active_calibration_id,
      },
      {
        threshold,
        exactIsbnRule,
        activeCalibrationId: activeCalibration,
        reason: reason || null,
        warnings,
      },
    );
    return { ...(await getSettings(c)), warnings };
  });
}

async function audit(
  db: Db,
  actor: string,
  action: string,
  entityType: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
) {
  await db.query(
    `INSERT INTO audit_events(actor, action, entity_type, entity_id, before_json, after_json)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      actor,
      action,
      entityType,
      entityId,
      JSON.stringify(before ?? null),
      JSON.stringify(after ?? null),
    ],
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Evidence and candidates
// ---------------------------------------------------------------------------------------------------------------------

interface FileRow extends ScannedFile {
  size_bytes: string;
  mtime_ns: string;
  inspector_version: number;
  reconciled: boolean;
}

/**
 * Loads a scanner row for matching. Only reconciled rows are matched: the scanner deletes an unreconciled row when it
 * settles a move into an older row, and matching state must not pin one. `share` holds the row FOR SHARE until the
 * transaction ends, so the scanner cannot rewrite it while matching state is written.
 */
async function loadFile(db: Db, fileId: string, share = false) {
  const { rows } = await db.query(
    `SELECT id, relative_path, size_bytes::text, mtime_ns::text, sha256, archive_status, comicinfo, path_evidence,
            inspector_version, unseen_since, missing_since, reconciled
     FROM library_files WHERE id = $1 ${share ? "FOR SHARE" : ""}`,
    [fileId],
  );
  if (!rows.length)
    throw new MatchingError(
      404,
      "file_not_found",
      "No library file has this id",
    );
  const row = rows[0] as FileRow;
  if (!row.reconciled)
    throw new MatchingError(
      409,
      "file_not_reconciled",
      "A scan has not yet decided whether this file is new or moved; match it after the next completed scan",
    );
  return row;
}

async function loadLocks(db: Db, fileId: string): Promise<FieldLocks> {
  const { rows } = await db.query(
    `SELECT field, value_json FROM field_overrides
     WHERE entity_type = 'library_file' AND entity_id = $1 AND locked ORDER BY field`,
    [fileId],
  );
  return Object.fromEntries(rows.map((r) => [r.field, String(r.value_json)]));
}

function searchTokens(e: FileEvidence) {
  const tokens = new Set<string>();
  for (const t of e.titles)
    for (const token of titleKey(t.value).split(" "))
      if (
        token.length >= 2 &&
        !["the", "a", "an", "of", "vol", "volume"].includes(token)
      )
        tokens.add(token);
  return [...tokens].slice(0, 20);
}

const CANDIDATE_COLUMNS = `
  r.id AS release_id, r.title, r.number_label, r.isbn13, r.release_date, r.status, r.source, r.source_url,
  e.format, e.label AS edition_label, s.id AS series_id, s.title AS series_title, s.language, p.name AS publisher,
  w.title AS work_title,
  ARRAY(SELECT a.title FROM work_aliases a WHERE a.work_id = s.work_id ORDER BY a.title) AS aliases,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('field', c.field, 'canonical', c.canonical_value,
                     'observed', c.observed_value, 'sourceUrl', c.source_url) ORDER BY c.observed_at, c.id)
            FROM release_identity_conflicts c WHERE c.release_id = r.id), '[]') AS identity_conflicts,
  s.source_id AS series_key,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('url', i.source_url, 'data',
              CASE WHEN r.classification_seen IS NULL OR i.last_seen >= r.classification_seen
                THEN i.observation
                ELSE (
                  -- A later clean listing may omit a volume number or ISBN. Absence cannot
                  -- settle that dispute. Require the accepted observation to supply the field.
                  SELECT coalesce(jsonb_object_agg(f.name, i.observation -> f.name), '{}')
                  FROM (VALUES ('isbn',r.isbn13), ('number',r.number_label)) f(name,canonical)
                  WHERE NOT EXISTS (
                    SELECT 1 FROM metadata_claims m WHERE m.release_id = r.id AND m.field = f.name
                      AND m.fetched_at = r.classification_seen AND m.value = to_jsonb(f.canonical)
                  )
                ) END))
            FROM publisher_listing_issues i
            WHERE i.source = r.source AND i.product_id = r.source_id AND i.format = e.format
              AND i.issue = 'contradiction'), '[]') AS disputes,
  (SELECT count(*)::int FROM releases o WHERE o.isbn13 = r.isbn13 AND o.id <> r.id) AS isbn_shared_with`;

const CANDIDATE_FROM = `
  FROM releases r JOIN editions e ON e.id = r.edition_id JOIN publication_series s ON s.id = e.series_id
  JOIN publishers p ON p.id = s.publisher_id JOIN works w ON w.id = s.work_id`;

interface CandidateRow {
  release_id: string;
  title: string;
  number_label: string | null;
  isbn13: string | null;
  release_date: string | null;
  status: string;
  source: string;
  source_url: string | null;
  format: CatalogCandidate["format"];
  edition_label: string;
  series_id: string;
  series_title: string;
  language: string;
  publisher: string;
  work_title: string;
  aliases: string[];
  identity_conflicts: CatalogCandidate["identityConflicts"];
  series_key: string;
  disputes: { url: string; data: Record<string, unknown> }[];
  isbn_shared_with: number;
}

// A contradictory page never updates the canonical release. Include its unresolved identity
// evidence in scoring and the review fingerprint until a newer clean listing supersedes it.
function listingConflicts(row: CandidateRow) {
  const conflicts: CatalogCandidate["identityConflicts"] = [];
  if (!row.disputes.length) return conflicts;
  const fields = {
    isbn: row.isbn13,
    number: row.number_label,
    seriesId: row.series_key,
    publisher: row.publisher,
    edition: row.edition_label,
    classification: "Manga",
  };
  for (const [field, canonical] of Object.entries(fields)) {
    // Stabilize both multiplicity and order across parser upgrades and repeated deliveries.
    const distinct = new Map<string, { observed: string; url: string }>();
    for (const { url, data } of row.disputes) {
      const observed = data[field];
      if (typeof observed === "string" && observed)
        distinct.set(JSON.stringify([url, observed]), { observed, url });
    }
    const observations = [...distinct.keys()]
      .sort()
      .map((key) => distinct.get(key)!);
    // Missing data alone does not contradict anything. Two different values do.
    if (!canonical && new Set(observations.map((o) => o.observed)).size < 2)
      continue;
    for (const { observed, url } of observations) {
      if (observed !== canonical)
        conflicts.push({
          field,
          canonical: canonical ?? "unconfirmed",
          observed,
          sourceUrl: url,
        });
    }
  }
  return conflicts;
}

function toCandidate(
  row: CandidateRow,
  mappedSeries: Set<string>,
): CatalogCandidate {
  return {
    releaseId: row.release_id,
    title: row.title,
    numberLabel: row.number_label,
    isbn13: row.isbn13,
    releaseDate: row.release_date,
    status: row.status,
    source: row.source,
    sourceUrl: row.source_url,
    format: row.format,
    editionLabel: row.edition_label,
    seriesId: row.series_id,
    seriesTitle: row.series_title,
    language: row.language,
    publisher: row.publisher,
    workTitle: row.work_title,
    aliases: row.aliases,
    mapped: mappedSeries.has(row.series_id),
    authoritative:
      AUTHORITATIVE_SOURCES.has(row.source) && row.source_url !== null,
    identityConflicts: [...row.identity_conflicts, ...listingConflicts(row)],
    isbnSharedWith: row.isbn_shared_with,
  };
}

/**
 * Catalog releases worth scoring:
 * - reserved, never cut by the cap: every release with one of the file's ISBNs, and the pinned releases (the file's
 *   selection and releases a reviewer added by manual search);
 * - capped at MAX_RELEASES, best series first: releases of the series whose titles, work titles or aliases share the
 *   most words with the file's titles, plus series of approved mappings.
 * Releases the catalog excludes (novels, conflicting classifications) are never candidates.
 *
 * `ignoreMappingsOf` leaves out the mappings that file's own selections created. With no pinned releases, that gives
 * the matcher's own candidate set for the file, free of anything its reviewer supplied (calibration labels use it).
 */
export async function findCandidates(
  db: Db,
  e: FileEvidence,
  pinnedReleaseIds: string[] = [],
  ignoreMappingsOf: string | null = null,
): Promise<CatalogCandidate[]> {
  const keys = e.titles.map((t) => titleKey(t.value)).filter(Boolean);
  const mapped = new Set<string>(
    (
      await db.query(
        `SELECT series_id FROM series_mappings
         WHERE title_key = ANY($1::text[]) AND ($2::uuid IS NULL OR file_id IS DISTINCT FROM $2::uuid)`,
        [keys, ignoreMappingsOf],
      )
    ).rows.map((r) => r.series_id),
  );
  const { rows } = await db.query<CandidateRow>(
    `WITH hits AS (
       SELECT s.id, (
         SELECT count(*) FROM unnest($1::text[]) t
         WHERE strpos(' ' || catalog_search_key(concat_ws(' ', s.title, w.title,
                 (SELECT string_agg(a.title, ' ') FROM work_aliases a WHERE a.work_id = s.work_id))) || ' ',
               ' ' || t || ' ') > 0
       ) + CASE WHEN s.id = ANY($3::uuid[]) THEN 1000 ELSE 0 END AS score
       FROM publication_series s JOIN works w ON w.id = s.work_id
     ), top_series AS (
       SELECT id, score FROM hits WHERE score > 0 ORDER BY score DESC, id LIMIT ${MAX_SERIES}
     ), titled AS (
       SELECT r.id FROM releases r JOIN editions e ON e.id = r.edition_id JOIN top_series t ON t.id = e.series_id
       WHERE NOT catalog_release_is_excluded(r, e.format)
       ORDER BY t.score DESC, r.id LIMIT ${MAX_RELEASES}
     ), wanted AS (
       SELECT id FROM titled
       UNION SELECT id FROM releases WHERE isbn13 = ANY($2::text[])
       UNION SELECT unnest($4::uuid[])
     )
     SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
     WHERE NOT catalog_release_is_excluded(r, e.format) AND r.id IN (SELECT id FROM wanted)
     ORDER BY r.id`,
    [
      searchTokens(e),
      e.isbns.map((i) => i.value),
      [...mapped],
      pinnedReleaseIds,
    ],
  );
  return rows.map((r) => toCandidate(r, mapped));
}

async function claimSources(db: Db, releaseIds: string[]) {
  const { rows } = await db.query(
    `SELECT release_id, array_agg(DISTINCT source_url ORDER BY source_url) AS urls
     FROM metadata_claims WHERE release_id = ANY($1::uuid[]) AND source_url IS NOT NULL GROUP BY release_id`,
    [releaseIds],
  );
  return new Map<string, string[]>(
    rows.map((r) => [r.release_id, r.urls.slice(0, 10)]),
  );
}

/**
 * A hash of what a reviewer sees: the file's bytes and metadata, its locks, and the catalog identity evidence of every
 * candidate, including releases the reviewer added by manual search. A decision recomputes the match with the stored
 * match's added releases, so its fingerprint equals the stored one only when none of this changed.
 */
function evidenceFingerprint(
  file: FileRow,
  locks: FieldLocks,
  candidates: CatalogCandidate[],
) {
  const catalog = [...candidates]
    .sort((a, b) => a.releaseId.localeCompare(b.releaseId))
    .map((c) => [
      c.releaseId,
      c.title,
      c.numberLabel,
      c.isbn13,
      c.releaseDate,
      c.status,
      c.source,
      c.sourceUrl,
      c.format,
      c.editionLabel,
      c.seriesId,
      c.seriesTitle,
      c.language,
      c.publisher,
      c.workTitle,
      c.aliases,
      c.mapped,
      c.identityConflicts,
      c.isbnSharedWith,
    ]);
  return createHash("sha256")
    .update(
      JSON.stringify({
        file: [
          file.relative_path,
          file.size_bytes,
          file.mtime_ns,
          file.sha256,
          file.archive_status,
          file.inspector_version,
          file.comicinfo,
          file.path_evidence,
          file.unseen_since !== null,
          file.missing_since !== null,
        ],
        locks: Object.entries(locks).sort(([a], [b]) => a.localeCompare(b)),
        catalog,
      }),
    )
    .digest("hex");
}

/**
 * Computes the match of one file. `included` are releases the reviewer added by manual search: they are scored and
 * shown like retrieved candidates, and become part of the evidence fingerprint.
 */
async function computeMatch(
  db: Db,
  fileId: string,
  included: string[] = [],
  share = false,
) {
  const file = await loadFile(db, fileId, share);
  const locks = await loadLocks(db, fileId);
  const evidence = fileEvidence(file, locks);
  const settings = await settingsRow(db);
  // A selected release is always scored, so its evidence stays visible even when retrieval would not find it.
  const selected = (await selectionOf(db, fileId))?.release_id;
  const candidates = await findCandidates(db, evidence, [
    ...new Set([...(selected ? [selected] : []), ...included]),
  ]);
  const byteDuplicates = file.sha256
    ? (
        await db.query(
          `SELECT count(*)::int AS n FROM library_files
           WHERE sha256 = $1 AND id <> $2 AND unseen_since IS NULL AND missing_since IS NULL`,
          [file.sha256, fileId],
        )
      ).rows[0].n
    : 0;
  // Other files approved for a release: a selection or automatic approval still bound to that file's current bytes.
  const held = new Map<string, number>(
    (
      await db.query(
        `SELECT release_id, count(*)::int AS n FROM (
           SELECT s.release_id, s.file_id FROM file_match_selections s
             JOIN library_files f ON f.id = s.file_id AND f.sha256 = s.file_sha256 WHERE s.file_id <> $1
           UNION SELECT m.release_id, m.file_id FROM file_matches m
             JOIN library_files f ON f.id = m.file_id AND f.sha256 = m.file_sha256
             WHERE m.status = 'auto-approved' AND m.file_id <> $1
         ) x WHERE release_id = ANY($2::uuid[]) GROUP BY release_id`,
        [fileId, candidates.map((c) => c.releaseId)],
      )
    ).rows.map((r) => [r.release_id, r.n]),
  );
  const model = usableModel(settings);
  const ctx: MatchContext = {
    threshold: settings.threshold,
    calibration: model,
    exactIsbnRuleEnabled: settings.exact_isbn_rule,
    byteDuplicates,
    heldBy: (id) => held.get(id) ?? 0,
    // Ordinary matching has no validated filesystem plan. Only the importer evaluates that gate.
    importPlan: null,
  };
  const result = matchFile(evidence, candidates, ctx);
  return {
    file,
    evidence,
    ctx,
    result,
    included: [...new Set(included)].sort(),
    calibrationId: model ? settings.active_calibration_id : null,
    locks,
    fingerprint: evidenceFingerprint(file, locks, candidates),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------------------------------

export interface MatchResponse {
  fileId: string;
  relativePath: string;
  status: "needs-review" | "auto-approved" | "approved";
  /**
   * True when the file's bytes changed after this match was computed. Its status is then needs-review whatever was
   * stored, until the file is matched again.
   */
  contentChanged: boolean;
  revision: number;
  matchedAt: string;
  decision: MatchResult["decision"];
  rule: MatchResult["rule"];
  policyVersion: string;
  threshold: number;
  calibrationId: string | null;
  explanation: string;
  reasons: string[];
  gates: MatchResult["gates"];
  candidates: ReturnType<typeof candidateView>[];
  conflicts: RankedCandidate["conflicts"];
  evidence: FileEvidence;
  /** Releases the reviewer added to this match by manual search; only these and retrieved candidates may be decided. */
  includedReleaseIds: string[];
  selection: {
    releaseId: string;
    selectedBy: string;
    selectedAt: string;
    /** False when the selection was made on other bytes than the file's current ones: it no longer approves the file. */
    current: boolean;
  } | null;
}

function candidateView(c: RankedCandidate, claimUrls: string[]) {
  const k = c.candidate;
  return {
    rank: c.rank,
    releaseId: k.releaseId,
    rawScore: c.rawScore,
    calibratedConfidence: c.calibratedConfidence,
    release: {
      title: k.title,
      number: k.numberLabel,
      isbn13: k.isbn13,
      seriesId: k.seriesId,
      series: k.seriesTitle,
      publisher: k.publisher,
      format: k.format,
      edition: k.editionLabel,
      language: k.language,
      releaseDate: k.releaseDate,
      status: k.status,
      source: k.source,
      authoritative: k.authoritative,
    },
    features: c.features,
    conflicts: c.conflicts,
    missingRate: c.missingRate,
    sourceUrls: [
      ...new Set(
        [
          k.sourceUrl,
          ...c.conflicts.map((x) => x.sourceUrl),
          ...claimUrls,
        ].filter((u): u is string => !!u),
      ),
    ],
  };
}

async function selectionOf(db: Db, fileId: string) {
  const { rows } = await db.query(
    "SELECT release_id, selected_by, selected_at, file_sha256 FROM file_match_selections WHERE file_id = $1",
    [fileId],
  );
  return rows[0] as
    | {
        release_id: string;
        selected_by: string;
        selected_at: Date;
        file_sha256: string;
      }
    | undefined;
}

/** A selection approves only the bytes it was made on. */
const selectionCurrent = (
  selection: Awaited<ReturnType<typeof selectionOf>>,
  sha256: string | null,
) => !!selection && sha256 !== null && selection.file_sha256 === sha256;

const selectionView = (
  selection: Awaited<ReturnType<typeof selectionOf>>,
  sha256: string | null,
) =>
  selection
    ? {
        releaseId: selection.release_id,
        selectedBy: selection.selected_by,
        selectedAt: selection.selected_at.toISOString(),
        current: selectionCurrent(selection, sha256),
      }
    : null;

async function store(
  db: Db,
  computed: Awaited<ReturnType<typeof computeMatch>>,
): Promise<MatchResponse> {
  const { file, evidence, result } = computed;
  const selection = await selectionOf(db, file.id);
  const current = selectionCurrent(selection, file.sha256);
  const top = result.candidates[0];
  const status = current
    ? "approved"
    : result.decision === "AUTO_APPROVED"
      ? "auto-approved"
      : "needs-review";
  const reasons = [...result.reasons];
  let explanation = result.explanation;
  if (selection && !current) {
    const note =
      "The selection was made on other file contents (the SHA-256 changed); it no longer approves this file. Review the new evidence and select again.";
    reasons.unshift(`selection: ${note}`);
    explanation = `${note} ${explanation}`;
  }
  // The row names the selected release when the selection is current, with that release's own scores.
  const chosen = current
    ? result.ranked.find((c) => c.candidate.releaseId === selection!.release_id)
    : top;
  const releaseId = current
    ? selection!.release_id
    : (top?.candidate.releaseId ?? null);
  // The display list is the top candidates, plus the selected and manually added releases wherever they rank.
  const pinned = new Set([
    ...(selection ? [selection.release_id] : []),
    ...computed.included,
  ]);
  const shown = [
    ...result.candidates,
    ...result.ranked.filter(
      (c) =>
        pinned.has(c.candidate.releaseId) && !result.candidates.includes(c),
    ),
  ];
  const urls = await claimSources(
    db,
    shown.map((c) => c.candidate.releaseId),
  );
  const body = {
    decision: result.decision,
    rule: result.rule,
    policyVersion: result.policyVersion,
    threshold: result.threshold,
    calibrationId: computed.calibrationId,
    explanation,
    reasons,
    gates: result.gates,
    candidates: shown.map((c) =>
      candidateView(c, urls.get(c.candidate.releaseId) ?? []),
    ),
    conflicts: top?.conflicts ?? [],
    evidence,
    includedReleaseIds: computed.included,
  };
  const { rows } = await db.query(
    `INSERT INTO file_matches(file_id, status, decision, rule, release_id, raw_score, calibrated_confidence,
                              policy_version, calibration_id, result, evidence_fingerprint, file_sha256,
                              included_release_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (file_id) DO UPDATE SET status = excluded.status, decision = excluded.decision, rule = excluded.rule,
       release_id = excluded.release_id, raw_score = excluded.raw_score,
       calibrated_confidence = excluded.calibrated_confidence, policy_version = excluded.policy_version,
       calibration_id = excluded.calibration_id, result = excluded.result,
       evidence_fingerprint = excluded.evidence_fingerprint, file_sha256 = excluded.file_sha256,
       included_release_ids = excluded.included_release_ids,
       revision = file_matches.revision + 1, matched_at = now()
     RETURNING revision, matched_at`,
    [
      file.id,
      status,
      result.decision,
      result.rule,
      releaseId,
      chosen?.rawScore ?? null,
      chosen?.calibratedConfidence ?? null,
      result.policyVersion,
      computed.calibrationId,
      JSON.stringify(body),
      computed.fingerprint,
      file.sha256,
      computed.included,
    ],
  );
  return {
    fileId: file.id,
    relativePath: file.relative_path,
    status,
    contentChanged: false,
    revision: rows[0].revision,
    matchedAt: rows[0].matched_at.toISOString(),
    ...body,
    selection: selectionView(selection, file.sha256),
  };
}

const lockFile = (db: Db, fileId: string) =>
  db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 8008))", [
    `file-match:${fileId}`,
  ]);

/**
 * Computes and stores the match of one file. A stored manual selection is kept and reported, never replaced.
 * `includeReleaseIds` adds releases found by manual search: they are scored against the file and shown with their
 * evidence, and only then can a selection or rejection name them.
 */
export async function matchAndStore(
  fileId: string,
  includeReleaseIds: string[] = [],
) {
  if (includeReleaseIds.length > MAX_INCLUDED_RELEASES)
    throw new MatchingError(
      400,
      "too_many_releases",
      `Include at most ${MAX_INCLUDED_RELEASES} releases`,
    );
  return transaction(async (c) => {
    await lockFile(c, fileId);
    for (const id of new Set(includeReleaseIds)) await requireRelease(c, id);
    return store(c, await computeMatch(c, fileId, includeReleaseIds, true));
  });
}

/** Whether the file's bytes differ from those its stored match was computed on (SQL over m and f). */
const CONTENT_CHANGED = "(m.file_sha256 IS DISTINCT FROM f.sha256)";
/** The stored status, except that an approval of other bytes than the file's current ones is needs-review. */
const EFFECTIVE_STATUS = `(CASE WHEN ${CONTENT_CHANGED} THEN 'needs-review' ELSE m.status END)`;

/** The stored match. Inside a transaction, pass its client: the reads then never wait for a second connection. */
export async function storedMatch(
  fileId: string,
  db: Db = pool,
): Promise<MatchResponse> {
  const { rows } = await db.query(
    `SELECT ${EFFECTIVE_STATUS} AS status, ${CONTENT_CHANGED} AS content_changed, m.revision, m.matched_at, m.result,
            f.relative_path, f.sha256
     FROM file_matches m JOIN library_files f ON f.id = m.file_id WHERE m.file_id = $1`,
    [fileId],
  );
  if (!rows.length)
    throw new MatchingError(
      404,
      "match_not_found",
      "This file has not been matched yet",
    );
  return {
    fileId,
    relativePath: rows[0].relative_path,
    status: rows[0].status,
    contentChanged: rows[0].content_changed,
    revision: rows[0].revision,
    matchedAt: rows[0].matched_at.toISOString(),
    ...rows[0].result,
    selection: selectionView(await selectionOf(db, fileId), rows[0].sha256),
  };
}

export async function listMatches(
  status: MatchResponse["status"],
  cursor: number,
  limit: number,
) {
  const { rows } = await pool.query(
    `SELECT m.file_id, f.relative_path, ${EFFECTIVE_STATUS} AS status, ${CONTENT_CHANGED} AS content_changed,
            m.decision, m.release_id, m.raw_score::float8 AS raw_score,
            m.calibrated_confidence::float8 AS calibrated_confidence, m.revision, m.matched_at
     FROM file_matches m JOIN library_files f ON f.id = m.file_id
     WHERE ${EFFECTIVE_STATUS} = $1 ORDER BY m.matched_at, m.file_id OFFSET $2 LIMIT $3`,
    [status, cursor, limit + 1],
  );
  return {
    items: rows.slice(0, limit).map((r) => ({
      fileId: r.file_id,
      relativePath: r.relative_path,
      status: r.status,
      contentChanged: r.content_changed,
      decision: r.decision,
      releaseId: r.release_id,
      rawScore: r.raw_score,
      calibratedConfidence: r.calibrated_confidence,
      revision: r.revision,
      matchedAt: r.matched_at.toISOString(),
    })),
    nextCursor: rows.length > limit ? cursor + limit : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Decisions: selections, rejections, locks
// ---------------------------------------------------------------------------------------------------------------------

async function storedState(db: Db, fileId: string) {
  const { rows } = await db.query(
    `SELECT revision, evidence_fingerprint, included_release_ids,
            ARRAY(SELECT c->>'releaseId' FROM jsonb_array_elements(result->'candidates') c) AS shown_release_ids
     FROM file_matches WHERE file_id = $1`,
    [fileId],
  );
  if (!rows.length)
    throw new MatchingError(
      409,
      "not_matched",
      "Match the file before deciding on it",
    );
  return rows[0] as {
    revision: number;
    evidence_fingerprint: string;
    included_release_ids: string[];
    /** The candidates the stored revision displayed, in order: what the reviewer saw. */
    shown_release_ids: string[];
  };
}

/**
 * A decision may name only a release the reviewer was shown for this revision: one of the stored match's displayed
 * candidates (the best MAX_CANDIDATES, the selected release, and releases added by manual search). A retrieved
 * candidate ranked below the display cut is first added with includeReleaseIds, like a manual search result.
 */
function requireReviewed(
  stored: Awaited<ReturnType<typeof storedState>>,
  computed: Awaited<ReturnType<typeof computeMatch>>,
  releaseId: string,
) {
  if (
    !stored.shown_release_ids.includes(releaseId) ||
    !computed.result.ranked.some((c) => c.candidate.releaseId === releaseId)
  )
    throw new MatchingError(
      409,
      "release_not_reviewed",
      "This release was not shown in the match you reviewed. Match the file again with the release in includeReleaseIds, review its evidence, then decide with the new revision",
    );
}

/** Review outcomes are bound to the file's bytes, so a file without a SHA-256 cannot be decided. */
function requireHashed(computed: Awaited<ReturnType<typeof computeMatch>>) {
  if (!computed.file.sha256)
    throw new MatchingError(
      409,
      "file_not_hashed",
      "The file's contents have no SHA-256, so a decision cannot be bound to them; rescan it first",
    );
  return computed.file.sha256;
}

/**
 * Refuses a decision unless it quotes the stored revision and the file and catalog evidence still hash to the stored
 * fingerprint: a replaced file, a changed lock or a refreshed candidate means the reviewer has not seen the evidence.
 */
function requireFresh(
  stored: Awaited<ReturnType<typeof storedState>>,
  revision: number,
  computed: Awaited<ReturnType<typeof computeMatch>>,
) {
  if (stored.revision !== revision)
    throw new MatchingError(
      409,
      "stale_revision",
      `The match changed (revision ${stored.revision}); reload it before deciding`,
    );
  if (stored.evidence_fingerprint !== computed.fingerprint)
    throw new MatchingError(
      409,
      "stale_evidence",
      "The file or its catalog candidates changed since this match was computed; match it again and review the new evidence",
    );
}

function labelGroups(e: FileEvidence, ranked: RankedCandidate[]) {
  const groups: string[] = [];
  const top = ranked[0];
  if (!top) return groups;
  if (
    candidateEditionTypes(top.candidate).includes("omnibus") ||
    e.editionTypes.some((t) => t.value === "omnibus")
  )
    groups.push("omnibus");
  if (ranked.length > 1 && calibrationFeatures(ranked, 0).margin < 0.1)
    groups.push("ambiguous");
  if (!e.isbns.length) groups.push("no-isbn");
  if (top.candidate.numberLabel === null) groups.push("one-shot");
  return groups;
}

/**
 * Records a review outcome in the file's single label record: a selection replaces any earlier one (so a corrected
 * selection never leaves two approvals) and is removed from the rejections; a rejection is added.
 *
 * The record is bound to the bytes reviewed (`file_sha256`). Outcomes recorded on other contents of the file never
 * carry over: after the file's SHA-256 changes, the next decision starts a new record with no selection and no
 * rejections, so an approval of the old bytes never becomes a positive label for the new ones.
 *
 * The candidate snapshot is the matcher's own candidate set for the file, ranked as the runtime would rank it: no
 * selected or manually added release, and no mapping this file's own selections created. What the reviewer chose is
 * only the outcome label, so calibration never evaluates a candidate the reviewer supplied.
 */
async function recordLabel(
  db: Db,
  computed: Awaited<ReturnType<typeof computeMatch>>,
  change: { select: string } | { reject: string },
  actor: string,
) {
  const own = matchFile(
    computed.evidence,
    await findCandidates(db, computed.evidence, [], computed.file.id),
    computed.ctx,
  );
  const ranked = own.ranked;
  const sha256 = requireHashed(computed);
  const found = (
    await db.query(
      `SELECT selected_release_id, rejected_release_ids, file_sha256 FROM match_labels
       WHERE file_id = $1 AND policy_version = $2`,
      [computed.file.id, SCORING_POLICY.version],
    )
  ).rows[0] as
    | {
        selected_release_id: string | null;
        rejected_release_ids: string[];
        file_sha256: string;
      }
    | undefined;
  const prior = found?.file_sha256 === sha256 ? found : undefined;
  let selected = prior?.selected_release_id ?? null;
  const rejected = new Set(prior?.rejected_release_ids ?? []);
  if ("select" in change) {
    selected = change.select;
    rejected.delete(change.select);
  } else {
    rejected.add(change.reject);
    if (selected === change.reject) selected = null;
  }
  const identityGatesPassed =
    own.gates.length > 0 &&
    own.gates
      .filter((g) => IDENTITY_GATES.includes(g.id))
      .every((g) => g.passed);
  await db.query(
    `INSERT INTO match_labels(file_id, policy_version, selected_release_id, rejected_release_ids, candidates,
                              identity_gates_passed, groups, updated_by, file_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (file_id, policy_version) DO UPDATE SET selected_release_id = excluded.selected_release_id,
       rejected_release_ids = excluded.rejected_release_ids, candidates = excluded.candidates,
       identity_gates_passed = excluded.identity_gates_passed, groups = excluded.groups,
       updated_by = excluded.updated_by, file_sha256 = excluded.file_sha256, updated_at = now()`,
    [
      computed.file.id,
      SCORING_POLICY.version,
      selected,
      [...rejected].sort(),
      JSON.stringify(
        ranked.map((c, i) => ({
          releaseId: c.candidate.releaseId,
          features: calibrationFeatures(ranked, i),
        })),
      ),
      identityGatesPassed,
      labelGroups(computed.evidence, ranked),
      actor,
      sha256,
    ],
  );
}

/** 404 for an unknown file or release, before anything is written (an idempotency key references both). */
async function requireExists(db: Db, fileId: string, releaseId: string) {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM library_files WHERE id = $1) AS file,
            EXISTS (SELECT 1 FROM releases WHERE id = $2) AS release`,
    [fileId, releaseId],
  );
  if (!rows[0].file)
    throw new MatchingError(
      404,
      "file_not_found",
      "No library file has this id",
    );
  if (!rows[0].release)
    throw new MatchingError(404, "release_not_found", "No release has this id");
}

async function requireRelease(db: Db, releaseId: string) {
  const { rows } = await db.query(
    `SELECT r.id, catalog_release_is_excluded(r, e.format) AS excluded FROM releases r JOIN editions e ON e.id = r.edition_id
     WHERE r.id = $1`,
    [releaseId],
  );
  if (!rows.length)
    throw new MatchingError(404, "release_not_found", "No release has this id");
  if (rows[0].excluded)
    throw new MatchingError(
      409,
      "release_excluded",
      "The catalog excludes this release",
    );
}

/**
 * Records the user's choice of release for a file ("Approve", "Choose another" or a manual search). Requires the
 * revision of the match the user saw, unchanged file and catalog evidence, a release that match scored (a manual
 * search result is first added with matchAndStore's includeReleaseIds), and an idempotency key. The selection is
 * bound to the file's SHA-256: it approves those bytes only. Every key is kept: repeating a request with its key
 * replays the stored match, and a key is never accepted for a different request. Updates the file's label record and
 * maps the file's titles to the chosen series.
 */
export async function selectRelease(
  fileId: string,
  releaseId: string,
  revision: number,
  idempotencyKey: string,
  actor = ACTOR,
) {
  return transaction(async (c) => {
    await lockFile(c, fileId);
    await requireExists(c, fileId, releaseId);
    // Claim the key atomically. A concurrent request with the same key waits here for the first to finish.
    const claimed = await c.query(
      `INSERT INTO match_idempotency_keys(idempotency_key, file_id, release_id) VALUES ($1, $2, $3)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [idempotencyKey, fileId, releaseId],
    );
    if (!claimed.rowCount) {
      const earlier = (
        await c.query(
          "SELECT file_id, release_id FROM match_idempotency_keys WHERE idempotency_key = $1",
          [idempotencyKey],
        )
      ).rows[0];
      if (earlier.file_id !== fileId || earlier.release_id !== releaseId)
        throw new MatchingError(
          409,
          "idempotency_key_reused",
          "This idempotency key was used for a different request",
        );
      return { replayed: true, match: await storedMatch(fileId, c) };
    }
    await requireRelease(c, releaseId);
    const stored = await storedState(c, fileId);
    const computed = await computeMatch(
      c,
      fileId,
      stored.included_release_ids,
      true,
    );
    requireFresh(stored, revision, computed);
    requireReviewed(stored, computed, releaseId);
    const sha256 = requireHashed(computed);
    const previous = await selectionOf(c, fileId);
    const proposed = computed.result.ranked[0]?.candidate.releaseId ?? null;
    await c.query(
      `INSERT INTO file_match_selections(file_id, release_id, selected_by, match_revision, file_sha256)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (file_id) DO UPDATE SET release_id = excluded.release_id, selected_by = excluded.selected_by,
         selected_at = now(), match_revision = excluded.match_revision, file_sha256 = excluded.file_sha256`,
      [fileId, releaseId, actor, revision, sha256],
    );
    await recordLabel(c, computed, { select: releaseId }, actor);
    const series = (
      await c.query(
        "SELECT e.series_id FROM releases r JOIN editions e ON e.id = r.edition_id WHERE r.id = $1",
        [releaseId],
      )
    ).rows[0].series_id;
    for (const t of computed.evidence.titles) {
      const key = titleKey(t.value);
      if (key)
        await c.query(
          `INSERT INTO series_mappings(title_key, series_id, file_id, created_by) VALUES ($1, $2, $3, $4)
           ON CONFLICT (title_key) DO UPDATE SET series_id = excluded.series_id, file_id = excluded.file_id,
             created_by = excluded.created_by, created_at = now()`,
          [key, series, fileId, actor],
        );
    }
    await audit(
      c,
      actor,
      "matching.select",
      "library_file",
      fileId,
      previous
        ? { releaseId: previous.release_id, fileSha256: previous.file_sha256 }
        : null,
      { releaseId, revision, proposed, fileSha256: sha256 },
    );
    // Recompute after the selection and mapping, so the stored evidence and fingerprint describe the new state.
    return {
      replayed: false,
      match: await store(
        c,
        await computeMatch(c, fileId, stored.included_release_ids, true),
      ),
    };
  });
}

/**
 * Records that a candidate is wrong for this file. Like a selection it needs the reviewed revision and evidence and a
 * release that match showed. A release selected on the file's current bytes cannot be rejected; a selection made on
 * other bytes no longer approves the file, so its release can be.
 */
export async function rejectRelease(
  fileId: string,
  releaseId: string,
  revision: number,
  actor = ACTOR,
) {
  return transaction(async (c) => {
    await lockFile(c, fileId);
    await requireExists(c, fileId, releaseId);
    await requireRelease(c, releaseId);
    const stored = await storedState(c, fileId);
    const computed = await computeMatch(
      c,
      fileId,
      stored.included_release_ids,
      true,
    );
    requireFresh(stored, revision, computed);
    requireReviewed(stored, computed, releaseId);
    const sha256 = requireHashed(computed);
    const selection = await selectionOf(c, fileId);
    if (
      selection?.release_id === releaseId &&
      selectionCurrent(selection, sha256)
    )
      throw new MatchingError(
        409,
        "selected_release",
        "Select another release before rejecting the selected one",
      );
    await recordLabel(c, computed, { reject: releaseId }, actor);
    await audit(c, actor, "matching.reject", "library_file", fileId, null, {
      releaseId,
      revision,
      fileSha256: sha256,
    });
    return store(
      c,
      await computeMatch(c, fileId, stored.included_release_ids, true),
    );
  });
}

/** Sets (value) or removes (null) a field lock on a file, then recomputes its match. */
export async function setLock(
  fileId: string,
  field: LockableField,
  value: string | null,
  actor = ACTOR,
) {
  if (!LOCKABLE_FIELDS.includes(field))
    throw new MatchingError(
      400,
      "invalid_field",
      "This field cannot be locked",
    );
  return transaction(async (c) => {
    await lockFile(c, fileId);
    await loadFile(c, fileId, true);
    const before = await loadLocks(c, fileId);
    if (value === null)
      await c.query(
        "DELETE FROM field_overrides WHERE entity_type = 'library_file' AND entity_id = $1 AND field = $2",
        [fileId, field],
      );
    else
      await c.query(
        `INSERT INTO field_overrides(entity_type, entity_id, field, value_json, locked, updated_by)
         VALUES ('library_file', $1, $2, $3, true, $4)
         ON CONFLICT (entity_type, entity_id, field) DO UPDATE SET value_json = excluded.value_json, locked = true,
           updated_by = excluded.updated_by, updated_at = now()`,
        [fileId, field, JSON.stringify(value), actor],
      );
    await audit(
      c,
      actor,
      value === null ? "matching.unlock" : "matching.lock",
      "library_file",
      fileId,
      { [field]: before[field] ?? null },
      { [field]: value },
    );
    // Releases the reviewer added by manual search stay in the match.
    const included =
      (
        await c.query(
          "SELECT included_release_ids FROM file_matches WHERE file_id = $1",
          [fileId],
        )
      ).rows[0]?.included_release_ids ?? [];
    return store(c, await computeMatch(c, fileId, included, true));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Calibration runs
// ---------------------------------------------------------------------------------------------------------------------

export async function labeledFiles(db: Db = pool): Promise<LabeledFile[]> {
  const { rows } = await db.query(
    `SELECT file_id, selected_release_id, rejected_release_ids, candidates, identity_gates_passed, groups
     FROM match_labels WHERE policy_version = $1 ORDER BY file_id`,
    [SCORING_POLICY.version],
  );
  return rows.map((r) => ({
    fileId: r.file_id,
    candidates: r.candidates,
    selectedReleaseId: r.selected_release_id,
    rejectedReleaseIds: r.rejected_release_ids,
    identityGatesPassed: r.identity_gates_passed,
    groups: r.groups,
  }));
}

function runView(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    policyVersion: row.policy_version as string,
    threshold: Number(row.threshold),
    split: row.split as CalibrationRun["split"],
    model: row.model as CalibrationModel | null,
    evaluation: row.evaluation as CalibrationRun["evaluation"],
    demonstrated: row.demonstrated as boolean,
    reasons: row.reasons as string[],
    createdAt: (row.created_at as Date).toISOString(),
  };
}

/** Fits and evaluates a calibration on the current labels at the current threshold, and records the run. */
export async function runCalibration(actor = ACTOR) {
  return transaction(async (c) => {
    const settings = await settingsRow(c);
    // The split seed is the policy version (calibrate's default), so held-out membership is stable across reruns.
    const run = calibrate(await labeledFiles(c), {
      policyVersion: SCORING_POLICY.version,
      threshold: settings.threshold,
    });
    const { rows } = await c.query(
      `INSERT INTO calibration_runs(policy_version, threshold, split, model, evaluation, demonstrated, reasons, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        run.policyVersion,
        run.threshold,
        JSON.stringify(run.split),
        run.model && JSON.stringify(run.model),
        run.evaluation && JSON.stringify(run.evaluation),
        run.demonstrated,
        JSON.stringify(run.reasons),
        actor,
      ],
    );
    await audit(
      c,
      actor,
      "matching.calibration.run",
      "calibration_runs",
      rows[0].id,
      null,
      {
        demonstrated: run.demonstrated,
        reasons: run.reasons,
      },
    );
    return runView(rows[0]);
  });
}

export async function listCalibrations(limit = 20) {
  const { rows } = await pool.query(
    "SELECT * FROM calibration_runs ORDER BY created_at DESC, id LIMIT $1",
    [limit],
  );
  return rows.map(runView);
}

/** Makes a demonstrated run for the current policy and threshold the active calibration. */
export async function activateCalibration(id: string, actor = ACTOR) {
  return transaction(async (c) => {
    const settings = await settingsRow(c, true);
    const { rows } = await c.query(
      "SELECT * FROM calibration_runs WHERE id = $1",
      [id],
    );
    if (!rows.length)
      throw new MatchingError(
        404,
        "calibration_not_found",
        "No calibration run has this id",
      );
    const run = rows[0];
    if (!run.demonstrated)
      throw new MatchingError(
        409,
        "calibration_not_demonstrated",
        "This run did not demonstrate the threshold on held-out data",
      );
    if (run.policy_version !== SCORING_POLICY.version)
      throw new MatchingError(
        409,
        "calibration_policy_mismatch",
        "This run was fitted for another scoring policy",
      );
    if (Number(run.threshold) !== settings.threshold)
      throw new MatchingError(
        409,
        "calibration_threshold_mismatch",
        "This run was evaluated at another threshold",
      );
    await c.query(
      "UPDATE matching_settings SET active_calibration_id = $1, updated_by = $2, updated_at = now()",
      [id, actor],
    );
    await audit(
      c,
      actor,
      "matching.calibration.activate",
      "calibration_runs",
      id,
      { activeCalibrationId: settings.active_calibration_id },
      { activeCalibrationId: id },
    );
    return getSettings(c);
  });
}

// Reuse the review lock and the full candidate fingerprint inside the importer's
// transaction. A caller cannot nominate a release or submit an approval score.
export async function importMatch(
  db: pg.PoolClient,
  fileId: string,
  initialize = false,
) {
  await lockFile(db, fileId);
  const previous = initialize ? null : await storedState(db, fileId);
  // A retry may refresh a review that already includes a manual search result.
  const included =
    previous?.included_release_ids ??
    (
      await db.query(
        "SELECT included_release_ids FROM file_matches WHERE file_id=$1",
        [fileId],
      )
    ).rows[0]?.included_release_ids;
  const computed = await computeMatch(db, fileId, included, true);
  const revision = previous?.revision ?? (await store(db, computed)).revision;
  if (previous) requireFresh(previous, revision, computed);
  const selection = await selectionOf(db, fileId);
  const manual = selectionCurrent(selection, computed.file.sha256);
  const ranked = computed.result.ranked;
  const chosen = manual
    ? ranked.find((x) => x.candidate.releaseId === selection!.release_id)
    : ranked[0];
  return {
    revision,
    manual,
    chosen,
    locks: computed.locks,
    fingerprint: computed.fingerprint,
    duplicate:
      !!chosen &&
      (computed.ctx.byteDuplicates > 0 ||
        computed.ctx.heldBy(chosen.candidate.releaseId) > 0),
    // Only invoked for an actual validated no-collision plan. Never use a weaker
    // threshold, an old selection, a rejected candidate or the exact-ISBN shortcut.
    async checkAutomaticPlan() {
      if (
        !chosen ||
        selection ||
        !computed.ctx.calibration ||
        computed.ctx.threshold < DEFAULT_THRESHOLD
      )
        return false;
      if (
        (
          await db.query(
            "SELECT 1 FROM match_labels WHERE file_id=$1 AND file_sha256=$2 AND $3=ANY(rejected_release_ids)",
            [fileId, computed.file.sha256, chosen.candidate.releaseId],
          )
        ).rowCount
      )
        return false;
      const result = matchFile(
        computed.evidence,
        ranked.map((r) => r.candidate),
        {
          ...computed.ctx,
          exactIsbnRuleEnabled: false,
          importPlan: { validated: true, note: "Validated inbox preview" },
        },
      );
      if (
        result.decision !== "AUTO_APPROVED" ||
        result.rule !== "calibrated" ||
        result.ranked[0]?.candidate.releaseId !== chosen.candidate.releaseId ||
        !result.gates.every((g) => g.passed)
      )
        return false;
      return {
        decision: result.decision,
        rule: result.rule,
        policyVersion: result.policyVersion,
        threshold: result.threshold,
        calibrationId: computed.calibrationId,
        explanation: result.explanation,
        reasons: result.reasons,
        gates: result.gates,
      };
    },
  };
}

// A recovered receipt can arrive after another review. Only update the
// original, still-current match. Never manufacture a manual choice or label.
export async function recordAutomaticImport(
  db: pg.PoolClient,
  fileId: string,
  releaseId: string,
  sourceHash: string,
  revision: unknown,
  decision: unknown,
) {
  await lockFile(db, fileId);
  await db.query(
    `UPDATE file_matches m SET status='auto-approved', decision='AUTO_APPROVED', rule='calibrated',
    result=result || $5::jsonb, revision=revision+1, matched_at=now()
    WHERE file_id=$1 AND release_id=$2 AND file_sha256=$3 AND revision=$4 AND status='needs-review'
    AND EXISTS(SELECT 1 FROM library_files f WHERE f.id=m.file_id AND f.sha256=m.file_sha256)
    AND NOT EXISTS(SELECT 1 FROM file_match_selections s WHERE s.file_id=m.file_id)`,
    [fileId, releaseId, sourceHash, revision, decision],
  );
}
