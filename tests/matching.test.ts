import { test } from "node:test";
import assert from "node:assert/strict";
import { pathEvidence } from "../packages/library/evidence.ts";
import {
  fileEvidence,
  type ComicInfoSummary,
  type FieldLocks,
} from "../packages/matching/evidence.ts";
import {
  extractIsbns,
  isbn10To13,
  isValidIsbn13,
} from "../packages/matching/isbn.ts";
import { numberKey, titleSimilarity } from "../packages/matching/normalize.ts";
import {
  SCORING_POLICY,
  scoreCandidate,
  type CatalogCandidate,
} from "../packages/matching/score.ts";
import {
  DEFAULT_THRESHOLD,
  GATE_IDS,
  evaluateGates,
  exactIsbnRuleHolds,
  matchFile,
  type MatchContext,
} from "../packages/matching/decide.ts";
import {
  calibrate,
  clopperPearson,
  decisionOf,
  evaluate,
  examplesOf,
  fitLogistic,
  splitHeldOut,
  type CalibrationModel,
  type LabeledFile,
} from "../packages/matching/calibration.ts";

// MANGA-008 fixture cases (spec section 7) on synthetic catalog records and file evidence. No file or network access.

// Valid ISBN-13s (check digits verified by isValidIsbn13 below).
const ISBN = {
  a1: "9781974700011",
  a2: "9781974700028",
  b1: "9781632360014",
  omni: "9781974700103",
  other: "9781646510016",
};

let nextId = 1;
function release(over: Partial<CatalogCandidate> = {}): CatalogCandidate {
  const id = String(nextId++).padStart(12, "0");
  return {
    releaseId: `00000000-0000-4000-8000-${id}`,
    title: "Star Harbor, Vol. 1",
    numberLabel: "1",
    isbn13: null,
    releaseDate: "2025-03-04",
    status: "released",
    source: "seven-seas",
    sourceUrl: "https://publisher.example/star-harbor-1",
    format: "print",
    editionLabel: "Publisher edition",
    seriesId: "series-star-harbor",
    seriesTitle: "Star Harbor",
    language: "en",
    publisher: "Seven Seas Entertainment",
    workTitle: "Star Harbor",
    aliases: [],
    mapped: false,
    authoritative: true,
    identityConflicts: [],
    isbnSharedWith: 0,
    ...over,
  };
}

function file(
  relativePath: string,
  fields: Record<string, unknown> | null = null,
  over: {
    gtin?: string;
    status?: string;
    archive?: "valid" | "corrupt" | "unreadable";
    missing?: boolean;
    locks?: FieldLocks;
  } = {},
) {
  const comicinfo: ComicInfoSummary | null =
    fields === null && !over.status
      ? null
      : {
          status: over.status ?? "parsed",
          fields: fields ?? undefined,
          ...(over.gtin ? { identifiers: { GTIN: over.gtin } } : {}),
        };
  return fileEvidence(
    {
      id: "file-1",
      relative_path: relativePath,
      sha256: "a".repeat(64),
      archive_status: over.archive ?? "valid",
      comicinfo,
      path_evidence: pathEvidence(relativePath),
      unseen_since: null,
      missing_since: over.missing ? new Date().toISOString() : null,
    },
    over.locks,
  );
}

const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  threshold: DEFAULT_THRESHOLD,
  calibration: null,
  exactIsbnRuleEnabled: false,
  byteDuplicates: 0,
  heldBy: () => 0,
  importPlan: null,
  ...over,
});

/** A context in which every gate other than calibration can pass, with the exact-ISBN rule enabled. */
const ruleCtx = (over: Partial<MatchContext> = {}) =>
  ctx({
    exactIsbnRuleEnabled: true,
    importPlan: { validated: true, note: "synthetic plan" },
    ...over,
  });

const gate = (r: ReturnType<typeof matchFile>, id: string) =>
  r.gates.find((g) => g.id === id)!;

test("normalization: volume notations and titles", () => {
  for (const s of ["Vol. 01", "v1", "001", "1", "Volume 1", "#1", "vol.1"])
    assert.equal(numberKey(s)?.label, "1", s);
  assert.equal(numberKey("Vol 1.5")?.label, "1.5");
  assert.equal(numberKey("1.50")?.label, "1.5");
  assert.equal(numberKey("1-3")?.label, "1-3");
  assert.equal(numberKey("Vol. 01-03")?.label, "1-3");
  assert.equal(numberKey("Special"), null);
  assert.equal(numberKey(""), null);
  assert.equal(
    titleSimilarity("Shōnen Hearts", "Shounen Hearts").kind,
    "variant",
  );
  assert.equal(
    titleSimilarity("Shōnen Hearts", "shonen hearts!").kind,
    "exact",
  );
  assert.equal(
    titleSimilarity("The Star Harbor", "Star Harbor").kind,
    "variant",
  );
  assert.equal(titleSimilarity("Love & Lies", "Love and Lies").kind, "exact");
  assert.ok(titleSimilarity("Fire Force", "Fire Punch").value < 0.5);
});

test("ISBN extraction validates check digits and converts ISBN-10", () => {
  for (const v of Object.values(ISBN)) assert.ok(isValidIsbn13(v), v);
  assert.equal(isbn10To13("1974700011"), "9781974700011");
  assert.deepEqual(
    extractIsbns("ISBN 978-1-9747-0001-1, also 1-9747-0001-1").valid,
    [ISBN.a1],
  );
  assert.deepEqual(extractIsbns("ISBN 9781974700012").invalid, [
    "9781974700012",
  ]);
  assert.deepEqual(extractIsbns("order 12345 page 2025").valid, []);
});

test("the scoring policy uses the spec's provisional weights, which sum to 1", () => {
  const w = SCORING_POLICY.weights;
  assert.deepEqual(w, {
    isbn: 0.32,
    title: 0.24,
    number: 0.18,
    publisher: 0.09,
    edition: 0.09,
    context: 0.05,
    corroboration: 0.03,
  });
  assert.equal(
    Math.round(Object.values(w).reduce((a, b) => a + b, 0) * 1000),
    1000,
  );
});

