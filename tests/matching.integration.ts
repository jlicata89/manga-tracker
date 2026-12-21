import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { buildZip, comicInfo, makePng, pages } from "./support/zip-builder";

// MANGA-008 acceptance on PostgreSQL through the authenticated API: every match enters review, only reconciled scanner
// rows are matched, decisions need the current revision, unchanged file and catalog evidence, a release the reviewed
// match scored and an idempotency key, an approval holds only for the bytes it was made on,
// manual selections and field locks survive a catalog refresh and a rescan, threshold changes and the exact-ISBN rule
// need explicit confirmation, and calibration stays inactive until a run demonstrates the threshold on held-out files.
// Every file is synthetic and lives in a temporary directory.

const url = new URL(process.env.DATABASE_URL!);
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const schema = "verify_matching_" + randomUUID().replaceAll("-", "");
await admin.query("CREATE SCHEMA " + schema);
url.searchParams.set("options", "-c search_path=" + schema);
process.env.DATABASE_URL = url.href;
for (let i = 0; i < 2; i++)
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
const { pool } = await import("../packages/db/index");
const { ingest } = await import("../packages/db/catalog");
const { addRoot } = await import("../packages/library/roots");
const { scanRoot, INSPECTOR_VERSION } =
  await import("../packages/library/scan");
const { SCORING_POLICY } = await import("../packages/matching/score");
const { GATE_IDS } = await import("../packages/matching/decide");
const { buildApp } = await import("../apps/api/app");

