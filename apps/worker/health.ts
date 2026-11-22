import { pool } from "../../packages/db";
try {
  const result = await pool.query(
    "SELECT 1 FROM job_runs WHERE source='catalog-health' AND state='completed' AND finished_at>now()-($1 * interval '1 millisecond') LIMIT 1",
    [Number(process.env.JOB_INTERVAL_MS || 60000) * 3],
  );
  process.exitCode = result.rowCount ? 0 : 1;
} finally {
  await pool.end();
}
