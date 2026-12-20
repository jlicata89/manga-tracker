// The decision policy (spec section 7): every hard gate is checked for the top candidate, and a file is
// AUTO_APPROVED only when (a) a demonstrated calibration gives it at least the threshold and every gate passes, or
// (b) the owner-enabled exact-ISBN rule holds. Everything else is NEEDS_REVIEW.
import {
  calibrationFeatures,
  predict,
  type CalibrationModel,
} from "./calibration.ts";
import type { FileEvidence } from "./evidence.ts";
import {
  candidateEditionTypes,
  rankCandidates,
  SCORING_POLICY,
  type CatalogCandidate,
  type ConflictField,
  type ScoredCandidate,
} from "./score.ts";

export const DEFAULT_THRESHOLD = 0.95;
export const MAX_CANDIDATES = 10;

export const GATE_IDS = [
  "calibrated-confidence",
  "candidate-margin",
  "no-isbn-conflict",
  "no-title-conflict",
  "no-number-conflict",
  "no-publisher-conflict",
  "no-language-conflict",
  "no-edition-conflict",
  "no-source-conflict",
  "volume-identifiable",
  "edition-identifiable",
  "archive-valid",
  "not-duplicate",
  "path-valid",
  "authoritative-identity",
  "import-plan-validated",
] as const;
export type GateId = (typeof GATE_IDS)[number];

export interface Gate {
  id: GateId;
  passed: boolean;
  detail: string;
}

export interface MatchContext {
  threshold: number;
  /** A demonstrated calibration the admin activated for this scoring policy, or null. */
  calibration: CalibrationModel | null;
  /** The narrow exact-ISBN rule; off unless the owner enabled it. */
  exactIsbnRuleEnabled: boolean;
  /** Other present files with this file's SHA-256 (byte duplicates). */
  byteDuplicates: number;
  /** For a release id: other files already approved for that release. */
  heldBy: (releaseId: string) => number;
  /** The import engine's dry-run of the metadata rewrite and destination (MANGA-009); null until it exists. */
  importPlan: { validated: boolean; note: string } | null;
}

export interface RankedCandidate extends ScoredCandidate {
  rank: number;
  calibratedConfidence: number | null;
}

export type Decision = "AUTO_APPROVED" | "NEEDS_REVIEW";

export interface MatchResult {
  policyVersion: string;
  threshold: number;
  decision: Decision;
  rule: "calibrated" | "exact-isbn" | null;
  calibrated: boolean;
  /** The best MAX_CANDIDATES candidates, for display. */
  candidates: RankedCandidate[];
  /** Every scored candidate in rank order (labels and calibration features use the full ranking). */
  ranked: RankedCandidate[];
  gates: Gate[];
  reasons: string[];
  explanation: string;
}

const CONFLICT_GATES: [GateId, ConflictField[]][] = [
  ["no-isbn-conflict", ["isbn"]],
  ["no-title-conflict", ["title"]],
  ["no-number-conflict", ["number"]],
  ["no-publisher-conflict", ["publisher"]],
  ["no-language-conflict", ["language"]],
  ["no-edition-conflict", ["edition", "format"]],
  ["no-source-conflict", ["source"]],
];