const workspace = await mkdtemp(join(tmpdir(), "mt-matching-"));
const app = await buildApp();
test.after(async () => {
  await app.close(); // also ends the shared pool
  await rm(workspace, { recursive: true, force: true });
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

const origin = process.env.APP_URL!;
const login = await app.inject({
  method: "POST",
  url: "/api/v1/login",
  headers: { origin },
  payload: { password: process.env.ADMIN_PASSWORD },
});
assert.equal(login.statusCode, 200);
const cookie = String(login.headers["set-cookie"]).split(";")[0];

async function call(
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  payload?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: "/api/v1/" + path,
    headers: { cookie, origin, ...extra },
    payload: payload as Record<string, unknown> | undefined,
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

// ---- Synthetic catalog: a publisher series (authoritative), its omnibus, and a manual series ----
const ISBN1 = "9781974700011";
const ISBN2 = "9781974700028";
const OMNI = "9781974700103";
const fetched = "2026-12-01T00:00:00.000Z";
const volume = (over: Record<string, unknown>) => ({
  seriesId: "star-harbor",
  productId: "star-harbor-1",
  series: "Star Harbor",
  publisher: "Seven Seas Entertainment",
  title: "Star Harbor Vol. 1",
  language: "en",
  market: "US",
  format: "print",
  edition: "Publisher edition",
  number: "1",
  isbn: ISBN1,
  date: "2025-03-04",
  precision: "day",
  dateKind: "publication",
  status: "released",
  sourceUrl: "https://publisher.example/star-harbor-1",
  coverUrl: null,
  description: null,
  ...over,
});
const v1 = await ingest("seven-seas", "1", volume({}) as never, fetched);
const v2 = await ingest(
  "seven-seas",
  "1",
  volume({
    productId: "star-harbor-2",
    title: "Star Harbor Vol. 2",
    number: "2",
    isbn: ISBN2,
    sourceUrl: "https://publisher.example/star-harbor-2",
  }) as never,
  fetched,
);
const omnibus = await ingest(
  "seven-seas",
  "1",
  volume({
    seriesId: "star-harbor-omnibus",
    productId: "star-harbor-omnibus-1",
    title: "Star Harbor Omnibus Vol. 1",
    edition: "omnibus",
    isbn: OMNI,
    sourceUrl: "https://publisher.example/star-harbor-omnibus-1",
  }) as never,
  fetched,
);
const moon = await ingest(
  "manual",
  "1",
  volume({
    seriesId: "moon-port",
    productId: "moon-port-1",
    series: "Moon Port",
    publisher: "Kodansha USA",
    title: "Moon Port Vol. 1",
    isbn: null,
    sourceUrl: null,
  }) as never,
  fetched,
);

// ---- Synthetic library, scanned by the real scanner ----
const libraryDir = join(workspace, "library");
const cbz = (seed: number, xml?: string) =>
  buildZip([
    ...pages(2).map((p, i) => ({ ...p, data: makePng(seed * 7 + i) })),
    ...(xml ? [comicInfo(xml)] : []),
  ]);
async function put(relative: string, bytes: Uint8Array) {
  const path = join(libraryDir, ...relative.split("/"));
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes);
}
const tagged = cbz(
  1,
  `<?xml version="1.0"?><ComicInfo><Series>Star Harbor</Series><Number>1</Number><GTIN>978-1-9747-0001-1</GTIN></ComicInfo>`,
);
await put("Star Harbor/Star Harbor v01.cbz", tagged);
await put("copies/Star Harbor v01 copy.cbz", tagged);
await put("Moon Port v01.cbz", cbz(2));
await put("Unsorted/scan 0042.cbz", cbz(3));
await put("Star Harbor/Star Harbor v02 (Digital).cbz", cbz(4));
// An ISBN with no title in common with its release.
await put(
  "Quiet Garden v01.cbz",
  cbz(
    6,
    `<?xml version="1.0"?><ComicInfo><Series>Quiet Garden</Series><Number>1</Number><GTIN>${ISBN2}</GTIN></ComicInfo>`,
  ),
);
const root = await addRoot({ label: "matching", path: libraryDir });
const firstScan = await scanRoot(root.id);
assert.equal(firstScan.status, "completed");
const fileIds = new Map<string, string>(
  (
    await pool.query(
      "SELECT relative_path, id FROM library_files WHERE root_id = $1",
      [root.id],
    )
  ).rows.map((r) => [r.relative_path, r.id]),
);
const fileId = (path: string) => fileIds.get(path)!;
const V01 = "Star Harbor/Star Harbor v01.cbz";
const DIGITAL = "Star Harbor/Star Harbor v02 (Digital).cbz";
const labelOf = async (id: string) =>
  (
    await pool.query(
      `SELECT selected_release_id, rejected_release_ids, candidates, identity_gates_passed
       FROM match_labels WHERE file_id = $1`,
      [id],
    )
  ).rows[0];

test("the scanner keeps the ComicInfo GTIN as identifier evidence (inspector version 2)", async () => {
  const { rows } = await pool.query(
    "SELECT comicinfo, inspector_version FROM library_files WHERE id = $1",
    [fileId(V01)],
  );
  assert.equal(INSPECTOR_VERSION, 2);
  assert.equal(rows[0].inspector_version, 2);
  assert.deepEqual(rows[0].comicinfo.identifiers, {
    GTIN: "978-1-9747-0001-1",
  });
  assert.deepEqual(rows[0].comicinfo.unknown, ["GTIN"]);
});

test("the matching response carries candidates, raw score, null confidence, evidence, gates, sources, policy and explanation", async () => {
  const res = await call("POST", `library/files/${fileId(V01)}/match`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const m = res.body;
  assert.equal(m.decision, "NEEDS_REVIEW");
  assert.equal(m.status, "needs-review");
  assert.equal(m.policyVersion, SCORING_POLICY.version);
  assert.equal(m.threshold, 0.95);
  assert.equal(m.calibrationId, null);
  assert.equal(m.candidates[0].releaseId, v1);
  assert.equal(m.candidates[0].calibratedConfidence, null);
  assert.equal(typeof m.candidates[0].rawScore, "number");
  assert.equal(m.candidates[0].features.length, 7);
  assert.ok(
    m.candidates[0].sourceUrls.includes(
      "https://publisher.example/star-harbor-1",
    ),
  );
  assert.equal(m.evidence.isbns[0].value, ISBN1);
  assert.equal(m.evidence.isbns[0].from, "GTIN");
  assert.deepEqual(
    m.gates.map((g: { id: string }) => g.id),
    [...GATE_IDS],
  );
  const failed = m.gates
    .filter((g: { passed: boolean }) => !g.passed)
    .map((g: { id: string }) => g.id);
  // A byte-identical copy exists and nothing is calibrated; no import plan exists before MANGA-009.
  assert.deepEqual(failed, [
    "calibrated-confidence",
    "candidate-margin",
    "not-duplicate",
    "import-plan-validated",
  ]);
  assert.match(m.explanation, /not a probability/);
  const stored = await call("GET", `library/files/${fileId(V01)}/match`);
  assert.equal(stored.status, 200);
  assert.equal(stored.body.revision, m.revision);
  assert.deepEqual(stored.body.candidates, m.candidates);
  assert.equal(
    (await call("GET", `library/files/${randomUUID()}/match`)).status,
    404,
  );
});

test("every match without demonstrated calibration enters review", async () => {
  for (const id of fileIds.values())
    assert.equal((await call("POST", `library/files/${id}/match`)).status, 200);
  const { rows } = await pool.query(
    "SELECT status, decision FROM file_matches",
  );
  assert.equal(rows.length, fileIds.size);
  assert.ok(
    rows.every(
      (r) => r.status === "needs-review" && r.decision === "NEEDS_REVIEW",
    ),
  );
  const list = await call("GET", "library/matches?status=needs-review");
  assert.equal(list.body.items.length, fileIds.size);
  const unsorted = await call(
    "GET",
    `library/files/${fileId("Unsorted/scan 0042.cbz")}/match`,
  );
  assert.equal(unsorted.body.candidates.length, 0);
  assert.deepEqual(unsorted.body.reasons, ["no catalog candidate"]);
  // A digital file against a print edition is an edition conflict.
  const digital = await call(
    "GET",
    `library/files/${fileId("Star Harbor/Star Harbor v02 (Digital).cbz")}/match`,
  );
  assert.equal(digital.body.candidates[0].releaseId, v2);
  assert.equal(
    digital.body.gates.find(
      (g: { id: string }) => g.id === "no-edition-conflict",
    ).passed,
    false,
  );
});

test("the exact-ISBN rule needs confirmation, and is still held by the hard gates", async () => {
  const refused = await call("PATCH", "matching/settings", {
    exactIsbnRule: true,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "confirmation_required");
  const enabled = await call("PATCH", "matching/settings", {
    exactIsbnRule: true,
    confirmExactIsbnRule: true,
    reason: "owner approval for the integration test",
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.exactIsbnRule, true);
  assert.ok(enabled.body.warnings.some((w: string) => /exact-ISBN/.test(w)));
  const m = (await call("POST", `library/files/${fileId(V01)}/match`)).body;
  assert.equal(m.decision, "NEEDS_REVIEW");
  assert.ok(
    m.reasons.some((r: string) =>
      /exact-isbn rule: gate not-duplicate/.test(r),
    ),
    m.reasons.join(" | "),
  );
  const { rows } = await pool.query(
    "SELECT after_json FROM audit_events WHERE action = 'matching.settings.update' ORDER BY id DESC LIMIT 1",
  );
  assert.equal(rows[0].after_json.exactIsbnRule, true);
  assert.equal(
    (await call("PATCH", "matching/settings", { exactIsbnRule: false })).status,
    200,
  );
});

test("a selection needs an idempotency key and the current revision, and replays safely", async () => {
  const id = fileId("Moon Port v01.cbz");
  const current = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(current.candidates[0].releaseId, moon);
  const body = { releaseId: moon, revision: current.revision };
  assert.equal(
    (await call("POST", `library/files/${id}/match/selection`, body)).status,
    400,
  );
  const stale = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { ...body, revision: current.revision - 1 },
    { "idempotency-key": "stale-key-0001" },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "stale_revision");
  const chosen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    body,
    { "idempotency-key": "moon-key-0001" },
  );
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.status, "approved");
  assert.equal(chosen.body.selection.releaseId, moon);
  const replay = await call(
    "POST",
    `library/files/${id}/match/selection`,
    body,
    { "idempotency-key": "moon-key-0001" },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.equal(replay.body.revision, chosen.body.revision);
  const reused = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v1, revision: chosen.body.revision },
    { "idempotency-key": "moon-key-0001" },
  );
  assert.equal(reused.status, 409);
  assert.equal(reused.body.error, "idempotency_key_reused");
  let label = await labelOf(id);
  assert.equal(label.selected_release_id, moon);
  assert.deepEqual(label.rejected_release_ids, []);
  assert.ok(
    label.candidates.some((c: { releaseId: string }) => c.releaseId === moon),
  );
  const mapping = await pool.query(
    "SELECT series_id FROM series_mappings WHERE title_key = 'moon port'",
  );
  assert.equal(mapping.rowCount, 1);
  // A selected release cannot be rejected.
  const selectedReject = await call(
    "POST",
    `library/files/${id}/match/rejections`,
    { releaseId: moon, revision: chosen.body.revision },
  );
  assert.equal(selectedReject.body.error, "selected_release");

  // v1 was never shown for this file: it is refused until manual search adds it to the match, and the refused key
  // is not kept.
  const unseen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v1, revision: chosen.body.revision },
    { "idempotency-key": "moon-key-0002" },
  );
  assert.equal(unseen.status, 409);
  assert.equal(unseen.body.error, "release_not_reviewed");
  const searched = await call("POST", `library/files/${id}/match`, {
    includeReleaseIds: [v1],
  });
  assert.equal(searched.status, 200, JSON.stringify(searched.body));
  assert.deepEqual(searched.body.includedReleaseIds, [v1]);
  assert.ok(
    searched.body.candidates.some(
      (c: { releaseId: string }) => c.releaseId === v1,
    ),
  );
  // Correcting the selection replaces it: one selection and one approved label, never two.
  const corrected = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v1, revision: searched.body.revision },
    { "idempotency-key": "moon-key-0002" },
  );
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal(corrected.body.selection.releaseId, v1);
  assert.equal(corrected.body.selection.current, true);
  label = await labelOf(id);
  assert.equal(label.selected_release_id, v1);
  assert.deepEqual(label.rejected_release_ids, []);
  // The label evaluates the matcher's own candidates: v1, which only the reviewer supplied, is the outcome only.
  assert.ok(
    label.candidates.every((c: { releaseId: string }) => c.releaseId !== v1),
  );
  const selections = await pool.query(
    "SELECT release_id FROM file_match_selections WHERE file_id = $1",
    [id],
  );
  assert.deepEqual(selections.rows, [{ release_id: v1 }]);
  // The first key still belongs to its first request after the selection changed.
  const stillReused = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v1, revision: corrected.body.revision },
    { "idempotency-key": "moon-key-0001" },
  );
  assert.equal(stillReused.status, 409);
  assert.equal(stillReused.body.error, "idempotency_key_reused");
  // The release no longer selected can be rejected; selecting it again takes it out of the rejections.
  const rejected = await call("POST", `library/files/${id}/match/rejections`, {
    releaseId: moon,
    revision: corrected.body.revision,
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  label = await labelOf(id);
  assert.equal(label.selected_release_id, v1);
  assert.deepEqual(label.rejected_release_ids, [moon]);
  const restored = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: moon, revision: rejected.body.revision },
    { "idempotency-key": "moon-key-0003" },
  );
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  label = await labelOf(id);
  assert.equal(label.selected_release_id, moon);
  assert.deepEqual(label.rejected_release_ids, []);
  const keys = await pool.query(
    "SELECT idempotency_key, release_id FROM match_idempotency_keys WHERE file_id = $1 ORDER BY idempotency_key",
    [id],
  );
  assert.deepEqual(keys.rows, [
    { idempotency_key: "moon-key-0001", release_id: moon },
    { idempotency_key: "moon-key-0002", release_id: v1 },
    { idempotency_key: "moon-key-0003", release_id: moon },
  ]);
});

