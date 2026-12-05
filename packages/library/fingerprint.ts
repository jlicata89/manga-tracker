import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { createReadStream } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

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
 * SHA-256 of a file, read in 1 MiB chunks. `bytesPerSecond` throttles the read so a full reindex does not saturate
 * a NAS or parity disk; unset means unthrottled.
 */
export async function sha256File(
  path: string,
  options: { bytesPerSecond?: number } = {},
): Promise<string> {
  const hash = createHash("sha256");
  const started = Date.now();
  let read = 0;
  for await (const chunk of createReadStream(path, {
    highWaterMark: 1024 * 1024,
  })) {
    hash.update(chunk as Buffer);
    read += (chunk as Buffer).length;
    if (options.bytesPerSecond && options.bytesPerSecond > 0) {
      const due = started + (read / options.bytesPerSecond) * 1000;
      const wait = due - Date.now();
      if (wait > 0) await sleep(wait);
    }
  }
  return hash.digest("hex");
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping results in input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
