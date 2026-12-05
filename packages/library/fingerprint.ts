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

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping results in input order; stops at a failure. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      // After a failure no new item is started; calls already in flight finish.
      while (!failed && next < items.length) {
        const i = next++;
        try {
          results[i] = await fn(items[i]);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    },
  );
  await Promise.all(workers);
  return results;
}