test("field locks replace extracted evidence and are audited", async () => {
  const id = fileId("Unsorted/scan 0042.cbz");
  let m = (
    await call("PUT", `library/files/${id}/locks`, {
      field: "series",
      value: "Star Harbor",
    })
  ).body;
  m = (
    await call("PUT", `library/files/${id}/locks`, {
      field: "number",
      value: "2",
    })
  ).body;
  assert.equal(m.candidates[0].releaseId, v2);
  assert.deepEqual(m.evidence.locks, { series: "Star Harbor", number: "2" });
  assert.equal(
    (
      await call("PUT", `library/files/${id}/locks`, {
        field: "shelf",
        value: "x",
      })
    ).status,
    400,
  );
  const { rows } = await pool.query(
    "SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY id",
    [id],
  );
  assert.deepEqual(
    rows.map((r) => r.action),
    ["matching.lock", "matching.lock"],
  );
});

test("a release chosen by manual search is reviewed first, labeled only as the outcome, and stays scored", async () => {
  const id = fileId("Unsorted/scan 0042.cbz");
  const current = (await call("POST", `library/files/${id}/match`)).body;
  assert.ok(
    current.candidates.every(
      (c: { releaseId: string }) => c.releaseId !== moon,
    ),
  );
  for (const path of ["selection", "rejections"]) {
    const unseen = await call(
      "POST",
      `library/files/${id}/match/${path}`,
      { releaseId: moon, revision: current.revision },
      { "idempotency-key": "search-key-0001" },
    );
    assert.equal(unseen.status, 409, path);
    assert.equal(unseen.body.error, "release_not_reviewed", path);
  }
  const unknownRelease = await call("POST", `library/files/${id}/match`, {
    includeReleaseIds: [randomUUID()],
  });
  assert.equal(unknownRelease.status, 404);
  assert.equal(unknownRelease.body.error, "release_not_found");
  const searched = (
    await call("POST", `library/files/${id}/match`, {
      includeReleaseIds: [moon],
    })
  ).body;
  const shown = searched.candidates.find(
    (c: { releaseId: string }) => c.releaseId === moon,
  );
  assert.ok(shown, "the searched release is scored and shown");
  assert.equal(shown.features.length, 7);
  const chosen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: moon, revision: searched.revision },
    { "idempotency-key": "search-key-0001" },
  );
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  // The label snapshot is the matcher's own candidate set: its top candidate (v2) was wrong, and moon is not in it.
  const label = await labelOf(id);
  assert.equal(label.selected_release_id, moon);
  assert.equal(label.candidates[0].releaseId, v2);
  assert.ok(
    label.candidates.every((c: { releaseId: string }) => c.releaseId !== moon),
  );
  const again = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(again.status, "approved");
  const scored = again.candidates.find(
    (c: { releaseId: string }) => c.releaseId === moon,
  );
  assert.ok(scored, "the selected release is among the candidates");
  assert.equal(scored.features.length, 7);
  const row = (
    await pool.query(
      "SELECT release_id, raw_score::float8 AS raw_score FROM file_matches WHERE file_id = $1",
      [id],
    )
  ).rows[0];
  assert.equal(row.release_id, moon);
  assert.ok(Math.abs(row.raw_score - scored.rawScore) < 1e-4);
  assert.equal(
    (await call("GET", `library/files/${id}/match`)).body.selection.releaseId,
    moon,
  );
});

