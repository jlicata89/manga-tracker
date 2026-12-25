import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Queue } from "bullmq";
import pg from "pg";
import { redisConnection } from "../packages/config";
import { buildZip, pages } from "./support/zip-builder";

// A private queue keeps this test's HTTP reconciliation request away from the
// Compose worker. Its scanner, inbox, database schema and jobs are synthetic.
test("inbox API isolates reconciliation, review and explicit approvals", async (t) => {
  const suffix = randomUUID().replaceAll("-", "");
  const schema = "verify_import_api_" + suffix;
  const queue = new Queue("verify-inbox-" + suffix, {
    connection: redisConnection(),
  });
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query("CREATE SCHEMA " + schema);
  const inbox = await mkdtemp(join(tmpdir(), "mt-import-api-"));
  t.after(async () => {
    try {
      await queue.obliterate();
    } finally {
      await queue.close();
      await rm(inbox, { recursive: true, force: true });
      await db.query("DROP SCHEMA " + schema + " CASCADE");
      await db.end();
    }
  });

  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = url.href;
  delete process.env.IMPORT_WRITE_ENABLED;
  delete process.env.IMPORT_OUTPUT_ROOT;
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
  const { buildApp } = await import("../apps/api/app");
  const app = await buildApp(undefined, queue.name);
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
  const call = (
    path: string,
    payload?: Record<string, unknown>,
    extra: Record<string, string> = {},
  ) =>
    app.inject({
      method: payload === undefined ? "GET" : "POST",
      url: "/api/v1/" + path,
      headers: { origin, cookie, ...extra },
      payload,
    });
  await t.test(
    "authentication, origin, pagination, IDs and reconcile inputs",
    async () => {
      assert.equal((await app.inject("/api/v1/inbox/jobs")).statusCode, 401);
      assert.equal(
        (await call("reviews", undefined, { cookie: "" })).statusCode,
        401,
      );
      assert.equal(
        (await call("inbox/reconcile", {}, { origin: "https://other.example" }))
          .statusCode,
        403,
      );
      assert.equal(
        (await call("inbox/reconcile", { root: "../other" })).statusCode,
        400,
      );
      assert.equal(await queue.getWaitingCount(), 0);
      for (const path of [
        "reviews?status=unknown",
        "reviews?cursor=-1",
        "reviews/not-a-uuid",
        "inbox/jobs?limit=101",
        "inbox/jobs?status=bad",
      ]) {
        assert.equal((await call(path)).statusCode, 400, path);
      }
      assert.equal((await call("reviews/" + randomUUID())).statusCode, 404);
      assert.deepEqual((await call("reviews?status=open")).json(), {
        items: [],
        nextCursor: null,
      });
      const first = await call("inbox/reconcile", {});
      assert.equal(first.statusCode, 202);
      const repeated = await call("inbox/reconcile", {});
      assert.equal(repeated.statusCode, 202);
      assert.equal(repeated.json().id, first.json().id);
      const jobs = await queue.getWaiting();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].name, "inbox-reconcile");
      assert.deepEqual(jobs[0].data, {});
    },
  );

  const { addRoot } = await import("../packages/library/roots");
  const { scanRoot } = await import("../packages/library/scan");
  const { observeInbox } = await import("../packages/importer/service");
  const root = await addRoot({ label: "incoming", path: inbox, kind: "inbox" });
  const files = ["Star Harbor v01.cbz", "Star Harbor v02.cbz"];
  const content = files.map((_, i) => buildZip(pages(i + 1)));
  for (const [i, name] of files.entries())
    await writeFile(join(inbox, name), content[i]);
  assert.equal((await scanRoot(root.id)).status, "completed");
  await observeInbox(root.id);

  const page = (await call("inbox/jobs?status=STABILIZING&limit=1")).json();
  assert.equal(page.items.length, 1);
  assert.equal(page.nextCursor, 1);
  const next = (
    await call(
      "inbox/jobs?status=STABILIZING&limit=1&cursor=" + page.nextCursor,
    )
  ).json();
  assert.equal(next.items.length, 1);
  assert.equal(next.nextCursor, null);
  const { id, revision } = page.items[0];
  assert.notEqual(next.items[0].id, id);
  const path = "reviews/" + id;
  assert.deepEqual((await call(path)).json(), page.items[0]);
  const key = { "idempotency-key": randomUUID() };

  await t.test(
    "review actions require confirmation, current revision and a key",
    async () => {
      for (const value of [
        "short",
        "contains spaces",
        "duplicate,key",
        "x".repeat(201),
      ]) {
        const invalid = await call(
          path + "/cancel",
          { revision },
          { "idempotency-key": value },
        );
        assert.equal(invalid.statusCode, 400);
        assert.equal(invalid.json().error, "idempotency_key_required");
      }
      for (const action of ["approve", "reject", "ignore", "retry", "cancel"]) {
        const payload =
          action === "approve" ? { revision, confirm: true } : { revision };
        const res = await call(path + "/" + action, payload);
        assert.equal(res.statusCode, 400, action);
        assert.equal(res.json().error, "idempotency_key_required");
      }
      assert.equal(
        (
          await call(
            path + "/approve",
            { revision, confirm: true },
            { ...key, origin: "https://other.example" },
          )
        ).statusCode,
        403,
      );
      for (const body of [
        { revision },
        { revision, confirm: false },
        { revision, confirm: "true" },
        { revision, confirm: true, destination: "../other.cbz" },
        { revision: 0, confirm: true },
      ]) {
        assert.equal(
          (await call(path + "/approve", body, key)).statusCode,
          400,
        );
      }
      for (const body of [
        { revision, collision: "overwrite" },
        { revision, sourcePath: "/outside" },
        { revision, document: {} },
      ]) {
        assert.equal((await call(path + "/preview", body)).statusCode, 400);
      }
      const stale = await call(
        path + "/cancel",
        { revision: revision + 1 },
        key,
      );
      assert.equal(stale.statusCode, 409);
      assert.equal((await call(path)).json().revision, revision);
    },
  );

  await t.test(
    "batch approval binds the explicit count to distinct reviewed jobs",
    async () => {
      const job = { id, revision };
      const second = { id: next.items[0].id, revision: next.items[0].revision };
      const batch = { items: [job, second], count: 2, confirm: true };
      const route = "reviews/approve-batch";
      assert.equal((await call(route, batch)).statusCode, 400);
      for (const body of [
        { ...batch, confirm: false },
        { ...batch, count: 1 },
        { ...batch, items: [job, job] },
        { ...batch, items: [job, { id: id.toUpperCase(), revision }] },
        {
          ...batch,
          items: [job, { ...second, destinationPath: "../other.cbz" }],
        },
        {
          ...batch,
          count: 21,
          items: Array.from({ length: 21 }, () => ({
            id: randomUUID(),
            revision: 1,
          })),
        },
      ])
        assert.equal((await call(route, body, key)).statusCode, 400);
      const unpreviewed = await call(route, batch, key);
      assert.equal(unpreviewed.statusCode, 409);
      assert.equal(unpreviewed.json().error, "preview_required");
      assert.deepEqual((await call(path)).json(), page.items[0]);
      assert.deepEqual(
        (await call("reviews/" + second.id)).json(),
        next.items[0],
      );
    },
  );

  await t.test(
    "cancellation is durable, replayable and leaves both source archives in place",
    async () => {
      const cancel = () => call(path + "/cancel", { revision }, key);
      const result = await cancel();
      assert.equal(result.statusCode, 200);
      assert.equal(result.json().state, "CANCELLED");
      assert.ok(result.json().revision > revision);
      assert.deepEqual((await cancel()).json(), result.json());
      assert.deepEqual((await call(path)).json(), result.json());
      const filtered = await call("inbox/jobs?status=CANCELLED");
      assert.deepEqual(filtered.json().items, [result.json()]);
      for (const [i, name] of files.entries())
        assert.deepEqual(await readFile(join(inbox, name)), content[i]);
    },
  );

  await t.test(
    "OpenAPI describes review actions and required idempotency headers",
    async () => {
      const { paths } = (await call("openapi.json")).json();
      for (const path of [
        "/inbox/jobs",
        "/inbox/reconcile",
        "/reviews",
        "/reviews/{id}",
        "/reviews/{id}/preview",
      ]) {
        assert.ok(paths["/api/v1" + path], path);
      }
      for (const action of [
        "{id}/approve",
        "{id}/reject",
        "{id}/ignore",
        "{id}/retry",
        "{id}/cancel",
        "approve-batch",
      ]) {
        const op = paths["/api/v1/reviews/" + action].post;
        assert.ok(
          op.parameters.some(
            (p: { name: string; in: string; required: boolean }) =>
              p.in === "header" &&
              p.name.toLowerCase() === "idempotency-key" &&
              p.required,
          ),
          action,
        );
      }
    },
  );
});