test("matching response: candidates, raw score, null calibrated confidence, features, conflicts, sources, policy, explanation", () => {
  const r = matchFile(
    file("Star Harbor/Star Harbor v01.cbz", {
      Series: "Star Harbor",
      Number: "1",
    }),
    [release()],
    ctx(),
  );
  assert.equal(r.policyVersion, SCORING_POLICY.version);
  assert.equal(r.candidates.length, 1);
  const top = r.candidates[0];
  assert.equal(top.calibratedConfidence, null);
  assert.equal(top.features.length, 7);
  assert.ok(
    top.features.every((f) => typeof f.note === "string" && f.weight > 0),
  );
  assert.equal(
    top.candidate.sourceUrl,
    "https://publisher.example/star-harbor-1",
  );
  assert.deepEqual(
    r.gates.map((g) => g.id),
    [...GATE_IDS],
  );
  assert.match(r.explanation, /not a probability/);
  assert.equal(r.decision, "NEEDS_REVIEW");
});

test("never treats a 95% text match as 95% certainty: a perfect raw score without calibration needs review", () => {
  const e = file("Star Harbor/Star Harbor v01 (2025).cbz", {
    Series: "Star Harbor",
    Number: "1",
    Publisher: "Seven Seas Entertainment",
    LanguageISO: "en",
    Year: 2025,
    Notes: `ISBN ${ISBN.a1}`,
  });
  const r = matchFile(
    e,
    [release({ isbn13: ISBN.a1 })],
    ctx({ importPlan: { validated: true, note: "plan" } }),
  );
  assert.ok(r.candidates[0].rawScore >= 0.95, String(r.candidates[0].rawScore));
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(gate(r, "calibrated-confidence").passed, false);
  assert.equal(gate(r, "candidate-margin").passed, false);
});

test("exact-ISBN rule: disabled by default, auto-approves only when enabled and every other gate passes", () => {
  const e = file(
    "Star Harbor v01.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  const candidates = [
    release({ isbn13: ISBN.a1 }),
    release({
      numberLabel: "2",
      isbn13: ISBN.a2,
      title: "Star Harbor, Vol. 2",
    }),
  ];
  assert.equal(
    matchFile(
      e,
      candidates,
      ctx({ importPlan: { validated: true, note: "plan" } }),
    ).decision,
    "NEEDS_REVIEW",
  );
  const approved = matchFile(e, candidates, ruleCtx());
  assert.equal(approved.decision, "AUTO_APPROVED");
  assert.equal(approved.rule, "exact-isbn");
  assert.equal(approved.candidates[0].candidate.isbn13, ISBN.a1);
  // Without a validated import plan (MANGA-009) the rule cannot apply.
  assert.equal(
    matchFile(e, candidates, ruleCtx({ importPlan: null })).decision,
    "NEEDS_REVIEW",
  );
});

test("exact-ISBN rule refusals, each on its own", () => {
  const base = { Series: "Star Harbor", Number: "1" };
  const cases: [string, ReturnType<typeof file>, CatalogCandidate, RegExp][] = [
    [
      "two ISBNs",
      file("Star Harbor v01.cbz", {
        ...base,
        Notes: `${ISBN.a1} ${ISBN.other}`,
      }),
      release({ isbn13: ISBN.a1 }),
      /valid ISBNs|conflict|failed/,
    ],
    [
      "invalid check digit too",
      file("Star Harbor v01.cbz", {
        ...base,
        Notes: `${ISBN.a1} 9781974700012`,
      }),
      release({ isbn13: ISBN.a1 }),
      /invalid check digit/,
    ],
    [
      "ISBN shared by another release",
      file("Star Harbor v01.cbz", base, { gtin: ISBN.a1 }),
      release({ isbn13: ISBN.a1, isbnSharedWith: 1 }),
      /same ISBN|conflicts|failed/,
    ],
    [
      "manual (non-publisher) release",
      file("Star Harbor v01.cbz", base, { gtin: ISBN.a1 }),
      release({ isbn13: ISBN.a1, authoritative: false, source: "manual" }),
      /publisher source|authoritative/,
    ],
    [
      "volume number disagrees",
      file(
        "Star Harbor v02.cbz",
        { Series: "Star Harbor", Number: "2" },
        { gtin: ISBN.a1 },
      ),
      release({ isbn13: ISBN.a1 }),
      /conflict|failed/,
    ],
    [
      "file has no volume number",
      file("Star Harbor.cbz", { Series: "Star Harbor" }, { gtin: ISBN.a1 }),
      release({ isbn13: ISBN.a1 }),
      /volume-identifiable/,
    ],
  ];
  for (const [name, e, c, why] of cases) {
    const r = matchFile(e, [c], ruleCtx());
    assert.equal(r.decision, "NEEDS_REVIEW", name);
    assert.ok(
      r.reasons.some((x) => why.test(x)),
      `${name}: ${r.reasons.join(" | ")}`,
    );
  }
});

