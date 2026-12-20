// Calibration (spec section 7): turn the scorer's output into a probability of correctness, fitted on labeled
// approvals and rejections and judged only on a held-out set. Until `demonstrated` is true for the active model,
// calibrated confidence is null and every fuzzy match goes to review.
import { createHash } from "node:crypto";
import type { ScoredCandidate } from "./score.ts";

/** Per-candidate inputs of the calibration model: score, top-1 vs top-2 margin, missing fields, conflicts, source. */
export interface CalibrationFeatures {
  rawScore: number;
  /** This candidate's raw score minus the best other candidate's (negative below the top). */
  margin: number;
  missingRate: number;
  conflicts: number;
  sourceQuality: number;
}

export const FEATURE_NAMES = [
  "rawScore",
  "margin",
  "missingRate",
  "conflicts",
  "sourceQuality",
] as const satisfies readonly (keyof CalibrationFeatures)[];

export function calibrationFeatures(
  ranked: ScoredCandidate[],
  index: number,
): CalibrationFeatures {
  const self = ranked[index];
  const others = ranked.filter((_, i) => i !== index).map((r) => r.rawScore);
  const best = others.length ? Math.max(...others) : 0;
  return {
    rawScore: self.rawScore,
    margin: Math.round((self.rawScore - best) * 10000) / 10000,
    missingRate: self.missingRate,
    conflicts: Math.min(self.conflicts.length, 5) / 5,
    sourceQuality: self.candidate.authoritative ? 1 : 0,
  };
}

/** One candidate-level training example: was this candidate the file's right release? */
export interface LabeledExample {
  id: string;
  label: 0 | 1;
  features: CalibrationFeatures;
}

/**
 * The review outcome of one file, with the full raw-ranked candidate list the scorer produced at the time. It holds at
 * most one approved release, so correcting a selection replaces the earlier approval instead of adding a second one.
 */
export interface LabeledFile {
  fileId: string;
  /** Candidates in raw-score order, as the runtime decision sees them. */
  candidates: { releaseId: string; features: CalibrationFeatures }[];
  /** The release the user selected, or null when the user only rejected candidates. */
  selectedReleaseId: string | null;
  rejectedReleaseIds: string[];
  /** Whether the top candidate passed every identity gate (decide.ts IDENTITY_GATES) when the file was labeled. */
  identityGatesPassed: boolean;
  /** Reporting groups such as "omnibus", "ambiguous" or "no-isbn"; each gets its own false-acceptance rate. */
  groups: string[];
}

export interface CalibrationModel {
  kind: "logistic";
  policyVersion: string;
  featureNames: readonly string[];
  weights: number[];
  bias: number;
}

const vector = (f: CalibrationFeatures) => FEATURE_NAMES.map((n) => f[n]);
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function predict(model: CalibrationModel, f: CalibrationFeatures) {
  const x = vector(f);
  return sigmoid(
    model.bias + model.weights.reduce((s, w, i) => s + w * x[i], 0),
  );
}

/**
 * Candidate-level examples of a file. With a selection, every candidate is labeled (exactly one release is right);
 * without one, only the rejected candidates are known, and they are negatives.
 */
export function examplesOf(file: LabeledFile): LabeledExample[] {
  return file.candidates.flatMap((c) => {
    const label: 0 | 1 | null =
      file.selectedReleaseId !== null
        ? c.releaseId === file.selectedReleaseId
          ? 1
          : 0
        : file.rejectedReleaseIds.includes(c.releaseId)
          ? 0
          : null;
    return label === null
      ? []
      : [{ id: `${file.fileId}:${c.releaseId}`, label, features: c.features }];
  });
}

/**
 * Deterministic split by file. The seed defaults to the scoring-policy version, so a file stays on the same side of
 * the split across reruns and a held-out file is never later used for training.
 */
export function splitHeldOut(
  files: LabeledFile[],
  options: { fraction: number; seed: string },
) {
  const train: LabeledFile[] = [];
  const heldOut: LabeledFile[] = [];
  for (const f of files) {
    const h = createHash("sha256")
      .update(`${options.seed}:${f.fileId}`)
      .digest();
    (h.readUInt32BE(0) / 2 ** 32 < options.fraction ? heldOut : train).push(f);
  }
  return { train, heldOut };
}

/**
 * The runtime decision for one file under a model (decide.ts): the top raw-ranked candidate is accepted when its
 * identity gates pass, its confidence reaches the threshold and the strongest alternative is at most 1 - threshold.
 */
