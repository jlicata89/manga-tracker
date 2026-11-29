import { Queue, Worker, type Processor } from "bullmq";
import { pool } from "../../packages/db";
import { catalogProcessor } from "./process";

export async function startHealthChecks(catalog: Queue, interval: number) {
  const options = {
    connection: catalog.opts.connection,
    prefix: catalog.opts.prefix,
  };
  const queue = new Queue(catalog.name + "-health", options);
  await catalog.removeJobScheduler("catalog-health");
  // The scheduler name is part of the stored job ID. Keep it distinct from
  // the retired scheduler so overlapping upgrade runs retain their own history.
  await queue.upsertJobScheduler(
    "worker-heartbeat",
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
  const check: Processor = catalogProcessor();
  const worker = new Worker(
    queue.name,
    async (job, token) => {
      try {
        await check(job, token);
      } finally {
        await pool.query(`
        DELETE FROM job_runs WHERE source='catalog-health' AND state IN ('completed','failed')
        AND id IN (
          SELECT id FROM job_runs WHERE source='catalog-health' AND state IN ('completed','failed')
          ORDER BY finished_at DESC NULLS LAST, id DESC OFFSET 100
        )`);
      }
    },
    options,
  );
  return { queue, worker };
}
