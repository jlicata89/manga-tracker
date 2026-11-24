import type { Job } from "bullmq";
import { isDeepStrictEqual } from "node:util";
import { providerCache } from "../../packages/db/provider-cache";
import { AmbiguousProductError, ingest } from "../../packages/db/catalog";
import {
  recordListingIssue,
  type ListingObservation,
} from "../../packages/db/snapshot";
import type { MetadataProvider } from "../../packages/providers";
import { createPublishers } from "../../packages/providers/publishers";
const providers = createPublishers(providerCache);
export async function sync(
  job: Pick<Job, "name" | "updateProgress">,
  available: readonly MetadataProvider[] = providers,
  scheduledFor?: number,
) {
  const p = available.find((p) => p.id === job.name);
  if (!p?.getCalendar) throw Error("Unknown publisher");
  let cursor: string | undefined;
  let n = 0;
  const warnings = new Set<string>();
  do {
    const result = await p.getCalendar(
      { from: "0001-01-01", to: "9999-12-31" },
      cursor,
      scheduledFor,
    );
    for (const message of result.warnings) warnings.add(message);
    const groups = new Map<string, ListingObservation[]>();
    for (const row of [...result.data, ...(result.exclusions ?? [])]) {
      const key = JSON.stringify([row.productId, row.format]);
      const rows = groups.get(key);
      if (rows) rows.push(row);
      else groups.set(key, [row]);
    }
    for (const rows of groups.values()) {
      const row = rows[0];
      const conflicting = rows.some((other) => !isDeepStrictEqual(row, other));
      const excluded = rows.every((other) => "classification" in other);
      try {
        if (conflicting || excluded) {
          if (conflicting)
            warnings.add(
              `Reconcile contradictory ${p.id} listing for ${row.productId} (${row.format})`,
            );
          await recordListingIssue(
            p.id,
            p.version,
            rows,
            result.fetchedAt,
            result.sourceUrl,
            excluded ? "exclusion" : "contradiction",
          );
        } else if ("seriesId" in row) {
          await ingest(
            p.id,
            p.version,
            row,
            result.fetchedAt,
            result.sourceUrl,
            warnings,
          );
        }
      } catch (error) {
        if (!(error instanceof AmbiguousProductError)) throw error;
        warnings.add(error.message);
      }
      n++;
      if (n % 25 === 0) await job.updateProgress({ checked: n });
    }
    cursor = result.cursor;
  } while (cursor);
  return [n + " edition releases checked", ...warnings].join(". ");
}