test("a decision is refused when the catalog evidence or the file changed since the match", async () => {
  const id = fileId(DIGITAL);
  const first = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(first.candidates[0].releaseId, v2);
  // The publisher re-delivers the candidate with a new date: the reviewer has not seen this evidence.
  await ingest(
    "seven-seas",
    "1",
    volume({
      productId: "star-harbor-2",
      title: "Star Harbor Vol. 2",
      number: "2",
      isbn: ISBN2,
      date: "2025-06-01",
      sourceUrl: "https://publisher.example/star-harbor-2",
    }) as never,
    "2026-12-05T00:00:00.000Z",
  );
  const catalogChanged = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v2, revision: first.revision },
    { "idempotency-key": "stale-evidence-0001" },
  );
  assert.equal(catalogChanged.status, 409);
  assert.equal(catalogChanged.body.error, "stale_evidence");
  // Nothing was written, and the refused key was not kept.
  assert.equal(
    (await call("GET", `library/files/${id}/match`)).body.revision,
    first.revision,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM match_idempotency_keys WHERE idempotency_key = 'stale-evidence-0001'",
      )
    ).rows[0].n,
    0,
  );

  // The file is replaced on disk and rescanned under the same row.
  const second = (await call("POST", `library/files/${id}/match`)).body;
  await put(DIGITAL, cbz(5));
  assert.equal((await scanRoot(root.id)).status, "completed");
  const after = await pool.query(
    "SELECT id FROM library_files WHERE root_id = $1 AND relative_path = $2",
    [root.id, DIGITAL],
  );
  assert.equal(after.rows[0].id, id);
  const fileChanged = await call(
    "POST",
    `library/files/${id}/match/rejections`,
    { releaseId: v2, revision: second.revision },
  );
  assert.equal(fileChanged.status, 409);
  assert.equal(fileChanged.body.error, "stale_evidence");
  assert.equal(await labelOf(id), undefined);
});

test("an approval holds only for the bytes it was made on", async () => {
  const id = fileId(DIGITAL);
  const current = (await call("POST", `library/files/${id}/match`)).body;
  const approved = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v2, revision: current.revision },
    { "idempotency-key": "bytes-key-0001" },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "approved");
  const listed = async (status: string) =>
    (await call("GET", `library/matches?status=${status}`)).body.items.map(
      (i: { fileId: string }) => i.fileId,
    );
  assert.ok((await listed("approved")).includes(id));

  // The file is replaced on disk and rescanned under the same row.
  await put(DIGITAL, cbz(7));
  assert.equal((await scanRoot(root.id)).status, "completed");
  // Before any rematch, the stored approval no longer reads as one.
  const stored = (await call("GET", `library/files/${id}/match`)).body;
  assert.equal(stored.status, "needs-review");
  assert.equal(stored.contentChanged, true);
  assert.equal(stored.selection.current, false);
  assert.ok(!(await listed("approved")).includes(id));
  assert.ok((await listed("needs-review")).includes(id));
  // Rematching keeps the selection on record but does not approve the new bytes.
  const rematched = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(rematched.status, "needs-review");
  assert.equal(rematched.contentChanged, false);
  assert.equal(rematched.selection.releaseId, v2);
  assert.equal(rematched.selection.current, false);
  assert.match(rematched.reasons[0], /SHA-256 changed/);
  // Selecting again binds the approval to the new bytes.
  const again = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: v2, revision: rematched.revision },
    { "idempotency-key": "bytes-key-0002" },
  );
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.status, "approved");
  assert.equal(again.body.selection.current, true);
  const sha = (
    await pool.query(
      `SELECT s.file_sha256 = f.sha256 AS bound FROM file_match_selections s JOIN library_files f ON f.id = s.file_id
       WHERE s.file_id = $1`,
      [id],
    )
  ).rows[0];
  assert.equal(sha.bound, true);
});