/** Every hard gate for one candidate. Exported so each gate can be tested on its own. */
export function evaluateGates(
  e: FileEvidence,
  ranked: RankedCandidate[],
  index: number,
  ctx: MatchContext,
): Gate[] {
  const top = ranked[index];
  const c = top.candidate;
  const gates: Gate[] = [];
  const gate = (id: GateId, passed: boolean, detail: string) =>
    gates.push({ id, passed, detail });

  if (top.calibratedConfidence === null)
    gate(
      "calibrated-confidence",
      false,
      "no demonstrated calibration is active; a raw score is not a probability",
    );
  else
    gate(
      "calibrated-confidence",
      top.calibratedConfidence >= ctx.threshold,
      `calibrated confidence ${top.calibratedConfidence.toFixed(4)} against threshold ${ctx.threshold}`,
    );

  // The strongest alternative, by calibrated confidence: not merely the second candidate by raw score.
  const alternatives = ranked
    .filter((_, i) => i !== index)
    .map((r) => r.calibratedConfidence ?? 1);
  if (top.calibratedConfidence === null)
    gate(
      "candidate-margin",
      false,
      "the ambiguity margin needs a demonstrated calibration",
    );
  else if (!alternatives.length)
    gate("candidate-margin", true, "no other candidate");
  else {
    const strongest = Math.max(...alternatives);
    gate(
      "candidate-margin",
      strongest <= 1 - ctx.threshold,
      `strongest alternative's calibrated confidence ${strongest.toFixed(4)} must be at most ${(1 - ctx.threshold).toFixed(4)}`,
    );
  }

  for (const [id, fields] of CONFLICT_GATES) {
    const found = top.conflicts.filter((x) => fields.includes(x.field));
    gate(
      id,
      found.length === 0,
      found.length ? found.map((x) => x.note).join("; ") : "no conflict",
    );
  }

  const number = top.features.find((f) => f.signal === "number")!;
  gate(
    "volume-identifiable",
    number.outcome === "match",
    number.outcome === "match"
      ? number.note
      : `volume not identified: ${number.note}`,
  );
  // Spec: "Volume/edition fully identifiable". An omnibus or special edition is never inferred from series and number.
  const edition = editionConfirmed(e, c);
  const want = candidateEditionTypes(c);
  gate(
    "edition-identifiable",
    edition,
    edition
      ? want.length
        ? `the file states the candidate's edition (${want.join(", ")})`
        : "a standard edition, and the file names no special edition"
      : want.length
        ? `the candidate is a ${want.join(", ")} edition and the file does not state exactly that`
        : "the file names a special edition; the candidate is a standard edition",
  );
  gate(
    "archive-valid",
    e.archiveStatus === "valid",
    e.archiveStatus === "valid"
      ? "archive inspected and valid"
      : `archive is ${e.archiveStatus}`,
  );
  const held = ctx.heldBy(c.releaseId);
  gate(
    "not-duplicate",
    ctx.byteDuplicates === 0 && held === 0,
    [
      ctx.byteDuplicates
        ? `${ctx.byteDuplicates} other file(s) have the same SHA-256`
        : "",
      held ? `${held} other file(s) are already approved for this release` : "",
    ]
      .filter(Boolean)
      .join("; ") || "no duplicate",
  );
  const unsafe =
    e.relativePath.startsWith("/") ||
    e.relativePath.split("/").some((s) => s === ".." || s === "");
  gate(
    "path-valid",
    e.present && !unsafe,
    !e.present
      ? "the file is unseen or missing on disk"
      : unsafe
        ? "the stored path is not a safe relative path"
        : "present at a valid path",
  );
  gate(
    "authoritative-identity",
    c.authoritative || c.mapped,
    c.authoritative
      ? `publisher source '${c.source}'`
      : c.mapped
        ? "user-approved persistent mapping"
        : `source '${c.source}' is not an authoritative publisher source and no user mapping exists`,
  );
  gate(
    "import-plan-validated",
    ctx.importPlan?.validated === true,
    ctx.importPlan?.note ??
      "no import plan has been validated (the import engine, MANGA-009, does not exist yet)",
  );
  return gates;
}

/** The gates about identity. Calibration evaluation applies these, with the threshold and margin, per held-out file. */
export const IDENTITY_GATES: readonly GateId[] = [
  "no-isbn-conflict",
  "no-title-conflict",
  "no-number-conflict",
  "no-publisher-conflict",
  "no-language-conflict",
  "no-edition-conflict",
  "no-source-conflict",
  "volume-identifiable",
  "edition-identifiable",
  "authoritative-identity",
];

/**
 * Positive edition evidence: the file states exactly the candidate's edition types. A special edition (omnibus,
 * deluxe...) must be named by the file; a standard edition must not be contradicted by any edition word.
 */
export function editionConfirmed(e: FileEvidence, c: CatalogCandidate) {
  const want = new Set(candidateEditionTypes(c));
  const have = new Set(e.editionTypes.map((t) => t.value));
  return want.size === have.size && [...want].every((t) => have.has(t));
}

/**
 * The narrow deterministic rule: exactly one valid ISBN in the file, equal to the ISBN of an authoritative
 * publisher release no other catalog release shares, with an agreeing volume number, the file stating the
 * candidate's edition, no conflict of any kind, and every gate other than calibration and margin passing. It applies only when the owner has enabled it.
 */
