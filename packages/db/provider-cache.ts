import type { Cache } from "../providers/transport";
import { pool } from "./index";
export const providerCache: Cache = {
  retryAt: async (origin) => {
    const row = (
      await pool.query("SELECT retry_at FROM provider_limits WHERE origin=$1", [
        origin,
      ])
    ).rows[0];
    return row?.retry_at.getTime() ?? 0;
  },
  holdUntil: async (origin, until) => {
    await pool.query(
      "INSERT INTO provider_limits(origin,retry_at) VALUES($1,$2) ON CONFLICT(origin) DO UPDATE SET retry_at=greatest(provider_limits.retry_at,excluded.retry_at)",
      [origin, new Date(until)],
    );
  },
  get: async (url) => {
    const r = (
      await pool.query("SELECT * FROM provider_cache WHERE url=$1", [url])
    ).rows[0];
    return r
      ? {
          body: r.body,
          etag: r.etag,
          modified: r.modified,
          fetchedAt: r.fetched_at.getTime(),
        }
      : undefined;
  },
  put: async (url, r) => {
    await pool.query(
      "INSERT INTO provider_cache VALUES($1,$2,$3,$4,$5) ON CONFLICT(url) DO UPDATE SET body=excluded.body,etag=excluded.etag,modified=excluded.modified,fetched_at=excluded.fetched_at",
      [url, r.body, r.etag, r.modified, new Date(r.fetchedAt)],
    );
  },
};