test("hard gates: each gate fails on its own trigger", () => {
  const good = () =>
    file(
      "Star Harbor/Star Harbor v01.cbz",
      { Series: "Star Harbor", Number: "1", Publisher: "Seven Seas" },
      { gtin: ISBN.a1 },
    );
  const failing = (
    e: ReturnType<typeof file>,
    c: CatalogCandidate,
    over: Partial<MatchContext> = {},
  ) =>
    evaluateGates(
      e,
      matchFile(e, [c], ruleCtx(over)).candidates,
      0,
      ruleCtx(over),
    )
      .filter((g) => !g.passed)
      .map((g) => g.id);
  const uncalibrated = ["calibrated-confidence", "candidate-margin"];
  assert.deepEqual(failing(good(), release({ isbn13: ISBN.a1 })), uncalibrated);
  assert.deepEqual(failing(good(), release({ isbn13: ISBN.other })), [
    ...uncalibrated,
    "no-isbn-conflict",
  ]);
  assert.deepEqual(
    failing(
      file(
        "Other Title v01.cbz",
        { Series: "Star Harbor", Number: "1" },
        { gtin: ISBN.a1 },
      ),
      release({ isbn13: ISBN.a1 }),
    ),
    [...uncalibrated, "no-title-conflict"],
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1, numberLabel: "2" })),
    [...uncalibrated, "no-number-conflict", "volume-identifiable"],
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1, publisher: "Kodansha" })),
    [...uncalibrated, "no-publisher-conflict"],
  );
  assert.deepEqual(
    failing(
      file(
        "Star Harbor v01.cbz",
        { Series: "Star Harbor", Number: "1", LanguageISO: "ja" },
        { gtin: ISBN.a1 },
      ),
      release({ isbn13: ISBN.a1 }),
    ),
    [...uncalibrated, "no-language-conflict"],
  );
  assert.deepEqual(
    failing(
      file(
        "Star Harbor Omnibus v01.cbz",
        { Series: "Star Harbor", Number: "1" },
        { gtin: ISBN.a1 },
      ),
      release({ isbn13: ISBN.a1 }),
    ),
    [...uncalibrated, "no-edition-conflict", "edition-identifiable"],
  );
  // An omnibus candidate the file does not name as one: no conflict, but the edition is not identified.
  assert.deepEqual(
    failing(
      good(),
      release({
        isbn13: ISBN.a1,
        editionLabel: "omnibus",
        title: "Star Harbor Omnibus, Vol. 1",
      }),
    ),
    [...uncalibrated, "edition-identifiable"],
  );
  assert.deepEqual(
    failing(
      good(),
      release({
        isbn13: ISBN.a1,
        identityConflicts: [
          {
            field: "isbn",
            canonical: ISBN.a1,
            observed: ISBN.other,
            sourceUrl: null,
          },
        ],
      }),
    ),
    [...uncalibrated, "no-source-conflict"],
  );
  assert.deepEqual(
    failing(
      file("Star Harbor v01.cbz", null, { archive: "corrupt", gtin: ISBN.a1 }),
      release({ isbn13: ISBN.a1 }),
    ),
    [...uncalibrated, "archive-valid"],
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1 }), { byteDuplicates: 1 }),
    [...uncalibrated, "not-duplicate"],
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1 }), { heldBy: () => 1 }),
    [...uncalibrated, "not-duplicate"],
  );
  const missing = file(
    "Star Harbor v01.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1, missing: true },
  );
  assert.deepEqual(failing(missing, release({ isbn13: ISBN.a1 })), [
    ...uncalibrated,
    "path-valid",
  ]);
  assert.deepEqual(
    failing(
      good(),
      release({ isbn13: ISBN.a1, authoritative: false, source: "manual" }),
    ),
    [...uncalibrated, "authoritative-identity"],
  );
  assert.deepEqual(
    failing(
      good(),
      release({
        isbn13: ISBN.a1,
        authoritative: false,
        source: "manual",
        mapped: true,
      }),
    ),
    uncalibrated,
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1 }), { importPlan: null }),
    [...uncalibrated, "import-plan-validated"],
  );
  assert.deepEqual(
    failing(good(), release({ isbn13: ISBN.a1 }), {
      importPlan: { validated: false, note: "destination exists" },
    }),
    [...uncalibrated, "import-plan-validated"],
  );
});

test("calibrated gates: threshold and ambiguity margin", () => {
  // A hand-set model in which confidence rises steeply with the raw score and the margin.
  const model: CalibrationModel = {
    kind: "logistic",
    policyVersion: SCORING_POLICY.version,
    featureNames: [
      "rawScore",
      "margin",
      "missingRate",
      "conflicts",
      "sourceQuality",
    ],
    weights: [10, 20, 0, -10, 0],
    bias: -7,
  };
  const e = file(
    "Star Harbor/Star Harbor v01.cbz",
    { Series: "Star Harbor", Number: "1", Publisher: "Seven Seas" },
    { gtin: ISBN.a1 },
  );
  const sure = matchFile(
    e,
    [
      release({ isbn13: ISBN.a1 }),
      release({
        seriesTitle: "Moon Port",
        workTitle: "Moon Port",
        numberLabel: "4",
      }),
    ],
    ctx({ calibration: model, importPlan: { validated: true, note: "plan" } }),
  );
  assert.ok(sure.candidates[0].calibratedConfidence! >= 0.95);
  assert.equal(sure.decision, "AUTO_APPROVED");
  assert.equal(sure.rule, "calibrated");
  // Same file, two near-identical candidates: the margin is small and the decision is review.
  const twin = matchFile(
    e,
    [
      release({ isbn13: ISBN.a1 }),
      release({ isbn13: ISBN.a1, isbnSharedWith: 1, seriesId: "twin" }),
    ],
    ctx({ calibration: model, importPlan: { validated: true, note: "plan" } }),
  );
  assert.equal(twin.decision, "NEEDS_REVIEW");
  // Below the threshold.
  const weak = matchFile(
    file("Star Harbor.cbz", null),
    [release()],
    ctx({ calibration: model, importPlan: { validated: true, note: "plan" } }),
  );
  assert.equal(weak.decision, "NEEDS_REVIEW");
  assert.equal(gate(weak, "calibrated-confidence").passed, false);
  // A calibration for another scoring policy is ignored.
  const stale = matchFile(
    e,
    [release({ isbn13: ISBN.a1 })],
    ctx({ calibration: { ...model, policyVersion: "old" } }),
  );
  assert.equal(stale.calibrated, false);
  assert.equal(stale.candidates[0].calibratedConfidence, null);
});

// ---- Essential fixture cases (spec section 7) ----