export function exactIsbnRuleHolds(
  e: FileEvidence,
  top: RankedCandidate,
  gates: Gate[],
): { holds: boolean; reason: string } {
  const c = top.candidate;
  const checks: [boolean, string][] = [
    [
      e.isbns.length === 1,
      `the file has ${e.isbns.length} valid ISBNs; exactly one is required`,
    ],
    [
      e.invalidIsbns.length === 0,
      "the file also carries an ISBN with an invalid check digit",
    ],
    [
      c.isbn13 !== null && e.isbns[0]?.value === c.isbn13,
      "the file's ISBN is not the candidate's",
    ],
    [c.isbnSharedWith === 0, "another catalog release has the same ISBN"],
    [c.authoritative, "the candidate's ISBN is not from a publisher source"],
    [top.conflicts.length === 0, "the candidate has conflicts"],
    [
      editionConfirmed(e, c),
      "the file does not state the candidate's edition (an ISBN alone does not confirm an omnibus or special edition)",
    ],
  ];
  for (const g of gates)
    if (g.id !== "calibrated-confidence" && g.id !== "candidate-margin")
      checks.push([g.passed, `gate ${g.id} failed`]);
  const failed = checks.find(([ok]) => !ok);
  return failed
    ? { holds: false, reason: failed[1] }
    : {
        holds: true,
        reason: "exact verified ISBN with consistent volume and edition",
      };
}

function describe(c: CatalogCandidate) {
  return `${c.seriesTitle}${c.numberLabel ? ` vol. ${c.numberLabel}` : ""} (${c.publisher}, ${c.format}, ${c.editionLabel})`;
}

export function matchFile(
  e: FileEvidence,
  candidates: CatalogCandidate[],
  ctx: MatchContext,
): MatchResult {
  const model =
    ctx.calibration && ctx.calibration.policyVersion === SCORING_POLICY.version
      ? ctx.calibration
      : null;
  const scored = rankCandidates(e, candidates);
  const ranked: RankedCandidate[] = scored.map((s, i) => ({
    ...s,
    rank: i + 1,
    // Full precision: gates compare the exact probability; only display text is rounded.
    calibratedConfidence: model
      ? predict(model, calibrationFeatures(scored, i))
      : null,
  }));
  const shownCandidates = ranked.slice(0, MAX_CANDIDATES);
  const base = {
    policyVersion: SCORING_POLICY.version,
    threshold: ctx.threshold,
    calibrated: model !== null,
    candidates: shownCandidates,
    ranked,
  };
  if (!ranked.length)
    return {
      ...base,
      decision: "NEEDS_REVIEW",
      rule: null,
      gates: [],
      reasons: ["no catalog candidate"],
      explanation:
        "Needs review: no catalog release resembles this file. Search manually or edit its fields.",
    };

  const top = ranked[0];
  const gates = evaluateGates(e, ranked, 0, ctx);
  const failed = gates.filter((g) => !g.passed);
  let decision: Decision = "NEEDS_REVIEW";
  let rule: MatchResult["rule"] = null;
  const reasons = failed.map((g) => `${g.id}: ${g.detail}`);
  if (model && failed.length === 0) {
    decision = "AUTO_APPROVED";
    rule = "calibrated";
  } else if (ctx.exactIsbnRuleEnabled) {
    const exact = exactIsbnRuleHolds(e, top, gates);
    if (exact.holds) {
      decision = "AUTO_APPROVED";
      rule = "exact-isbn";
    } else reasons.push(`exact-isbn rule: ${exact.reason}`);
  } else reasons.push("exact-isbn rule: not enabled");

  const confidence =
    top.calibratedConfidence === null
      ? "Calibrated confidence: none (no demonstrated calibration; the raw score ranks candidates and is not a probability)."
      : `Calibrated confidence: ${top.calibratedConfidence.toFixed(4)} (threshold ${ctx.threshold}).`;
  const conflicts = top.conflicts.length
    ? ` Conflicts: ${top.conflicts.map((x) => x.note).join("; ")}.`
    : "";
  const outcome =
    decision === "AUTO_APPROVED"
      ? `Auto-approved by the ${rule} rule.`
      : `Needs review. Failed gates: ${failed.map((g) => g.id).join(", ") || "none"}.`;
  return {
    ...base,
    decision,
    rule,
    gates,
    reasons,
    explanation: `${outcome} Top candidate: ${describe(top.candidate)}, raw score ${top.rawScore.toFixed(4)} of ${ranked.length} candidate(s). ${confidence}${conflicts}`,
  };
}