test("review outcomes on old bytes never label new bytes, and a stale selection can be rejected", async () => {
  const id = fileId(DIGITAL);
  const labelSha = async () =>
    (
      await pool.query(
        `SELECT l.file_sha256 = f.sha256 AS bound FROM match_labels l JOIN library_files f ON f.id = l.file_id
         WHERE l.file_id = $1`,
        [id],
      )
    ).rows[0].bound;
  // The previous test selected v2 on the current bytes: that release cannot be rejected while the selection holds.
  const before = (await call("GET", `library/files/${id}/match`)).body;
  assert.equal(before.selection.current, true);
  assert.equal((await labelOf(id)).selected_release_id, v2);
  assert.equal(await labelSha(), true);
  const held = await call("POST", `library/files/${id}/match/rejections`, {
    releaseId: v2,
    revision: before.revision,
  });
  assert.equal(held.status, 409);
  assert.equal(held.body.error, "selected_release");

  // New bytes: the old approval reopens review, and a decision on the new bytes starts a new label record.
  await put(DIGITAL, cbz(8));
  assert.equal((await scanRoot(root.id)).status, "completed");
  const rematched = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(rematched.selection.current, false);
  const shown = rematched.candidates.map(
    (c: { releaseId: string }) => c.releaseId,
  );
  assert.ok(shown.includes(v1) && shown.includes(v2));
  const other = await call("POST", `library/files/${id}/match/rejections`, {
    releaseId: v1,
    revision: rematched.revision,
  });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  let label = await labelOf(id);
  assert.equal(label.selected_release_id, null);
  assert.deepEqual(label.rejected_release_ids, [v1]);
  assert.equal(await labelSha(), true);
  // The release of the stale selection can be rejected: it no longer approves anything.
  const stale = await call("POST", `library/files/${id}/match/rejections`, {
    releaseId: v2,
    revision: other.body.revision,
  });
  assert.equal(stale.status, 200, JSON.stringify(stale.body));
  assert.equal(stale.body.status, "needs-review");
  label = await labelOf(id);
  assert.equal(label.selected_release_id, null);
  assert.deepEqual(label.rejected_release_ids, [v1, v2].sort());
});

test("only a candidate the reviewed match showed can be decided", async () => {
  // Fourteen volumes of one series: the match shows the best ten, so four retrieved candidates are never displayed.
  const lantern: string[] = [];
  for (let n = 1; n <= 14; n++)
    lantern.push(
      await ingest(
        "seven-seas",
        "1",
        volume({
          seriesId: "lantern-row",
          productId: `lantern-row-${n}`,
          series: "Lantern Row",
          title: `Lantern Row Vol. ${n}`,
          number: String(n),
          isbn: null,
          sourceUrl: `https://publisher.example/lantern-row-${n}`,
        }) as never,
        fetched,
      ),
    );
  const path = "Lantern Row/Lantern Row v01.cbz";
  await put(path, cbz(9));
  assert.equal((await scanRoot(root.id)).status, "completed");
  const id = (
    await pool.query(
      "SELECT id FROM library_files WHERE root_id = $1 AND relative_path = $2",
      [root.id, path],
    )
  ).rows[0].id;
  const match = (await call("POST", `library/files/${id}/match`)).body;
  const shown = match.candidates.map((c: { releaseId: string }) => c.releaseId);
  assert.equal(shown.length, 10);
  const hidden = lantern.filter((r) => !shown.includes(r));
  assert.equal(hidden.length, 4);
  const unseen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: hidden[0], revision: match.revision },
    { "idempotency-key": "hidden-candidate-0001" },
  );
  assert.equal(unseen.status, 409, JSON.stringify(unseen.body));
  assert.equal(unseen.body.error, "release_not_reviewed");
  const unseenReject = await call(
    "POST",
    `library/files/${id}/match/rejections`,
    { releaseId: hidden[1], revision: match.revision },
  );
  assert.equal(unseenReject.status, 409);
  assert.equal(unseenReject.body.error, "release_not_reviewed");
  assert.equal(await labelOf(id), undefined);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM match_idempotency_keys WHERE idempotency_key = 'hidden-candidate-0001'",
      )
    ).rows[0].n,
    0,
  );
  // Added to the match, the candidate is shown with its evidence and can then be chosen.
  const added = (
    await call("POST", `library/files/${id}/match`, {
      includeReleaseIds: [hidden[0]],
    })
  ).body;
  assert.ok(
    added.candidates.some(
      (c: { releaseId: string }) => c.releaseId === hidden[0],
    ),
  );
  const chosen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: hidden[0], revision: added.revision },
    { "idempotency-key": "hidden-candidate-0002" },
  );
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.status, "approved");
});

test("a manually added release that changed after review cannot be decided", async () => {
  const id = fileId("Quiet Garden v01.cbz");
  const searched = (
    await call("POST", `library/files/${id}/match`, {
      includeReleaseIds: [moon],
    })
  ).body;
  assert.ok(
    searched.candidates.some(
      (c: { releaseId: string }) => c.releaseId === moon,
    ),
  );
  // The manual source re-delivers the searched release with a new date after the reviewer saw it.
  assert.equal(
    await ingest(
      "manual",
      "1",
      volume({
        seriesId: "moon-port",
        productId: "moon-port-1",
        series: "Moon Port",
        publisher: "Kodansha USA",
        title: "Moon Port Vol. 1",
        isbn: null,
        sourceUrl: null,
        date: "2025-09-09",
      }) as never,
      "2026-12-06T00:00:00.000Z",
    ),
    moon,
  );
  const refused = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: moon, revision: searched.revision },
    { "idempotency-key": "changed-search-0001" },
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "stale_evidence");
  assert.equal(await labelOf(id), undefined);
});

