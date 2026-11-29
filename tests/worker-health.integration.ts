import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import pg from "pg";
import { redisConnection } from "../packages/config";

test(
  "publisher work can span the probe deadline while health runs stay current and bounded",
  { timeout: 30000 },
  async (t) => {
    const suffix = randomUUID().replaceAll("-", "");
    const schema = "verify_health_" + suffix;
    const url = new URL(process.env.DATABASE_URL!);
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    process.env.JOB_INTERVAL_MS = "1000";
    const { pool } = await import("../packages/db");
    const { startHealthChecks } = await import("../apps/worker/health-queue");
    const connection = redisConnection();
    const catalog = new Queue("verify-health-" + suffix, { connection });
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const publisher = new Worker(catalog.name, () => blocked, { connection });
    const workers = [publisher];
    const queues = [catalog];
    t.after(async () => {
      finish();
      await Promise.all(workers.map((worker) => worker.close()));
      for (const queue of queues) {
        await queue.obliterate();
        await queue.close();
      }
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    });
    execFileSync(process.execPath, [
      "--import",
      "tsx",
      "packages/db/migrate.ts",
    ]);
    await pool.query(`INSERT INTO job_runs(id,source,state,finished_at)
    SELECT 'sample-' || n,'catalog-health',CASE WHEN n % 2=0 THEN 'completed' ELSE 'failed' END,
           now() - n * interval '1 hour' FROM generate_series(1,110) n`);
    await pool.query(`INSERT INTO job_runs(id,source,state,finished_at) VALUES
    ('pending','catalog-health','running',null),
    ('sync','seven-seas','completed',now() - interval '1 year')`);

    const active = once(publisher, "active", {
      signal: AbortSignal.timeout(5000),
    });
    const longJob = await catalog.add("publisher", {});
    await active;
    await catalog.upsertJobScheduler(
      "catalog-health",
      { every: 1000 },
      { name: "catalog-health" },
    );
    const health = await startHealthChecks(catalog, 1000);
    workers.push(health.worker);
    queues.push(health.queue);
    assert.equal(await catalog.getJobSchedulersCount(), 0);
    await once(health.worker, "completed", {
      signal: AbortSignal.timeout(5000),
    });
    await delay(3200);
    assert.equal(await longJob.getState(), "active");
    execFileSync(process.execPath, [
      "--import",
      "tsx",
      "apps/worker/health.ts",
    ]);
    await health.worker.close();

    const retained = await pool.query<{ id: string }>(`
    SELECT id FROM job_runs WHERE source='catalog-health' AND state IN ('completed','failed')`);
    assert.equal(retained.rowCount, 100);
    assert.ok(
      retained.rows.some((row) =>
        row.id.startsWith("repeat:worker-heartbeat:"),
      ),
    );
    assert.ok(retained.rows.some((row) => row.id === "sample-1"));
    assert.ok(retained.rows.every((row) => row.id !== "sample-110"));
    assert.equal(
      (
        await pool.query(
          "SELECT id FROM job_runs WHERE id IN ('pending','sync')",
        )
      ).rowCount,
      2,
    );
  },
);
