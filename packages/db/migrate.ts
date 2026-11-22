import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pool, transaction } from "./index";
const dir = new URL("./migrations/", import.meta.url);
try {
  await transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(68017354)");
    await c.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const name of (await readdir(dir))
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      const sql = (await readFile(new URL(name, dir), "utf8")).replace(
        /\r\n/g,
        "\n",
      );
      const digest = createHash("sha256").update(sql).digest("hex");
      const prev = await c.query(
        "SELECT digest FROM schema_migrations WHERE version=$1",
        [name],
      );
      if (prev.rowCount) {
        if (prev.rows[0].digest !== digest)
          throw Error("Changed migration " + name);
        continue;
      }
      await c.query(sql);
      await c.query(
        "INSERT INTO schema_migrations(version,digest) VALUES($1,$2)",
        [name, digest],
      );
      console.log("Applied " + name);
    }
  });
} finally {
  await pool.end();
}
