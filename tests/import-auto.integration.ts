import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";
import type { ImportView } from "../packages/importer/service";
import {
  FEATURE_NAMES,
  type CalibrationModel,
} from "../packages/matching/calibration";
import {
  buildZip,
  comicInfo,
  pages,
  tempWorkspace,
} from "./support/zip-builder";

// This exercises runtime policy, not calibration quality. The synthetic model
// exists only inside the disposable schema. No reconciliation requests go to Redis.
test("automatic import requires both opt-ins, calibrated confidence, current gates and a safe destination", async (t) => {
  const dir = await tempWorkspace();
  t.after(dir.cleanup);
  const inbox = dir.path("inbox");
  const output = dir.path("out");
  await mkdir(inbox);
  await mkdir(output);

  const url = new URL(process.env.DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = "verify_import_auto_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  t.after(async () => {
    try {
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
    } finally {
      await admin.end();
    }
  });
  url.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, {
    DATABASE_URL: url.href,
    IMPORT_OUTPUT_ROOT: output,
    IMPORT_NAME_TEMPLATE: "{title}.cbz",
    IMPORT_STABLE_SCANS: "2",
    IMPORT_STABLE_MS: "0",
    IMPORT_AUTO_APPROVE: "true",
    IMPORT_WRITE_ENABLED: "true",
  });
  delete process.env.IMPORT_QUARANTINE_ROOT;
  const { pool } = await import("../packages/db/index");
  assert.equal(
    (await pool.query("SELECT current_schema() AS name")).rows[0].name,
    schema,
  );
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
  const { ingest } = await import("../packages/db/catalog");
  const { addRoot } = await import("../packages/library/roots");
  const { getImport, listImports } =
    await import("../packages/importer/service");
  const { SCORING_POLICY } = await import("../packages/matching/score");
  const { getSettings, updateSettings, activateCalibration, storedMatch } =
    await import("../packages/matching/service");
  const { reconcileInboxes } = await import("../apps/worker/inbox");
  const { buildApp } = await import("../apps/api/app");
  const app = await buildApp();
  t.after(() => app.close());
  const origin = process.env.APP_URL!;
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    headers: { origin },
    payload: { password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(login.statusCode, 200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0];

  const title = "Star Harbor Vol. 1";
  const name = title + ".cbz";
  const source = dir.path("inbox/" + name);
  const target = dir.path("out/" + name);
  const bytes = buildZip([
    ...pages(2),
    comicInfo(
      "<ComicInfo><Series>Star Harbor</Series><Number>1</Number><Writer>Test Author</Writer></ComicInfo>",
    ),
  ]);
  const release = await ingest(
    "seven-seas",
    "1",
    {
      seriesId: "star-harbor",
      productId: "star-harbor-1",
      series: "Star Harbor",
      publisher: "Seven Seas Entertainment",
      title,
      language: "en",
      market: "US",
      format: "print",
      edition: "Publisher edition",
      number: "1",
      isbn: null,
      date: "2025-03-04",
      precision: "day",
      dateKind: "publication",
      status: "released",
      sourceUrl: "https://publisher.example/star-harbor-1",
      coverUrl: null,
      description: null,
    },
    "2026-12-01T00:00:00.000Z",
  );
  await addRoot({ label: "test", path: inbox, kind: "inbox" });
  await writeFile(source, bytes);

  // One candidate and a constant logit isolate the probability cutoff. Use
  // normal activation so the policy version and threshold checks still run.
  async function activate(confidence: number) {
    const { threshold } = await getSettings();
    const model: CalibrationModel = {
      kind: "logistic",
      policyVersion: SCORING_POLICY.version,
      featureNames: FEATURE_NAMES,
      weights: FEATURE_NAMES.map(() => 0),
      bias: Math.log(confidence / (1 - confidence)),
    };
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO ${schema}.calibration_runs(policy_version, threshold, split, model, demonstrated, created_by)
       VALUES ($1, $2, '{"synthetic":true}', $3, true, 'import-auto-test') RETURNING id`,
      [model.policyVersion, threshold, model],
    );
    const { activeCalibration } = await activateCalibration(rows[0].id);
    assert.equal(activeCalibration?.id, rows[0].id);
  }

  async function retry(job: ImportView) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/reviews/" + job.id + "/retry",
      headers: { origin, cookie, "idempotency-key": randomUUID() },
      payload: { revision: job.revision },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().state, "STABILIZING");
    await reconcileInboxes();
    await reconcileInboxes();
    return getImport(job.id);
  }

  async function review(
    job: ImportView,
    confidence: number | null,
    failed: string[],
  ) {
    assert.equal(job.state, "NEEDS_REVIEW", JSON.stringify(job));
    assert.equal(job.attempts, 0);
    const match = await storedMatch(job.fileId);
    const settings = await getSettings();
    assert.equal(match.decision, "NEEDS_REVIEW");
    assert.equal(match.threshold, settings.threshold);
    assert.equal(match.calibrationId, settings.activeCalibration?.id ?? null);
    assert.equal(match.candidates.length, 1);
    assert.equal(match.candidates[0].releaseId, release);
    const actual = match.candidates[0].calibratedConfidence;
    if (confidence === null) assert.equal(actual, null);
    else assert.ok(actual !== null && Math.abs(actual - confidence) < 1e-12);
    // Standalone matching always leaves the final filesystem gate closed.
    assert.deepEqual(
      match.gates.filter((g) => !g.passed).map((g) => g.id),
      [...failed, "import-plan-validated"],
    );
    assert.deepEqual(await readFile(source), bytes);
  }

  await reconcileInboxes();
  await reconcileInboxes();
  const first = await listImports({ cursor: 0, limit: 2 });
  assert.equal(first.items.length, 1);
  let job = first.items[0];
  await review(job, null, ["calibrated-confidence", "candidate-margin"]);

  await activate(0.949);
  job = await retry(job);
  await review(job, 0.949, ["calibrated-confidence"]);
  assert.deepEqual(await readdir(output), []);

  // A raised threshold retires the previous model. Even an active 0.97
  // calibration with a 0.96 prediction fails the live matching gate.
  const raised = await updateSettings({ threshold: 0.97 });
  assert.equal(raised.activeCalibration, null);
  await activate(0.96);
  job = await retry(job);
  await review(job, 0.96, ["calibrated-confidence"]);
  assert.equal(job.errorCode, "manual_review_required");

  // A confirmed lower setting cannot relax the importer's own minimum.
  await updateSettings({
    threshold: 0.94,
    confirmLowerThreshold: true,
    reason: "Exercise the importer floor in the temporary schema",
  });
  await activate(0.96);
  job = await retry(job);
  await review(job, 0.96, []);
  assert.equal(job.errorCode, "manual_review_required");

  await updateSettings({ threshold: 0.95 });
  await activate(0.96);
  process.env.IMPORT_AUTO_APPROVE = "false";
  job = await retry(job);
  await review(job, 0.96, []);
  process.env.IMPORT_AUTO_APPROVE = "true";
  process.env.IMPORT_WRITE_ENABLED = "false";
  job = await retry(job);
  await review(job, 0.96, []);
  assert.deepEqual(await readdir(output), []);

  process.env.IMPORT_WRITE_ENABLED = "true";
  await writeFile(target, "foreign file", { flag: "wx" });
  job = await retry(job);
  await review(job, 0.96, []);
  assert.equal(job.errorCode, "manual_review_required");
  assert.equal(await readFile(target, "utf8"), "foreign file");
  await rename(target, dir.path("foreign"));

  const done = await retry(job);
  assert.equal(done.state, "IMPORTED", JSON.stringify(done));
  assert.equal(done.releaseId, release);
  assert.equal(done.manifest.automatic, true);
  assert.equal(done.manifest.destination, name);
  assert.equal(
    done.manifest.outputSha256,
    createHash("sha256")
      .update(await readFile(target))
      .digest("hex"),
  );
  assert.deepEqual(await readFile(source), bytes);
  const approved = await storedMatch(done.fileId);
  assert.equal(approved.status, "auto-approved");
  assert.equal(approved.decision, "AUTO_APPROVED");
  assert.equal(approved.rule, "calibrated");
  assert.equal(approved.selection, null);
  assert.equal(approved.threshold, 0.95);
  assert.equal(
    approved.calibrationId,
    (await getSettings()).activeCalibration?.id,
  );
  assert.ok(approved.gates.every((g) => g.passed));
  assert.partialDeepStrictEqual(done.manifest.automaticDecision, {
    decision: "AUTO_APPROVED",
    rule: "calibrated",
    calibrationId: approved.calibrationId,
    threshold: 0.95,
    gates: approved.gates,
  });
  assert.equal((await pool.query("SELECT 1 FROM match_labels")).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM manual_tracking")).rowCount, 0);
  const history = await pool.query<{ state: string }>(
    `SELECT after_json->>'state' AS state FROM audit_events
     WHERE entity_type='import_job' AND entity_id=$1 AND action <> 'import.stage_cleaned' ORDER BY id`,
    [job.id],
  );
  const states = history.rows.map((r) => r.state);
  assert.deepEqual(states.slice(states.indexOf("AUTO_APPROVED")), [
    "AUTO_APPROVED",
    "STAGING",
    "WRITING_METADATA",
    "VERIFYING",
    "COMMITTING",
    "IMPORTED",
  ]);

  // A free, different proposed filename must not bypass duplicate detection.
  process.env.IMPORT_NAME_TEMPLATE = "{releaseId}.cbz";
  await mkdir(dir.path("inbox/copy"));
  await writeFile(dir.path("inbox/copy/" + name), bytes);
  await reconcileInboxes();
  await reconcileInboxes();
  const open = await listImports({ cursor: 0, limit: 2, open: true });
  assert.equal(open.items.length, 1);
  assert.notEqual(open.items[0].fileId, done.fileId);
  await review(open.items[0], 0.96, ["not-duplicate"]);
  assert.equal(open.items[0].errorCode, "manual_review_required");
  assert.deepEqual(await readdir(output), [name]);
});
