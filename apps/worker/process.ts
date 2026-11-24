import { DelayedError, type Job, UnrecoverableError } from "bullmq";
import { pool } from "../../packages/db";
import type { MetadataProvider } from "../../packages/providers";
import { PublisherCooldown } from "../../packages/providers/transport";
import { sync } from "./sync";

export function catalogProcessor(providers?: readonly MetadataProvider[]) {
  return async function processJob(job: Job, token?: string) {
    const id = String(job.id);
    await pool.query(
      `INSERT INTO job_runs(id,source,state,started_at,attempts) VALUES($1,$2,'running',now(),$3)
       ON CONFLICT(id) DO UPDATE SET state='running',attempts=excluded.attempts,started_at=now(),finished_at=null,detail=null`,
      [id, job.name, job.attemptsMade + 1],
    );
    try {
      let detail: string;
      if (job.name === "catalog-health") {
        await pool.query("SELECT 1 FROM releases LIMIT 1");
        detail = "Catalog reachable";
      } else {
        // The original scheduled tick stays fixed when BullMQ delays this job.
        const scheduledFor =
          job.repeatJobKey === "daily-" + job.name
            ? job.timestamp + (job.opts.delay ?? 0)
            : undefined;
        detail = await sync(job, providers, scheduledFor);
      }
      await job.updateProgress(100);
      await pool.query(
        "UPDATE job_runs SET state='completed',detail=$2,finished_at=now() WHERE id=$1",
        [id, detail],
      );
    } catch (error) {
      if (error instanceof PublisherCooldown) {
        await pool.query(
          "UPDATE job_runs SET state='delayed',attempts=$2,detail=$3 WHERE id=$1",
          [id, job.attemptsMade, error.message],
        );
        await job.moveToDelayed(error.retryAt, token);
        throw new DelayedError();
      }
      const message = error instanceof Error ? error.message : "Sync failed";
      await pool.query(
        "UPDATE job_runs SET state='failed',detail=$2,finished_at=now() WHERE id=$1",
        [id, message.slice(0, 350)],
      );
      if (
        /Publisher HTTP (401|403)|robots policy disallows|Unknown publisher/.test(
          message,
        )
      ) {
        throw new UnrecoverableError(message);
      }
      throw error;
    }
  };
}