test("fixture: same title from different publishers", () => {
  const a = release({ publisher: "Seven Seas Entertainment" });
  const b = release({
    publisher: "Kodansha USA",
    source: "kodansha",
    seriesId: "k",
    sourceUrl: "https://k.example/1",
  });
  const withPublisher = matchFile(
    file("Star Harbor v01.cbz", {
      Series: "Star Harbor",
      Number: "1",
      Publisher: "Kodansha",
    }),
    [a, b],
    ctx(),
  );
  assert.equal(withPublisher.candidates[0].candidate.publisher, "Kodansha USA");
  assert.ok(
    withPublisher.candidates[1].conflicts.some((c) => c.field === "publisher"),
  );
  const without = matchFile(file("Star Harbor v01.cbz"), [a, b], ctx());
  assert.equal(without.candidates[0].rawScore, without.candidates[1].rawScore);
  assert.equal(without.decision, "NEEDS_REVIEW");
});

test("fixture: English vs Japanese edition", () => {
  const ja = matchFile(
    file("Star Harbor v01.cbz", {
      Series: "Star Harbor",
      Number: "1",
      LanguageISO: "ja",
    }),
    [release()],
    ruleCtx(),
  );
  assert.equal(gate(ja, "no-language-conflict").passed, false);
  const jaCatalog = matchFile(
    file("Star Harbor v01.cbz", { Series: "Star Harbor", Number: "1" }),
    [release({ language: "ja" })],
    ruleCtx(),
  );
  assert.equal(gate(jaCatalog, "no-language-conflict").passed, false);
  assert.equal(jaCatalog.decision, "NEEDS_REVIEW");
});

test("fixture: omnibus vs single", () => {
  const single = release({ isbn13: ISBN.a1 });
  const omnibus = release({
    editionLabel: "omnibus",
    title: "Star Harbor Omnibus, Vol. 1",
    numberLabel: "1",
    isbn13: ISBN.omni,
    seriesId: "omni",
  });
  const plain = matchFile(
    file("Star Harbor v01.cbz", { Series: "Star Harbor", Number: "1" }),
    [single, omnibus],
    ctx(),
  );
  assert.equal(plain.candidates[0].candidate.releaseId, single.releaseId);
  assert.equal(
    plain.candidates[1].features.find((f) => f.signal === "edition")!.outcome,
    "partial",
  );
  const omni = matchFile(
    file("Star Harbor Omnibus v01.cbz", { Series: "Star Harbor", Number: "1" }),
    [single, omnibus],
    ctx(),
  );
  assert.equal(omni.candidates[0].candidate.releaseId, omnibus.releaseId);
  assert.ok(omni.candidates[1].conflicts.some((c) => c.field === "edition"));
  // An omnibus covering 1-3 is not single volume 1.
  const range = matchFile(
    file("Star Harbor Omnibus v01-03.cbz"),
    [
      single,
      release({ editionLabel: "omnibus", numberLabel: "1-3", seriesId: "o2" }),
    ],
    ctx(),
  );
  assert.equal(range.candidates[0].candidate.numberLabel, "1-3");
  assert.ok(range.candidates[1].conflicts.some((c) => c.field === "number"));
});

test("fixture: Vol. 01, v1, 001 and Vol 1.5 notations", () => {
  const v1 = release();
  const v15 = release({ numberLabel: "1.5", title: "Star Harbor, Vol. 1.5" });
  for (const name of [
    "Star Harbor Vol. 01.cbz",
    "Star Harbor v1.cbz",
    "Star Harbor 001.cbz",
  ]) {
    const r = matchFile(file(name), [v1, v15], ctx());
    assert.equal(r.candidates[0].candidate.releaseId, v1.releaseId, name);
    assert.equal(
      r.candidates[0].features.find((f) => f.signal === "number")!.outcome,
      "match",
      name,
    );
  }
  const half = matchFile(file("Star Harbor Vol 1.5.cbz"), [v1, v15], ctx());
  assert.equal(half.candidates[0].candidate.releaseId, v15.releaseId);
});

test("fixture: 'One Piece 01.cbz' style names", () => {
  const e = file("Pirate Sea 01.cbz");
  assert.equal(e.titles[0].value, "Pirate Sea");
  assert.equal(e.number?.value.label, "1");
  const r = matchFile(
    e,
    [release({ seriesTitle: "Pirate Sea", workTitle: "Pirate Sea" })],
    ctx(),
  );
  assert.equal(
    r.candidates[0].features.find((f) => f.signal === "title")!.outcome,
    "match",
  );
});

test("fixture: 'Series (2025) v02' takes the year as a tag, not the number", () => {
  const e = file("Star Harbor (2025) v02.cbz");
  assert.equal(e.number?.value.label, "2");
  assert.deepEqual(
    e.years.map((y) => y.value),
    [2025],
  );
  const r = matchFile(
    e,
    [release(), release({ numberLabel: "2", title: "Star Harbor, Vol. 2" })],
    ctx(),
  );
  assert.equal(r.candidates[0].candidate.numberLabel, "2");
});

test("fixture: 'Series Deluxe Edition 1'", () => {
  const e = file("Star Harbor Deluxe Edition 1.cbz");
  assert.equal(e.number?.value.label, "1");
  assert.deepEqual(
    e.editionTypes.map((t) => t.value),
    ["deluxe"],
  );
  const standard = release();
  const deluxe = release({
    editionLabel: "deluxe edition",
    title: "Star Harbor Deluxe Edition, Vol. 1",
    seriesId: "dlx",
  });
  const r = matchFile(e, [standard, deluxe], ctx());
  assert.equal(r.candidates[0].candidate.releaseId, deluxe.releaseId);
  assert.equal(gate(r, "no-edition-conflict").passed, true);
  assert.ok(r.candidates[1].conflicts.some((c) => c.field === "edition"));
});