test("unknown files and releases are client errors, and keep no idempotency key", async () => {
  const known = fileId("Quiet Garden v01.cbz");
  const revision = (await call("GET", `library/files/${known}/match`)).body
    .revision;
  const cases: [string, string, string][] = [
    [randomUUID(), v2, "file_not_found"],
    [known, randomUUID(), "release_not_found"],
  ];
  for (const [file, release, error] of cases) {
    const selection = await call(
      "POST",
      `library/files/${file}/match/selection`,
      { releaseId: release, revision },
      { "idempotency-key": `unknown-${error}` },
    );
    assert.equal(selection.status, 404, JSON.stringify(selection.body));
    assert.equal(selection.body.error, error);
    const rejection = await call(
      "POST",
      `library/files/${file}/match/rejections`,
      { releaseId: release, revision },
    );
    assert.equal(rejection.status, 404, JSON.stringify(rejection.body));
    assert.equal(rejection.body.error, error);
  }
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM match_idempotency_keys WHERE idempotency_key LIKE 'unknown-%'",
      )
    ).rows[0].n,
    0,
  );
});

test("a disputed listing invalidates a reviewed identity until a clean newer observation", async () => {
  const { recordListingIssue } = await import("../packages/db/snapshot");
  const { candidate } = await import("../packages/providers");
  const path = "library/files/" + fileId("Quiet Garden v01.cbz") + "/match";
  const listing = "https://publisher.example/calendar";
  const book = candidate.parse(
    volume({
      productId: "star-harbor-2",
      title: "Star Harbor Vol. 2",
      number: "2",
      isbn: ISBN2,
      date: "2025-06-01",
      sourceUrl: "https://publisher.example/star-harbor-2",
    }),
  );
  const match = async () => {
    const response = await call("POST", path);
    assert.equal(response.status, 200);
    assert.equal(response.body.candidates[0].releaseId, v2);
    return response.body;
  };
  const before = await match();
  await recordListingIssue(
    "seven-seas",
    "1",
    [book, { ...book, isbn: ISBN1 }],
    "2026-12-06T00:00:00Z",
    listing,
    "contradiction",
  );
  const refused = await call(
    "POST",
    path + "/selection",
    { releaseId: v2, revision: before.revision },
    { "idempotency-key": "listing-conflict-001" },
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "stale_evidence");
  const disputed = await match();
  const gate = (g: { id: string }) => g.id === "no-source-conflict";
  assert.equal(disputed.gates.find(gate).passed, false);
  assert.ok(
    disputed.candidates[0].conflicts.some(
      (c: { field: string; note: string; sourceUrl: string }) =>
        c.field === "source" &&
        c.note.includes(ISBN1) &&
        c.sourceUrl === listing,
    ),
  );
  const fingerprint = async () =>
    (
      await pool.query(
        "SELECT evidence_fingerprint FROM file_matches WHERE file_id = $1",
        [fileId("Quiet Garden v01.cbz")],
      )
    ).rows[0].evidence_fingerprint;
  const firstFingerprint = await fingerprint();
  await recordListingIssue(
    "seven-seas",
    "2",
    [book, { ...book, isbn: ISBN1 }],
    "2026-12-06T01:00:00Z",
    listing,
    "contradiction",
  );
  const repeated = await match();
  assert.equal(
    repeated.candidates[0].conflicts.filter(
      (c: { field: string }) => c.field === "source",
    ).length,
    1,
  );
  assert.equal(await fingerprint(), firstFingerprint);
  await ingest(
    "seven-seas",
    "1",
    { ...book, isbn: null },
    "2026-12-06T02:00:00Z",
  );
  assert.equal((await match()).gates.find(gate).passed, false);
  await ingest("seven-seas", "1", book, "2026-12-07T00:00:00Z");
  await recordListingIssue(
    "seven-seas",
    "1",
    [book, { ...book, date: "2025-07-01" }],
    "2026-12-08T00:00:00Z",
    listing,
    "contradiction",
  );
  assert.equal((await match()).gates.find(gate).passed, true);
});

test("an ISBN finds its release even when no title matches", async () => {
  const m = (
    await call("POST", `library/files/${fileId("Quiet Garden v01.cbz")}/match`)
  ).body;
  assert.equal(m.candidates[0].releaseId, v2);
  assert.equal(
    m.gates.find((g: { id: string }) => g.id === "no-title-conflict").passed,
    false,
  );
  assert.equal(m.decision, "NEEDS_REVIEW");
});

