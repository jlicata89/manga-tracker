import type { BigIntStats } from "node:fs";

/** Fast change-detection fingerprint from lstat: no file content is read. */
export interface StatFingerprint {
  size: bigint;
  mtimeNs: bigint;
  /** `device:inode` (the file index on Windows); absent when the filesystem reports none. */
  fileId?: string;
}

export function statFingerprint(stat: BigIntStats): StatFingerprint {
  return {
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ...(stat.ino !== 0n ? { fileId: `${stat.dev}:${stat.ino}` } : {}),
  };
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight, keeping results in input order.
 *
 * At the first failure no new item is started and `stopped` is aborted, so calls in flight can end early. The returned
 * promise settles only after every call has settled, then rejects with that first failure; later failures are dropped.
 * A caller may therefore release what the calls use (the scan's root handle) as soon as it settles.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, stopped: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const stop = new AbortController();
  let firstFailure: unknown;
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (!stop.signal.aborted && next < items.length) {
        const i = next++;
        try {
          results[i] = await fn(items[i], stop.signal);
        } catch (error) {
          if (!stop.signal.aborted) {
            firstFailure = error;
            stop.abort(new Error("stopped: another item failed"));
          }
        }
      }
    },
  );
  await Promise.all(workers);
  if (stop.signal.aborted) throw firstFailure;
  return results;
}