export function decisionOf(
  model: CalibrationModel,
  file: LabeledFile,
  threshold: number,
) {
  const p = file.candidates.map((c) => predict(model, c.features));
  if (!p.length) return { accepted: false, top: null, confidence: null };
  const strongest = p.length > 1 ? Math.max(...p.slice(1)) : 0;
  return {
    accepted:
      file.identityGatesPassed &&
      p[0] >= threshold &&
      strongest <= 1 - threshold,
    top: file.candidates[0].releaseId,
    confidence: p[0],
  };
}

function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++)
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const p = m[col][col];
    if (Math.abs(p) < 1e-12) throw Error("singular calibration system");
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r][col] / p;
      for (let k = col; k <= n; k++) m[r][k] -= f * m[col][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** L2-regularized logistic regression fitted by Newton's method; deterministic for the same examples. */
export function fitLogistic(
  examples: LabeledExample[],
  policyVersion: string,
  options: { l2?: number; iterations?: number } = {},
): CalibrationModel {
  const l2 = options.l2 ?? 1;
  const d = FEATURE_NAMES.length + 1;
  let beta = new Array<number>(d).fill(0);
  const rows = examples.map((e) => [1, ...vector(e.features)]);
  for (let iter = 0; iter < (options.iterations ?? 50); iter++) {
    const grad = new Array<number>(d).fill(0);
    const hess = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    rows.forEach((x, n) => {
      const p = sigmoid(x.reduce((s, v, i) => s + v * beta[i], 0));
      const w = p * (1 - p);
      for (let i = 0; i < d; i++) {
        grad[i] += (examples[n].label - p) * x[i];
        for (let j = 0; j < d; j++) hess[i][j] += w * x[i] * x[j];
      }
    });
    for (let i = 1; i < d; i++) {
      grad[i] -= l2 * beta[i];
      hess[i][i] += l2;
    }
    hess[0][0] += 1e-9;
    const step = solve(hess, grad);
    beta = beta.map((b, i) => b + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return {
    kind: "logistic",
    policyVersion,
    featureNames: FEATURE_NAMES,
    weights: beta.slice(1),
    bias: beta[0],
  };
}

function binomialCdf(k: number, n: number, p: number) {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let logTerm = n * Math.log(1 - p);
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log((n - i + 1) / i) + Math.log(p) - Math.log(1 - p);
    sum += Math.exp(logTerm);
  }
  return Math.min(1, sum);
}

function bisect(f: (p: number) => number, target: number) {
  // f is decreasing in p.
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Exact (Clopper-Pearson) two-sided interval for k events in n trials. */
export function clopperPearson(k: number, n: number, confidence = 0.95) {
  const alpha = 1 - confidence;
  if (n === 0) return { lower: 0, upper: 1 };
  // Lower bound: P(X >= k) = alpha/2, i.e. P(X <= k-1) = 1 - alpha/2.
  const lower =
    k === 0 ? 0 : bisect((p) => binomialCdf(k - 1, n, p), 1 - alpha / 2);
  const upper = k === n ? 1 : bisect((p) => binomialCdf(k, n, p), alpha / 2);
  return { lower, upper };
}

export interface ReliabilityBin {
  lower: number;
  upper: number;
  count: number;
  meanPredicted: number | null;
  observedRate: number | null;
}

export interface RateWithInterval {
  /** Held-out files the runtime decision would approve automatically, whether or not their outcome is verified. */
  accepted: number;
  /** Of those, files whose top candidate is known not to be the right release. */
  falseAcceptances: number;
  /**
   * Of those, files whose top candidate's correctness is unknown (neither selected nor rejected). They are never
   * assumed right: `rate` and `interval` count each one as a false acceptance, and any one blocks demonstration.
   */
  unverified: number;
  /** (falseAcceptances + unverified) / accepted: the worst case over the unverified acceptances. */
  rate: number | null;
  interval: {
    lower: number;
    upper: number;
    confidence: 0.95;
    method: "clopper-pearson";
  } | null;
}

export interface Evaluation extends RateWithInterval {
  threshold: number;
  /** Held-out files whose top candidate's correctness is known (a selection, or the top candidate rejected). */
  files: number;
  /** Candidate-level held-out examples behind the reliability data. */
  examples: number;
  positives: number;
  negatives: number;
  brier: number | null;
  /** Expected calibration error over the ten bins. */
  ece: number | null;
  reliability: ReliabilityBin[];
  /** Held-out files whose top candidate was right but which the decision would send to review. */
  falseRejections: number;
  groups: ({ group: string } & RateWithInterval)[];
  /** Held-out false acceptances, for error analysis. */
  errors: {
    fileId: string;
    releaseId: string;
    confidence: number;
    groups: string[];
  }[];
}

function rate(
  accepted: number,
  falseAcceptances: number,
  unverified: number,
): RateWithInterval {
  if (!accepted)
    return {
      accepted,
      falseAcceptances,
      unverified,
      rate: null,
      interval: null,
    };
  const worst = falseAcceptances + unverified;
  const ci = clopperPearson(worst, accepted);
  return {
    accepted,
    falseAcceptances,
    unverified,
    rate: worst / accepted,
    interval: { ...ci, confidence: 0.95, method: "clopper-pearson" },
  };
}

/** Whether the top candidate of a labeled file is known right (true), known wrong (false) or unknown (null). */
function topCorrect(file: LabeledFile): boolean | null {
  const top = file.candidates[0]?.releaseId;
  if (top === undefined) return null;
  if (file.selectedReleaseId !== null) return top === file.selectedReleaseId;
  return file.rejectedReleaseIds.includes(top) ? false : null;
}

/**
 * Evaluates a model on held-out files. Reliability, Brier score and ECE describe the candidate-level probabilities.
 * The false-acceptance rate and its interval count one runtime decision per file, so the trials are files and labels
 * of one file never count as independent trials. Every held-out file the decision accepts is a trial, including one
 * whose outcome is unknown; such a file counts as a false acceptance, never as a right one.
 */
export function evaluate(
  model: CalibrationModel,
  heldOut: LabeledFile[],
  threshold: number,
): Evaluation {
  const examples = heldOut.flatMap(examplesOf);
  const scored = examples.map((e) => ({ e, p: predict(model, e.features) }));
  const bins: ReliabilityBin[] = Array.from({ length: 10 }, (_, i) => ({
    lower: i / 10,
    upper: (i + 1) / 10,
    count: 0,
    meanPredicted: null,
    observedRate: null,
  }));
  const sums = bins.map(() => ({ p: 0, y: 0 }));
  for (const { e, p } of scored) {
    const i = Math.min(9, Math.floor(p * 10));
    bins[i].count++;
    sums[i].p += p;
    sums[i].y += e.label;
  }
  let ece = 0;
  bins.forEach((b, i) => {
    if (!b.count) return;
    b.meanPredicted = sums[i].p / b.count;
    b.observedRate = sums[i].y / b.count;
    ece +=
      (b.count / scored.length) * Math.abs(b.meanPredicted - b.observedRate);
  });

  const decided = heldOut.map((file) => ({
    file,
    correct: topCorrect(file),
    decision: decisionOf(model, file, threshold),
  }));
  const accepted = decided.filter((d) => d.decision.accepted);
  const errors = accepted.filter((d) => d.correct === false);
  const unverified = accepted.filter((d) => d.correct === null);
  const groupNames = [...new Set(decided.flatMap((d) => d.file.groups))].sort();
  return {
    threshold,
    files: decided.filter((d) => d.correct !== null).length,
    examples: scored.length,
    positives: examples.filter((e) => e.label === 1).length,
    negatives: examples.filter((e) => e.label === 0).length,
    brier: scored.length
      ? scored.reduce((s, { e, p }) => s + (p - e.label) ** 2, 0) /
        scored.length
      : null,
    ece: scored.length ? ece : null,
    reliability: bins,
    ...rate(accepted.length, errors.length, unverified.length),
    falseRejections: decided.filter(
      (d) => d.correct === true && !d.decision.accepted,
    ).length,
    groups: groupNames.map((group) => {
      const inGroup = accepted.filter((d) => d.file.groups.includes(group));
      return {
        group,
        ...rate(
          inGroup.length,
          inGroup.filter((d) => d.correct === false).length,
          inGroup.filter((d) => d.correct === null).length,
        ),
      };
    }),
    errors: errors.map((d) => ({
      fileId: d.file.fileId,
      releaseId: d.decision.top!,
      confidence: d.decision.confidence!,
      groups: d.file.groups,
    })),
  };
}

/** What a calibration must show before its confidence may be used. Fixed in code: not lowered by configuration. */
export const CALIBRATION_REQUIREMENTS = {
  minTraining: 200,
  minTrainingPerLabel: 50,
  /** Held-out files whose top candidate's correctness is known. */
  minHeldOutFiles: 100,
  minHeldOutPerOutcome: 25,
  /** Held-out files the runtime decision accepts whose top candidate is verified right or wrong. */
  minAccepted: 60,
  maxEce: 0.05,
} as const;

export interface CalibrationRun {
  policyVersion: string;
  threshold: number;
  split: {
    seed: string;
    fraction: number;
    trainFiles: number;
    heldOutFiles: number;
    trainExamples: number;
  };
  model: CalibrationModel | null;
  evaluation: Evaluation | null;
  demonstrated: boolean;
  reasons: string[];
}

/**
 * Fits on the training files and evaluates on the held-out files. `demonstrated` requires enough data on both sides,
 * at least `minAccepted` held-out files accepted by the runtime decision with a verified outcome, no accepted held-out
 * file without one, the upper bound of the 95% interval of their
 * false-acceptance rate no higher than 1 - threshold, every reported group's observed rate within that bound, and a
 * small calibration error.
 */
export function calibrate(
  files: LabeledFile[],
  options: {
    policyVersion: string;
    threshold: number;
    seed?: string;
    fraction?: number;
  },
): CalibrationRun {
  const fraction = options.fraction ?? 0.3;
  const seed = options.seed ?? options.policyVersion;
  const req = CALIBRATION_REQUIREMENTS;
  const { train, heldOut } = splitHeldOut(files, { fraction, seed });
  const trainExamples = train.flatMap(examplesOf);
  const run: CalibrationRun = {
    policyVersion: options.policyVersion,
    threshold: options.threshold,
    split: {
      seed,
      fraction,
      trainFiles: train.length,
      heldOutFiles: heldOut.length,
      trainExamples: trainExamples.length,
    },
    model: null,
    evaluation: null,
    demonstrated: false,
    reasons: [],
  };
  const count = (label: 0 | 1) =>
    trainExamples.filter((e) => e.label === label).length;
  if (
    trainExamples.length < req.minTraining ||
    count(1) < req.minTrainingPerLabel ||
    count(0) < req.minTrainingPerLabel
  )
    run.reasons.push(
      `training split has ${trainExamples.length} labeled candidates (${count(1)} right, ${count(0)} wrong); needs ${req.minTraining} with ${req.minTrainingPerLabel} of each`,
    );
  const outcomes = heldOut
    .map(topCorrect)
    .filter((c): c is boolean => c !== null);
  const right = outcomes.filter(Boolean).length;
  const wrong = outcomes.length - right;
  if (
    outcomes.length < req.minHeldOutFiles ||
    right < req.minHeldOutPerOutcome ||
    wrong < req.minHeldOutPerOutcome
  )
    run.reasons.push(
      `held-out split has ${outcomes.length} files with a known outcome (${right} top candidates right, ${wrong} wrong); needs ${req.minHeldOutFiles} with ${req.minHeldOutPerOutcome} of each`,
    );
  if (!count(1) || !count(0)) {
    run.reasons.push("both approvals and rejections are needed to fit a model");
    return run;
  }
  run.model = fitLogistic(trainExamples, options.policyVersion);
  const ev = evaluate(run.model, heldOut, options.threshold);
  run.evaluation = ev;
  const allowed = 1 - options.threshold;
  const verifiedAccepted = ev.accepted - ev.unverified;
  if (verifiedAccepted < req.minAccepted)
    run.reasons.push(
      `${verifiedAccepted} held-out files with a verified outcome would be approved automatically; needs ${req.minAccepted}`,
    );
  if (ev.unverified)
    run.reasons.push(
      `${ev.unverified} held-out files would be approved automatically without a verified outcome; select or reject their top candidates before certifying the threshold`,
    );
  if (ev.interval && ev.interval.upper > allowed + 1e-12)
    run.reasons.push(
      `false-acceptance rate ${ev.falseAcceptances + ev.unverified}/${ev.accepted} files (${ev.unverified} unverified counted as false), 95% upper bound ${ev.interval.upper.toFixed(4)} exceeds ${allowed.toFixed(4)}`,
    );
  if (ev.ece === null || ev.ece > req.maxEce)
    run.reasons.push(
      `expected calibration error ${ev.ece?.toFixed(4) ?? "n/a"} exceeds ${req.maxEce}`,
    );
  for (const g of ev.groups)
    if (g.rate !== null && g.rate > allowed + 1e-12)
      run.reasons.push(
        `group '${g.group}' false-acceptance rate ${g.falseAcceptances + g.unverified}/${g.accepted} exceeds ${allowed.toFixed(4)}`,
      );
  run.demonstrated = run.reasons.length === 0;
  return run;
}
