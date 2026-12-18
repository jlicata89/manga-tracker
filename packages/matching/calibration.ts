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

export interface LabeledExample {
  id: string;
  /** Examples sharing a key (labels of one file) always land on the same side of the split. */
  splitKey: string;
  label: 0 | 1;
  features: CalibrationFeatures;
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

/** Deterministic split by hashing each example's split key with the seed. */
export function splitHeldOut(
  examples: LabeledExample[],
  options: { fraction: number; seed: string },
) {
  const train: LabeledExample[] = [];
  const heldOut: LabeledExample[] = [];
  for (const e of examples) {
    const h = createHash("sha256")
      .update(`${options.seed}:${e.splitKey}`)
      .digest();
    (h.readUInt32BE(0) / 2 ** 32 < options.fraction ? heldOut : train).push(e);
  }
  return { train, heldOut };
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
  accepted: number;
  falseAcceptances: number;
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
  examples: number;
  positives: number;
  negatives: number;
  brier: number | null;
  /** Expected calibration error over the ten bins. */
  ece: number | null;
  reliability: ReliabilityBin[];
  falseRejections: number;
  groups: ({ group: string } & RateWithInterval)[];
  /** Held-out false acceptances, for error analysis. */
  errors: { id: string; predicted: number; groups: string[] }[];
}

function rate(accepted: number, falseAcceptances: number): RateWithInterval {
  if (!accepted)
    return { accepted, falseAcceptances, rate: null, interval: null };
  const ci = clopperPearson(falseAcceptances, accepted);
  return {
    accepted,
    falseAcceptances,
    rate: falseAcceptances / accepted,
    interval: { ...ci, confidence: 0.95, method: "clopper-pearson" },
  };
}

export function evaluate(
  model: CalibrationModel,
  heldOut: LabeledExample[],
  threshold: number,
): Evaluation {
  const scored = heldOut.map((e) => ({ e, p: predict(model, e.features) }));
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
  const accepted = scored.filter((s) => s.p >= threshold);
  const errors = accepted.filter((s) => s.e.label === 0);
  const groupNames = [...new Set(heldOut.flatMap((e) => e.groups))].sort();
  return {
    threshold,
    examples: scored.length,
    positives: heldOut.filter((e) => e.label === 1).length,
    negatives: heldOut.filter((e) => e.label === 0).length,
    brier: scored.length
      ? scored.reduce((s, { e, p }) => s + (p - e.label) ** 2, 0) /
        scored.length
      : null,
    ece: scored.length ? ece : null,
    reliability: bins,
    ...rate(accepted.length, errors.length),
    falseRejections: scored.filter((s) => s.p < threshold && s.e.label === 1)
      .length,
    groups: groupNames.map((group) => {
      const inGroup = accepted.filter((s) => s.e.groups.includes(group));
      return {
        group,
        ...rate(inGroup.length, inGroup.filter((s) => s.e.label === 0).length),
      };
    }),
    errors: errors.map((s) => ({
      id: s.e.id,
      predicted: s.p,
      groups: s.e.groups,
    })),
  };
}

/** What a calibration must show before its confidence may be used. Fixed in code: not lowered by configuration. */
export const CALIBRATION_REQUIREMENTS = {
  minTraining: 200,
  minTrainingPerLabel: 50,
  minHeldOut: 100,
  minHeldOutPerLabel: 25,
  minAccepted: 60,
  maxEce: 0.05,
} as const;

export interface CalibrationRun {
  policyVersion: string;
  threshold: number;
  split: { seed: string; fraction: number; train: number; heldOut: number };
  model: CalibrationModel | null;
  evaluation: Evaluation | null;
  demonstrated: boolean;
  reasons: string[];
}

/**
 * Fits on the training split and evaluates on the held-out split. `demonstrated` requires enough data on both
 * sides, the upper bound of the 95% interval of the false-acceptance rate at the threshold no higher than
 * 1 − threshold, every reported group's observed rate within that bound, and a small calibration error.
 */
export function calibrate(
  examples: LabeledExample[],
  options: {
    policyVersion: string;
    threshold: number;
    seed: string;
    fraction?: number;
  },
): CalibrationRun {
  const fraction = options.fraction ?? 0.3;
  const req = CALIBRATION_REQUIREMENTS;
  const { train, heldOut } = splitHeldOut(examples, {
    fraction,
    seed: options.seed,
  });
  const run: CalibrationRun = {
    policyVersion: options.policyVersion,
    threshold: options.threshold,
    split: {
      seed: options.seed,
      fraction,
      train: train.length,
      heldOut: heldOut.length,
    },
    model: null,
    evaluation: null,
    demonstrated: false,
    reasons: [],
  };
  const count = (list: LabeledExample[], label: 0 | 1) =>
    list.filter((e) => e.label === label).length;
  if (
    train.length < req.minTraining ||
    count(train, 1) < req.minTrainingPerLabel ||
    count(train, 0) < req.minTrainingPerLabel
  )
    run.reasons.push(
      `training split has ${train.length} examples (${count(train, 1)} approvals, ${count(train, 0)} rejections); needs ${req.minTraining} with ${req.minTrainingPerLabel} of each`,
    );
  if (
    heldOut.length < req.minHeldOut ||
    count(heldOut, 1) < req.minHeldOutPerLabel ||
    count(heldOut, 0) < req.minHeldOutPerLabel
  )
    run.reasons.push(
      `held-out split has ${heldOut.length} examples (${count(heldOut, 1)} approvals, ${count(heldOut, 0)} rejections); needs ${req.minHeldOut} with ${req.minHeldOutPerLabel} of each`,
    );
  if (!count(train, 1) || !count(train, 0)) {
    run.reasons.push("both approvals and rejections are needed to fit a model");
    return run;
  }
  run.model = fitLogistic(train, options.policyVersion);
  const ev = evaluate(run.model, heldOut, options.threshold);
  run.evaluation = ev;
  const allowed = 1 - options.threshold;
  if (ev.accepted < req.minAccepted)
    run.reasons.push(
      `${ev.accepted} held-out examples reach the threshold; needs ${req.minAccepted}`,
    );
  if (ev.interval && ev.interval.upper > allowed + 1e-12)
    run.reasons.push(
      `false-acceptance rate ${ev.falseAcceptances}/${ev.accepted}, 95% upper bound ${ev.interval.upper.toFixed(4)} exceeds ${allowed.toFixed(4)}`,
    );
  if (ev.ece === null || ev.ece > req.maxEce)
    run.reasons.push(
      `expected calibration error ${ev.ece?.toFixed(4) ?? "n/a"} exceeds ${req.maxEce}`,
    );
  for (const g of ev.groups)
    if (g.rate !== null && g.rate > allowed + 1e-12)
      run.reasons.push(
        `group '${g.group}' false-acceptance rate ${g.falseAcceptances}/${g.accepted} exceeds ${allowed.toFixed(4)}`,
      );
  run.demonstrated = run.reasons.length === 0;
  return run;
}
