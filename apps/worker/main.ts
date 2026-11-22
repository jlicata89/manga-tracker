import { Queue, Worker } from "bullmq";
import { catalogProcessor } from "./process";
import { sources } from "../../packages/providers/publishers";
import { pool } from "../../packages/db";
import { redisConnection } from "../../packages/config";
const connection = redisConnection();
const queue = new Queue("catalog", { connection });
const interval = Number(process.env.JOB_INTERVAL_MS || 60000);
if (!Number.isSafeInteger(interval) || interval < 1000)
  throw Error("Invalid JOB_INTERVAL_MS");
await queue.upsertJobScheduler(
  "catalog-health",
  { every: interval },
  {
    name: "catalog-health",
    opts: {
      attempts: 4,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    },
  },
);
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
worker.on("error", () =>
  console.error(JSON.stringify({ event: "worker_error" })),
);
worker.on("failed", (job) =>
  console.error(JSON.stringify({ event: "job_failed", id: job?.id })),
);
async function stop() {
  await worker.close();
  await queue.close();
  await pool.end();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