test("manual selections and field locks persist across a catalog refresh and a rescan", async () => {
  // Choose the omnibus for the tagged file (a "Choose another" decision against the proposed single volume).
  const id = fileId(V01);
  const before = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(before.candidates[0].releaseId, v1);
  const chosen = await call(
    "POST",
    `library/files/${id}/match/selection`,
    { releaseId: omnibus, revision: before.revision },
    { "idempotency-key": "omnibus-key-0001" },
  );
  assert.equal(chosen.status, 200);
  // One label record: the omnibus selected, every other scored candidate implicitly wrong.
  const label = await labelOf(id);
  assert.equal(label.selected_release_id, omnibus);
  assert.deepEqual(label.rejected_release_ids, []);
  const labelled = label.candidates.map(
    (c: { releaseId: string }) => c.releaseId,
  );
  assert.ok(labelled.includes(omnibus) && labelled.includes(v1));

  // Catalog refresh: the publisher re-delivers both releases with a new title and date.
  const later = "2026-12-10T00:00:00.000Z";
  assert.equal(
    await ingest(
      "seven-seas",
      "1",
      volume({
        title: "Star Harbor Vol. 1 (Revised)",
        date: "2025-04-01",
      }) as never,
      later,
    ),
    v1,
  );
  assert.equal(
    await ingest(
      "seven-seas",
      "1",
      volume({
        seriesId: "star-harbor-omnibus",
        productId: "star-harbor-omnibus-1",
        title: "Star Harbor Omnibus Vol. 1",
        edition: "omnibus",
        isbn: OMNI,
        date: "2025-05-01",
        sourceUrl: "https://publisher.example/star-harbor-omnibus-1",
      }) as never,
      later,
    ),
    omnibus,
  );
  // Rescan: unchanged files are kept, and a full scan re-reads every file.
  assert.equal((await scanRoot(root.id, { mode: "full" })).status, "completed");

  const after = (await call("POST", `library/files/${id}/match`)).body;
  assert.equal(after.status, "approved");
  assert.equal(after.selection.releaseId, omnibus);
  const locked = (
    await call(
      "POST",
      `library/files/${fileId("Unsorted/scan 0042.cbz")}/match`,
    )
  ).body;
  assert.deepEqual(locked.evidence.locks, {
    series: "Star Harbor",
    number: "2",
  });
  const moonAfter = (
    await call("POST", `library/files/${fileId("Moon Port v01.cbz")}/match`)
  ).body;
  assert.equal(moonAfter.selection.releaseId, moon);
  // The approved omnibus is now held by that file: another file whose top candidate is the omnibus fails the
  // duplicate gate for both reasons (same bytes, release already approved).
  const copyId = fileId("copies/Star Harbor v01 copy.cbz");
  await call("PUT", `library/files/${copyId}/locks`, {
    field: "edition",
    value: "omnibus",
  });
  const copy = (
    await call("PUT", `library/files/${copyId}/locks`, {
      field: "isbn",
      value: OMNI,
    })
  ).body;
  assert.equal(copy.candidates[0].releaseId, omnibus);
  const duplicate = copy.gates.find(
    (g: { id: string }) => g.id === "not-duplicate",
  );
  assert.equal(duplicate.passed, false);
  assert.match(duplicate.detail, /same SHA-256/);
  assert.match(duplicate.detail, /already approved for this release/);
});

test("lowering the threshold needs confirmation and a reason, and warns", async () => {
  const refused = await call("PATCH", "matching/settings", { threshold: 0.9 });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "confirmation_required");
  const noReason = await call("PATCH", "matching/settings", {
    threshold: 0.9,
    confirmLowerThreshold: true,
  });
  assert.equal(noReason.status, 409);
  assert.equal(
    (await call("PATCH", "matching/settings", { threshold: 0.4 })).status,
    400,
  );
  const lowered = await call("PATCH", "matching/settings", {
    threshold: 0.9,
    confirmLowerThreshold: true,
    reason: "integration test of the warning path",
  });
  assert.equal(lowered.status, 200);
  assert.equal(lowered.body.threshold, 0.9);
  assert.ok(
    lowered.body.warnings.some((w: string) => /below the default/.test(w)),
  );
  // Raising it back needs no confirmation.
  const restored = await call("PATCH", "matching/settings", {
    threshold: 0.95,
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body.warnings, []);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM audit_events WHERE action = 'matching.settings.update'",
  );
  assert.ok(rows[0].n >= 4);
});

test("calibration on too few labels is recorded, not demonstrated, and cannot be activated", async () => {
  const run = await call("POST", "matching/calibrations");
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(run.body.demonstrated, false);
  assert.ok(run.body.reasons.some((r: string) => /training split/.test(r)));
  const activate = await call(
    "POST",
    `matching/calibrations/${run.body.id}/activate`,
  );
  assert.equal(activate.status, 409);
  assert.equal(activate.body.error, "calibration_not_demonstrated");
  assert.equal(
    (await call("GET", "matching/settings")).body.activeCalibration,
    null,
  );
  const list = await call("GET", "matching/calibrations");
  assert.equal(list.body.items[0].id, run.body.id);
});

