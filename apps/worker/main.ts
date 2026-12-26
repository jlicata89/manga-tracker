import { Queue, Worker } from "bullmq";
import { catalogProcessor } from "./process";
import { libraryProcessor } from "./library";
import { startInboxMonitor } from "./inbox";
import { listRoots } from "../../packages/library/roots";
import { recoverImports } from "../../packages/importer/service";
import { startHealthChecks } from "./health-queue";
import { sources } from "../../packages/providers/publishers";
import { pool } from "../../packages/db";
import { redisConnection } from "../../packages/config";
const connection = redisConnection();
const queue = new Queue("catalog", { connection });
const interval = Number(process.env.JOB_INTERVAL_MS || 60000);
if (!Number.isSafeInteger(interval) || interval < 1000)
  throw Error("Invalid JOB_INTERVAL_MS");
const health = await startHealthChecks(queue, interval);
for (const s of sources.filter((s) => !s.enabled))
  await queue.removeJobScheduler("daily-" + s.id);
for (const source of sources.filter((s) => s.enabled))
  await queue.upsertJobScheduler(
    "daily-" + source.id,
    { every: 86400000 },
    {
      name: source.id,
      opts: {
        attempts: 4,
        backoff: { type: "exponential", delay: 60000, jitter: 0.25 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    },
  );
const worker = new Worker("catalog", catalogProcessor(), {
  connection,
  concurrency: 1,
});
// Library scans: a separate queue so disk-heavy scans never hold up publisher crawls. Scheduled only when
// LIBRARY_SCAN_INTERVAL_MS is set; roots are configured with `npm run library`.
const libraryQueue = new Queue("library", { connection });
const scanInterval = process.env.LIBRARY_SCAN_INTERVAL_MS;
if (scanInterval) {
  const every = Number(scanInterval);
  if (!Number.isSafeInteger(every) || every < 60000)
    throw Error("Invalid LIBRARY_SCAN_INTERVAL_MS");
  await libraryQueue.upsertJobScheduler(
    "library-scan-all",
    { every },
    {
      name: "scan-all",
      opts: { attempts: 1, removeOnComplete: 50, removeOnFail: 100 },
    },
  );
} else await libraryQueue.removeJobScheduler("library-scan-all");
const libraryWorker = new Worker("library", libraryProcessor, {
  connection,
  concurrency: 1,
});
const stopInbox = startInboxMonitor({
  interval: process.env.IMPORT_INBOX_INTERVAL_MS,
  roots: listRoots,
  async enqueue() {
    await libraryQueue.add(
      "inbox-reconcile",
      {},
      {
        deduplication: { id: "inbox-reconcile" },
        attempts: 1,
        removeOnComplete: 50,
        removeOnFail: 100,
      },
    );
  },
  recover:
    process.env.IMPORT_WRITE_ENABLED === "true" &&
    process.env.IMPORT_OUTPUT_ROOT
      ? recoverImports
      : undefined,
});
for (const consumer of [worker, libraryWorker, health.worker]) {
  consumer.on("error", () =>
    console.error(JSON.stringify({ event: "worker_error" })),
  );
  consumer.on("failed", (job) =>
    console.error(JSON.stringify({ event: "job_failed", id: job?.id })),
  );
}
async function stop() {
  await Promise.all([
    stopInbox(),
    worker.close(),
    libraryWorker.close(),
    health.worker.close(),
  ]);
  await Promise.all([
    queue.close(),
    libraryQueue.close(),
    health.queue.close(),
  ]);
  await pool.end();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
