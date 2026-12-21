import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue, QueueEvents, Worker } from "bullmq";
import pg from "pg";
import { redisConnection } from "../packages/config";
import { buildZip, makePng, pages } from "./support/zip-builder";

// How a scan's outcome reaches automation: BullMQ jobs on a throwaway queue, and the CLI's exit code. Files are
// synthetic, in a fresh temporary directory.

/**
 * Makes `root` a library whose walk stops on a real I/O error: directories nested until their path is longer than the
 * kernel can report (ENAMETOOLONG). Built through open handles, because no path that long can be passed to mkdir.
 */
async function makeUnwalkable(root: string) {
  const name = "d".repeat(250);
  let handle = await open(root, "r");
  for (let i = 0; i < 17; i++) {
    const child = `/proc/self/fd/${handle.fd}/${name}`;
    await mkdir(child);
    const next = await open(child, "r");
    await handle.close();
    handle = next;
  }
  await handle.close();
}

test(
  "a failed scan fails its job and the CLI, keeps its recorded result, and does not stop other roots",
  { timeout: 120_000 },
  async (t) => {
    const suffix = randomUUID().replaceAll("-", "");
    const schema = "verify_library_jobs_" + suffix;
    const url = new URL(process.env.DATABASE_URL!);
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    const workspace = await mkdtemp(join(tmpdir(), "mt-library-jobs-"));
    const { pool } = await import("../packages/db");
    const connection = redisConnection();
    const name = "verify-library-" + suffix;
    const queue = new Queue(name, { connection });
    const queueEvents = new QueueEvents(name, { connection });
    const { addRoot } = await import("../packages/library/roots");
    const { libraryProcessor } = await import("../apps/worker/library");
    const worker = new Worker(name, libraryProcessor, { connection });
    t.after(async () => {
      try {
        await worker.close();
        await queueEvents.close();
        // This randomly named queue belongs to this test alone.
        await queue.obliterate({ force: true });
      } finally {
        await queue.close();
        await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
        // rm walks by descriptor, so it can delete paths longer than PATH_MAX.
        execFileSync("rm", ["-rf", workspace]);
      }
    });
    execFileSync(process.execPath, [
      "--import",
      "tsx",
      "packages/db/migrate.ts",
    ]);
    await queueEvents.waitUntilReady();
    const failures: string[] = [];
    worker.on("failed", (job) => failures.push(job!.name));

    const makeRoot = async (label: string) => {
      const path = join(workspace, label);
      await mkdir(path);
      await writeFile(
        join(path, "0.cbz"),
        buildZip(pages(1).map((p) => ({ ...p, data: makePng(1) }))),
      );
      return addRoot({ label, path, missingGraceHours: 0 });
    };
    // Roots are scanned in label order, so the failing one comes first.
    const bad = await makeRoot("a-failing");
    const good = await makeRoot("b-healthy");
    await makeUnwalkable(bad.path);
    const scans = async (rootId: string) =>
      (
        await pool.query(
          "SELECT status, error FROM scan_jobs WHERE root_id = $1 ORDER BY started_at",
          [rootId],
        )
      ).rows;
    const run = async (jobName: string, data: object) => {
      const job = await queue.add(jobName, data, { attempts: 1 });
      const outcome = await job.waitUntilFinished(queueEvents, 30_000).then(
        () => "completed",
        (error: Error) => error.message,
      );
      return { outcome, state: await job.getState() };
    };
    const invokeCli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "packages/library/cli.ts", ...args],
        { encoding: "utf8", timeout: 30_000 },
      );
    const cli = (label: string) => {
      const r = invokeCli("scan", label);
      return { code: r.status, status: JSON.parse(r.stdout).status as string };
    };

    const single = await run("scan", { rootId: bad.id });
    assert.equal(single.state, "failed");
    assert.match(single.outcome, /Library scan .* failed: .*ENAMETOOLONG/);
    const recorded = await scans(bad.id);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].status, "failed", "the scan's result is kept");
    assert.match(recorded[0].error, /nothing was marked missing/);

    const all = await run("scan-all", {});
    assert.equal(all.state, "failed");
    assert.match(all.outcome, /ENAMETOOLONG/);
    assert.deepEqual(
      (await scans(good.id)).map((s) => s.status),
      ["completed"],
      "the root after the failing one was still scanned",
    );
    assert.deepEqual(failures, ["scan", "scan-all"], "the handler ran");

    assert.deepEqual(cli("a-failing"), { code: 1, status: "failed" });
    assert.deepEqual(cli("b-healthy"), { code: 0, status: "completed" });

    await t.test(
      "CLI rejects malformed commands before starting any scan",
      async () => {
        const before = await scans(good.id);
        for (const args of [
          ["dry-run"],
          ["--mod", "dry-run"],
          ["--mode", "dry-run", "--mode", "full"],
          ["--kind", "library"],
          ["--hash-mib-per-second", "--allow-mass-missing"],
          ...["oops", "0", "-1", "Infinity", "1e308"].map((value) => [
            "--hash-mib-per-second",
            value,
          ]),
        ]) {
          const rejected = invokeCli("scan", "b-healthy", ...args);
          assert.equal(rejected.status, 2, args.join(" "));
          assert.equal(rejected.stdout, "");
          assert.ok(rejected.stderr.trim());
        }
        assert.deepEqual(await scans(good.id), before);
        const valid = invokeCli(
          "scan",
          "b-healthy",
          "--mode",
          "dry-run",
          "--hash-mib-per-second",
          "0.5",
        );
        assert.equal(valid.status, 0, valid.stderr);
        assert.equal(JSON.parse(valid.stdout).mode, "dry-run");
      },
    );

    // An offline share is an expected outcome, not a failure.
    await rename(good.path, good.path + "-away");
    assert.equal((await run("scan", { rootId: good.id })).state, "completed");
    assert.deepEqual(cli("b-healthy"), { code: 0, status: "root-unavailable" });
  },
);