test("fixture: variant covers are alternate copies, not auto-approved twice", () => {
  const e = file(
    "Star Harbor v01 (Variant Cover).cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  assert.deepEqual(e.editionTypes, []);
  const c = release({ isbn13: ISBN.a1 });
  assert.equal(matchFile(e, [c], ruleCtx()).decision, "AUTO_APPROVED");
  const second = matchFile(
    e,
    [c],
    ruleCtx({ heldBy: (id) => (id === c.releaseId ? 1 : 0) }),
  );
  assert.equal(second.decision, "NEEDS_REVIEW");
  assert.match(gate(second, "not-duplicate").detail, /already approved/);
});

test("fixture: two ISBNs in one file", () => {
  const e = file("Star Harbor v01.cbz", {
    Series: "Star Harbor",
    Number: "1",
    Notes: `Print ${ISBN.a1}; digital ${ISBN.other}`,
  });
  assert.equal(e.isbns.length, 2);
  const r = matchFile(e, [release({ isbn13: ISBN.a1 })], ruleCtx());
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(gate(r, "no-isbn-conflict").passed, false);
});

test("fixture: different series with similar English names", () => {
  const force = release({
    seriesTitle: "Fire Force",
    workTitle: "Fire Force",
    seriesId: "ff",
  });
  const punch = release({
    seriesTitle: "Fire Punch",
    workTitle: "Fire Punch",
    seriesId: "fp",
  });
  const r = matchFile(
    file("Fire Punch/Fire Punch v01.cbz"),
    [force, punch],
    ctx(),
  );
  assert.equal(r.candidates[0].candidate.seriesTitle, "Fire Punch");
  assert.ok(r.candidates[1].conflicts.some((c) => c.field === "title"));
  // Even with the rule on and the wrong series' ISBN, a title conflict blocks approval.
  const wrong = matchFile(
    file(
      "Fire Punch v01.cbz",
      { Series: "Fire Punch", Number: "1" },
      { gtin: ISBN.a1 },
    ),
    [release({ ...force, releaseId: force.releaseId, isbn13: ISBN.a1 })],
    ruleCtx(),
  );
  assert.equal(wrong.decision, "NEEDS_REVIEW");
});

test("fixture: one-shot without a volume number", () => {
  const oneShot = release({
    numberLabel: null,
    title: "Lone Lantern",
    seriesTitle: "Lone Lantern",
    workTitle: "Lone Lantern",
    isbn13: ISBN.b1,
  });
  const plain = matchFile(file("Lone Lantern.cbz"), [oneShot], ruleCtx());
  assert.equal(
    plain.candidates[0].features.find((f) => f.signal === "number")!.outcome,
    "match",
  );
  assert.equal(plain.decision, "NEEDS_REVIEW"); // title alone: no forced guess
  const withIsbn = matchFile(
    file("Lone Lantern.cbz", { Series: "Lone Lantern" }, { gtin: ISBN.b1 }),
    [oneShot],
    ruleCtx(),
  );
  assert.equal(withIsbn.decision, "AUTO_APPROVED");
  // A numbered series volume never matches a file with no number.
  const numbered = matchFile(file("Star Harbor.cbz"), [release()], ruleCtx());
  assert.equal(gate(numbered, "volume-identifiable").passed, false);
});

test("fixture: standalone volume vs chapter collection", () => {
  const e = file("Star Harbor c001-005.cbz");
  assert.equal(e.number, null);
  assert.equal(e.chapter?.value, "1-5");
  const r = matchFile(e, [release()], ruleCtx());
  assert.equal(gate(r, "no-number-conflict").passed, false);
  assert.match(gate(r, "no-number-conflict").detail, /chapters/);
});

test("fixture: missing or invalid ComicInfo falls back to path evidence", () => {
  const missing = file("Star Harbor/Star Harbor v01.cbz");
  assert.equal(missing.comicInfoStatus, "absent");
  const invalid = file("Star Harbor/Star Harbor v01.cbz", null, {
    status: "invalid",
  });
  assert.equal(invalid.comicInfoStatus, "invalid");
  for (const e of [missing, invalid]) {
    const r = matchFile(e, [release()], ctx());
    assert.equal(
      r.candidates[0].features.find((f) => f.signal === "title")!.outcome,
      "match",
    );
    assert.equal(r.decision, "NEEDS_REVIEW");
  }
});

test("fixture: a misleading filename is a conflict, even with a matching ISBN", () => {
  const e = file(
    "Moon Port v01.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  assert.equal(e.internalConflicts[0]?.field, "title");
  const r = matchFile(e, [release({ isbn13: ISBN.a1 })], ruleCtx());
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(gate(r, "no-title-conflict").passed, false);
  // Filename and ComicInfo disagree on the number.
  const n = file(
    "Star Harbor v02.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  assert.equal(
    matchFile(n, [release({ isbn13: ISBN.a1 })], ruleCtx()).decision,
    "NEEDS_REVIEW",
  );
});

test("fixture: a mismatched ISBN", () => {
  const r = matchFile(
    file(
      "Star Harbor v01.cbz",
      { Series: "Star Harbor", Number: "1" },
      { gtin: ISBN.other },
    ),
    [release({ isbn13: ISBN.a1 })],
    ruleCtx(),
  );
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(
    r.candidates[0].features.find((f) => f.signal === "isbn")!.outcome,
    "mismatch",
  );
});

test("fixture: duplicate copies", () => {
  const r = matchFile(
    file(
      "Star Harbor v01 copy.cbz",
      { Series: "Star Harbor", Number: "1" },
      { gtin: ISBN.a1 },
    ),
    [release({ isbn13: ISBN.a1 })],
    ruleCtx({ byteDuplicates: 1 }),
  );
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(gate(r, "not-duplicate").passed, false);
});

// ---- False-positive regressions ----

test("false positive: a strong title match with the wrong volume never approves", () => {
  const r = matchFile(
    file("Star Harbor/Star Harbor v03.cbz", {
      Series: "Star Harbor",
      Number: "3",
      Publisher: "Seven Seas",
    }),
    [release({ isbn13: ISBN.a1 })],
    ruleCtx(),
  );
  assert.equal(r.decision, "NEEDS_REVIEW");
});

test("false positive: a digital file is not matched to a print edition automatically", () => {
  const r = matchFile(
    file(
      "Star Harbor v01 (Digital).cbz",
      { Series: "Star Harbor", Number: "1" },
      { gtin: ISBN.a1 },
    ),
    [release({ isbn13: ISBN.a1, format: "print" })],
    ruleCtx(),
  );
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.equal(gate(r, "no-edition-conflict").passed, false);
});

test("false positive: an empty catalog gives review with no candidate", () => {
  const r = matchFile(file("Star Harbor v01.cbz"), [], ruleCtx());
  assert.equal(r.decision, "NEEDS_REVIEW");
  assert.deepEqual(r.reasons, ["no catalog candidate"]);
});

test("false positive: a shared title word alone is a weak partial at most", () => {
  const s = scoreCandidate(file("Star Wanderer v01.cbz"), release());
  const title = s.features.find((f) => f.signal === "title")!;
  assert.ok(title.value < 0.5, String(title.value));
  assert.ok(s.conflicts.some((c) => c.field === "title"));
});

test("field locks replace extracted evidence", () => {
  const e = file(
    "Wrong Name 07.cbz",
    { Series: "Wrong Name", Number: "7" },
    {
      locks: {
        series: "Star Harbor",
        number: "1",
        isbn: ISBN.a1,
        edition: "standard",
      },
    },
  );
  assert.deepEqual(
    e.titles.map((t) => [t.value, t.source]),
    [["Star Harbor", "lock"]],
  );
  assert.equal(e.number?.value.label, "1");
  assert.equal(e.isbns[0].value, ISBN.a1);
  assert.equal(e.internalConflicts.length, 0);
  const r = matchFile(
    e,
    [
      release({ isbn13: ISBN.a1 }),
      release({ editionLabel: "deluxe edition", isbn13: null, seriesId: "d" }),
    ],
    ruleCtx(),
  );
  assert.equal(r.decision, "AUTO_APPROVED");
  assert.ok(r.candidates[1].conflicts.some((c) => c.field === "edition"));
});

test("exactIsbnRuleHolds reports the first failed requirement", () => {
  const e = file("Star Harbor v01.cbz", { Series: "Star Harbor", Number: "1" });
  const r = matchFile(e, [release({ isbn13: ISBN.a1 })], ruleCtx());
  assert.match(
    exactIsbnRuleHolds(e, r.candidates[0], r.gates).reason,
    /0 valid ISBNs/,
  );
});

// ---- Calibration ----

test("Clopper-Pearson intervals match reference values", () => {
  const zero = clopperPearson(0, 60);
  assert.equal(zero.lower, 0);
  assert.ok(Math.abs(zero.upper - 0.0596) < 0.0005, String(zero.upper));
  const five = clopperPearson(5, 100);
  assert.ok(Math.abs(five.lower - 0.0164) < 0.0005, String(five.lower));
  assert.ok(Math.abs(five.upper - 0.1128) < 0.0005, String(five.upper));
  assert.deepEqual(clopperPearson(0, 0), { lower: 0, upper: 1 });
});

/** A deterministic generator for synthetic data. */
function generator(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
}

const features = (rawScore: number, sourceQuality = 1) => ({
  rawScore,
  margin: 0,
  missingRate: 0,
  conflicts: 0,
  sourceQuality,
});

/**
 * Synthetic labeled files from a known logistic process: one candidate per file, right with probability
 * sigmoid(-10 + 20 * raw). A right candidate is selected; a wrong one is rejected.
 */
function syntheticFiles(n: number, seed: number): LabeledFile[] {
  const rand = generator(seed);
  return Array.from({ length: n }, (_, i) => {
    const raw = rand();
    const right = rand() < 1 / (1 + Math.exp(-(-10 + 20 * raw)));
    return {
      fileId: `file-${i}`,
      candidates: [{ releaseId: "r1", features: features(raw) }],
      selectedReleaseId: right ? "r1" : null,
      rejectedReleaseIds: right ? [] : ["r1"],
      identityGatesPassed: true,
      groups: i % 5 === 0 ? ["omnibus"] : [],
    };
  });
}

const constantModel = (p: number): CalibrationModel => ({
  kind: "logistic",
  policyVersion: SCORING_POLICY.version,
  featureNames: [
    "rawScore",
    "margin",
    "missingRate",
    "conflicts",
    "sourceQuality",
  ],
  weights: [0, 0, 0, 0, 0],
  bias: Math.log(p / (1 - p)),
});

test("candidate-level examples: a selection labels every candidate, a rejection only itself", () => {
  const base = {
    candidates: [
      { releaseId: "a", features: features(0.9) },
      { releaseId: "b", features: features(0.5) },
      { releaseId: "c", features: features(0.2) },
    ],
    identityGatesPassed: true,
    groups: [],
  };
  const selected = examplesOf({
    ...base,
    fileId: "f1",
    selectedReleaseId: "b",
    rejectedReleaseIds: [],
  });
  assert.deepEqual(
    selected.map((e) => [e.id, e.label]),
    [
      ["f1:a", 0],
      ["f1:b", 1],
      ["f1:c", 0],
    ],
  );
  assert.equal(selected.filter((e) => e.label === 1).length, 1);
  const rejectedOnly = examplesOf({
    ...base,
    fileId: "f2",
    selectedReleaseId: null,
    rejectedReleaseIds: ["a"],
  });
  assert.deepEqual(
    rejectedOnly.map((e) => [e.id, e.label]),
    [["f2:a", 0]],
  );
});

test("the held-out split is by file and stable across reruns with the default seed", () => {
  const files = syntheticFiles(600, 7);
  const a = splitHeldOut(files, {
    fraction: 0.3,
    seed: SCORING_POLICY.version,
  });
  const b = splitHeldOut([...files].reverse(), {
    fraction: 0.3,
    seed: SCORING_POLICY.version,
  });
  assert.deepEqual(
    a.heldOut.map((f) => f.fileId).sort(),
    b.heldOut.map((f) => f.fileId).sort(),
  );
  assert.ok(
    a.heldOut.length > 120 && a.heldOut.length < 240,
    String(a.heldOut.length),
  );
  const first = calibrate(files, {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  const second = calibrate(files, {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  assert.equal(first.split.seed, SCORING_POLICY.version);
  assert.deepEqual(first.split, second.split);
  assert.deepEqual(first.evaluation, second.evaluation);
});

test("evaluation counts one runtime decision per held-out file", () => {
  const model: CalibrationModel = {
    ...constantModel(0.5),
    // Confidence follows source quality: 0.999 for an authoritative candidate, 0.001 otherwise.
    weights: [0, 0, 0, 0, 2 * Math.log(999)],
    bias: -Math.log(999),
  };
  const file = (fileId: string, over: Partial<LabeledFile>): LabeledFile => ({
    fileId,
    candidates: [{ releaseId: "a", features: features(0.9) }],
    selectedReleaseId: "a",
    rejectedReleaseIds: [],
    identityGatesPassed: true,
    groups: [],
    ...over,
  });
  const ev = evaluate(
    model,
    [
      // Accepted and right.
      file("one", {}),
      // Two confident candidates: the strongest alternative blocks it, though both pass the threshold.
      file("two", {
        candidates: [
          { releaseId: "a", features: features(0.9) },
          { releaseId: "b", features: features(0.8) },
        ],
      }),
      // The alternative that blocks is the third by raw score, not the second.
      file("three", {
        candidates: [
          { releaseId: "a", features: features(0.9) },
          { releaseId: "b", features: features(0.8, 0) },
          { releaseId: "c", features: features(0.7) },
        ],
      }),
      // Identity gates failed at labeling time: never accepted.
      file("gated", { identityGatesPassed: false }),
      // Accepted and wrong: the user selected another release.
      file("wrong", {
        candidates: [
          { releaseId: "a", features: features(0.9) },
          { releaseId: "b", features: features(0.1, 0) },
        ],
        selectedReleaseId: "b",
      }),
      // Top candidate neither selected nor rejected: accepted with no verified outcome, counted as a false acceptance.
      file("unknown", { selectedReleaseId: null, rejectedReleaseIds: ["z"] }),
    ],
    0.95,
  );
  assert.equal(ev.files, 5);
  assert.equal(ev.accepted, 3);
  assert.equal(ev.falseAcceptances, 1);
  assert.equal(ev.unverified, 1);
  assert.equal(ev.rate, 2 / 3);
  assert.deepEqual(
    ev.errors.map((e) => e.fileId),
    ["wrong"],
  );
  assert.equal(ev.falseRejections, 3);
  assert.equal(decisionOf(model, file("x", {}), 0.95).accepted, true);
});

test("calibration with too little evidence stays undemonstrated and auto-approval stays off", () => {
  const run = calibrate(syntheticFiles(40, 3), {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  assert.equal(run.demonstrated, false);
  assert.ok(run.reasons.some((r) => /training split/.test(r)));
  assert.ok(run.reasons.some((r) => /held-out split/.test(r)));
  const none = calibrate([], {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  assert.equal(none.model, null);
  assert.equal(none.demonstrated, false);
});

test("calibration reports reliability, a per-file false-acceptance rate with an interval, and groups", () => {
  const run = calibrate(syntheticFiles(4000, 11), {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  const ev = run.evaluation!;
  assert.equal(ev.reliability.length, 10);
  assert.equal(
    ev.reliability.reduce((s, b) => s + b.count, 0),
    ev.examples,
  );
  assert.equal(ev.examples, ev.files); // one candidate per file here
  assert.ok(ev.accepted >= 60, String(ev.accepted));
  assert.ok(
    ev.interval &&
      ev.interval.lower <= ev.rate! &&
      ev.rate! <= ev.interval.upper,
  );
  assert.ok(ev.groups.some((g) => g.group === "omnibus"));
  assert.equal(run.demonstrated, true, run.reasons.join("; "));
  // The same evidence at 0.999 needs a far tighter bound than this many files can show.
  const strict = calibrate(syntheticFiles(4000, 11), {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.999,
  });
  assert.equal(strict.demonstrated, false);
  assert.ok(strict.reasons.length > 0);
});

test("an overconfident model fails evaluation", () => {
  const files = syntheticFiles(3000, 5);
  const fitted = fitLogistic(files.flatMap(examplesOf), SCORING_POLICY.version);
  const ev = evaluate({ ...fitted, bias: fitted.bias + 4 }, files, 0.95);
  assert.ok(ev.ece! > 0.05);
  assert.ok(ev.rate! > 0.05);
  assert.equal(ev.errors.length, ev.falseAcceptances);
});

// ---- Review regressions (PR #17) ----

test("gates compare full-precision confidence: 0.94996 does not reach 0.95", () => {
  const e = file(
    "Star Harbor/Star Harbor v01.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  const r = matchFile(
    e,
    [release({ isbn13: ISBN.a1 })],
    ctx({
      calibration: constantModel(0.94996),
      importPlan: { validated: true, note: "plan" },
    }),
  );
  assert.ok(Math.abs(r.candidates[0].calibratedConfidence! - 0.94996) < 1e-9);
  assert.equal(gate(r, "calibrated-confidence").passed, false);
  assert.equal(r.decision, "NEEDS_REVIEW");
});

test("the margin gate checks the strongest alternative, not the second by raw score", () => {
  const model: CalibrationModel = {
    ...constantModel(0.5),
    weights: [0, 0, 0, 0, 2 * Math.log(399)],
    bias: -Math.log(399),
  };
  const e = file(
    "Star Harbor/Star Harbor v01.cbz",
    { Series: "Star Harbor", Number: "1" },
    { gtin: ISBN.a1 },
  );
  const r = matchFile(
    e,
    [
      release({ isbn13: ISBN.a1 }),
      release({ numberLabel: "2", authoritative: false, source: "manual" }),
      release({
        seriesTitle: "Moon Port",
        workTitle: "Moon Port",
        numberLabel: "5",
      }),
    ],
    ctx({ calibration: model, importPlan: { validated: true, note: "plan" } }),
  );
  assert.equal(r.candidates[1].candidate.authoritative, false);
  assert.ok(r.candidates[1].calibratedConfidence! < 0.05);
  assert.ok(r.candidates[2].calibratedConfidence! > 0.95);
  assert.equal(gate(r, "candidate-margin").passed, false);
  assert.equal(r.decision, "NEEDS_REVIEW");
});

test("the exact-ISBN rule needs the file to state a special edition", () => {
  const omnibus = release({
    editionLabel: "omnibus",
    title: "Star Harbor Omnibus, Vol. 1",
    isbn13: ISBN.omni,
  });
  const silent = matchFile(
    file(
      "Star Harbor v01.cbz",
      { Series: "Star Harbor", Number: "1" },
      { gtin: ISBN.omni },
    ),
    [omnibus],
    ruleCtx(),
  );
  assert.equal(silent.decision, "NEEDS_REVIEW");
  assert.ok(
    silent.reasons.some((x) =>
      /does not state the candidate's edition/.test(x),
    ),
    silent.reasons.join(" | "),
  );
  const stated = matchFile(
    file(
      "Star Harbor Omnibus v01.cbz",
      { Series: "Star Harbor", Number: "1" },
      { gtin: ISBN.omni },
    ),
    [omnibus],
    ruleCtx(),
  );
  assert.equal(stated.decision, "AUTO_APPROVED");
});

test("an edition lock keeps format words: a locked standard digital file still conflicts with print", () => {
  const e = file("Star Harbor v01 (Digital).cbz", null, {
    locks: { edition: "standard" },
  });
  assert.deepEqual(
    e.formats.map((f) => f.value),
    ["digital"],
  );
  const r = matchFile(e, [release({ format: "print" })], ruleCtx());
  assert.equal(gate(r, "no-edition-conflict").passed, false);
});

test("two ISBNs in a file conflict even when the candidate has no ISBN", () => {
  const e = file("Star Harbor v01.cbz", {
    Series: "Star Harbor",
    Number: "1",
    Notes: `${ISBN.a1} ${ISBN.other}`,
  });
  const r = matchFile(e, [release({ isbn13: null })], ruleCtx());
  assert.equal(gate(r, "no-isbn-conflict").passed, false);
});

test("a matching imprint does not mask a contradicting publisher", () => {
  const e = file("Star Harbor v01.cbz", {
    Series: "Star Harbor",
    Number: "1",
    Publisher: "Seven Seas",
    Imprint: "Kodansha",
  });
  const r = matchFile(e, [release({ publisher: "Kodansha USA" })], ruleCtx());
  assert.equal(gate(r, "no-publisher-conflict").passed, false);
  const imprintOnly = matchFile(
    file("Star Harbor v01.cbz", {
      Series: "Star Harbor",
      Number: "1",
      Imprint: "Kodansha",
    }),
    [release({ publisher: "Kodansha USA" })],
    ruleCtx(),
  );
  assert.equal(
    imprintOnly.candidates[0].features.find((f) => f.signal === "publisher")!
      .outcome,
    "match",
  );
});

// ---- Re-review regressions (PR #17, 7a9fe0a) ----

test("calibrated approval needs the file to state an omnibus: series and volume alone are not enough", () => {
  const omnibus = release({
    isbn13: ISBN.omni,
    editionLabel: "omnibus",
    title: "Star Harbor Omnibus, Vol. 1",
  });
  const plan = { validated: true, note: "synthetic plan" };
  const r = matchFile(
    file("Star Harbor/Star Harbor v01.cbz", null),
    [omnibus],
    ctx({ calibration: constantModel(0.999), importPlan: plan }),
  );
  assert.ok(r.candidates[0].calibratedConfidence! >= 0.95);
  assert.equal(gate(r, "no-edition-conflict").passed, true);
  assert.equal(gate(r, "edition-identifiable").passed, false);
  assert.equal(r.decision, "NEEDS_REVIEW");
  // The same file naming the omnibus passes the gate.
  const named = matchFile(
    file("Star Harbor/Star Harbor Omnibus v01.cbz", null),
    [omnibus],
    ctx({ calibration: constantModel(0.999), importPlan: plan }),
  );
  assert.equal(gate(named, "edition-identifiable").passed, true);
  assert.equal(named.decision, "AUTO_APPROVED");
});

test("calibration never certifies on acceptances whose outcome is unknown", () => {
  // Known-outcome files that alone would demonstrate the threshold (as in the reliability test above).
  const files = syntheticFiles(4000, 11);
  const base = calibrate(files, {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  assert.equal(base.demonstrated, true, base.reasons.join("; "));
  // Add confident files whose top candidate was neither selected nor rejected.
  const unknown: LabeledFile[] = Array.from({ length: 3000 }, (_, i) => ({
    fileId: `unknown-${i}`,
    candidates: [
      { releaseId: "r1", features: features(0.99) },
      { releaseId: "r2", features: features(0, 0) },
    ],
    selectedReleaseId: null,
    rejectedReleaseIds: ["r2"],
    identityGatesPassed: true,
    groups: [],
  }));
  const run = calibrate([...files, ...unknown], {
    policyVersion: SCORING_POLICY.version,
    threshold: 0.95,
  });
  const ev = run.evaluation!;
  assert.ok(ev.unverified > 0, String(ev.unverified));
  assert.equal(ev.rate, (ev.falseAcceptances + ev.unverified) / ev.accepted);
  assert.equal(run.demonstrated, false);
  assert.ok(
    run.reasons.some((r) => /without a verified outcome/.test(r)),
    run.reasons.join("; "),
  );
});
