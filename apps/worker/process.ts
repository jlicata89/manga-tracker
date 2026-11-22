import { type Job, UnrecoverableError } from "bullmq";
import { pool } from "../../packages/db";
import type { MetadataProvider } from "../../packages/providers";
import { sync } from "./sync";

export function catalogProcessor(providers?: readonly MetadataProvider[]) {
  return async function processJob(job: Job) {
    const id = String(job.id);
    await pool.query(
      `INSERT INTO job_runs(id,source,state,started_at,attempts) VALUES($1,$2,'running',now(),1)
       ON CONFLICT(id) DO UPDATE SET state='running',attempts=job_runs.attempts+1,started_at=now(),finished_at=null,detail=null`,
      [id, job.name],
    );
    try {
      let detail: string;
      if (job.name === "catalog-health") {
        await pool.query("SELECT 1 FROM releases LIMIT 1");
        detail = "Catalog reachable";
      } else {
        detail = await sync(job, providers);
      }
      await job.updateProgress(100);
      await pool.query(
        "UPDATE job_runs SET state='completed',detail=$2,finished_at=now() WHERE id=$1",
        [id, detail],
      );
    } catch (error) {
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