test("a demonstrated calibration can be activated, gives calibrated confidence, and a threshold change retires it", async () => {
  // Synthetic labels for 4,000 synthetic file rows, one candidate each, drawn from a known logistic process: the
  // candidate is selected when right and rejected when wrong.
  const scanId = (
    await pool.query(
      "SELECT id FROM scan_jobs WHERE root_id = $1 ORDER BY started_at LIMIT 1",
      [root.id],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO library_files(root_id, relative_path, size_bytes, mtime_ns, archive_status, inspector_version,
                               first_seen_scan_id, last_seen_scan_id)
     SELECT $1, 'synthetic/label-' || n || '.cbz', 1, 0, 'valid', 2, $2, $2 FROM generate_series(1, 4000) n`,
    [root.id, scanId],
  );
  let seed = 4242;
  const rand = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const labels: Record<string, unknown>[] = [];
  for (let n = 1; n <= 4000; n++) {
    const raw = rand();
    const right = rand() < 1 / (1 + Math.exp(-(-10 + 20 * raw)));
    labels.push({
      path: `synthetic/label-${n}.cbz`,
      selected: right ? v1 : null,
      rejected: right ? [] : [v1],
      candidates: [
        {
          releaseId: v1,
          features: {
            rawScore: raw,
            margin: 0,
            missingRate: 0,
            conflicts: 0,
            sourceQuality: 1,
          },
        },
      ],
    });
  }
  await pool.query(
    `INSERT INTO match_labels(file_id, policy_version, selected_release_id, rejected_release_ids, candidates,
                              identity_gates_passed, updated_by, file_sha256)
     SELECT f.id, $2, x.selected, x.rejected, x.candidates, true, 'test',
            encode(sha256(convert_to(f.relative_path, 'UTF8')), 'hex')
     FROM jsonb_to_recordset($1) x(path text, selected uuid, rejected uuid[], candidates jsonb)
     JOIN library_files f ON f.relative_path = x.path AND f.root_id = $3`,
    [JSON.stringify(labels), SCORING_POLICY.version, root.id],
  );
  const run = await call("POST", "matching/calibrations");
  assert.equal(run.status, 201);
  assert.equal(run.body.demonstrated, true, run.body.reasons.join("; "));
  const ev = run.body.evaluation;
  assert.equal(ev.reliability.length, 10);
  // The false-acceptance rate counts one decision per held-out file, on a split stable across reruns.
  assert.equal(ev.files, run.body.split.heldOutFiles);
  assert.equal(run.body.split.seed, SCORING_POLICY.version);
  const rerun = await call("POST", "matching/calibrations");
  assert.deepEqual(rerun.body.split, run.body.split);
  assert.ok(ev.interval.upper <= 0.05);
  assert.equal(ev.interval.method, "clopper-pearson");
  const activated = await call(
    "POST",
    `matching/calibrations/${run.body.id}/activate`,
  );
  assert.equal(activated.status, 200);
  assert.equal(activated.body.activeCalibration.id, run.body.id);

  const m = (
    await call(
      "POST",
      `library/files/${fileId("Star Harbor/Star Harbor v02 (Digital).cbz")}/match`,
    )
  ).body;
  assert.equal(m.calibrationId, run.body.id);
  assert.equal(typeof m.candidates[0].calibratedConfidence, "number");
  // Still review: the edition conflict and the missing import plan are hard gates whatever the confidence.
  assert.equal(m.decision, "NEEDS_REVIEW");

  const changed = await call("PATCH", "matching/settings", {
    threshold: 0.97,
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.activeCalibration, null);
  assert.ok(changed.body.warnings.some((w: string) => /deactivated/.test(w)));
  const after = (
    await call(
      "POST",
      `library/files/${fileId("Star Harbor/Star Harbor v02 (Digital).cbz")}/match`,
    )
  ).body;
  assert.equal(after.calibrationId, null);
  assert.equal(after.candidates[0].calibratedConfidence, null);
  const stale = await call(
    "POST",
    `matching/calibrations/${run.body.id}/activate`,
  );
  assert.equal(stale.body.error, "calibration_threshold_mismatch");
  // Any decrease, even back to the default, is a confirmed action.
  const back = await call("PATCH", "matching/settings", {
    threshold: 0.95,
    confirmLowerThreshold: true,
    reason: "restore the default threshold",
  });
  assert.equal(back.status, 200);
  assert.equal(back.body.threshold, 0.95);
});

test("a scanner row not yet reconciled is never matched or locked", async () => {
  const scanId = (
    await pool.query(
      "SELECT id FROM scan_jobs WHERE root_id = $1 ORDER BY started_at LIMIT 1",
      [root.id],
    )
  ).rows[0].id;
  const pending = (
    await pool.query(
      `INSERT INTO library_files(root_id, relative_path, size_bytes, mtime_ns, archive_status, inspector_version,
                                 first_seen_scan_id, last_seen_scan_id, reconciled)
       VALUES ($1, 'pending/Star Harbor v01.cbz', 1, 0, 'valid', 2, $2, $2, false) RETURNING id`,
      [root.id, scanId],
    )
  ).rows[0].id;
  const match = await call("POST", `library/files/${pending}/match`);
  assert.equal(match.status, 409);
  assert.equal(match.body.error, "file_not_reconciled");
  const lock = await call("PUT", `library/files/${pending}/locks`, {
    field: "number",
    value: "1",
  });
  assert.equal(lock.status, 409);
  assert.equal(lock.body.error, "file_not_reconciled");
  const rows = await pool.query(
    "SELECT (SELECT count(*)::int FROM file_matches WHERE file_id = $1) + (SELECT count(*)::int FROM field_overrides WHERE entity_id = $1) AS n",
    [pending],
  );
  assert.equal(rows.rows[0].n, 0);
  await pool.query("DELETE FROM library_files WHERE id = $1", [pending]);
});

test("no file was approved automatically, and manual ownership is untouched", async () => {
  const auto = await pool.query(
    "SELECT count(*)::int AS n FROM file_matches WHERE status = 'auto-approved'",
  );
  assert.equal(auto.rows[0].n, 0);
  const manual = await pool.query(
    "SELECT count(*)::int AS n FROM manual_tracking",
  );
  assert.equal(manual.rows[0].n, 0);
});

test("the matching endpoints are in the OpenAPI document", async () => {
  const { paths } = (await call("GET", "openapi.json")).body;
  for (const path of [
    "/api/v1/library/files/{id}/match",
    "/api/v1/library/files/{id}/match/selection",
    "/api/v1/library/files/{id}/match/rejections",
    "/api/v1/library/files/{id}/locks",
    "/api/v1/library/matches",
    "/api/v1/matching/settings",
    "/api/v1/matching/calibrations",
    "/api/v1/matching/calibrations/{id}/activate",
  ])
    assert.ok(paths[path], path);
  const candidate =
    paths["/api/v1/library/files/{id}/match"].post.responses["200"].content[
      "application/json"
    ].schema.properties.candidates.items.properties;
  assert.ok(candidate.rawScore && candidate.calibratedConfidence);
});
