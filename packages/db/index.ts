import pg from "pg";
import { required } from "../config";
pg.types.setTypeParser(1082, (value) => value);
export const pool = new pg.Pool({
  connectionString: required("DATABASE_URL"),
  max: 8,
  connectionTimeoutMillis: 4000,
  statement_timeout: 15000,
});
pool.on("error", () =>
  console.error(JSON.stringify({ event: "idle_database_connection_lost" })),
);
export async function transaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
