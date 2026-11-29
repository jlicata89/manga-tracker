import type { Job } from "bullmq";
import { isDeepStrictEqual } from "node:util";
import { providerCache } from "../../packages/db/provider-cache";
import { AmbiguousProductError, ingest } from "../../packages/db/catalog";
import {
  recordListingIssue,
  type ListingObservation,
} from "../../packages/db/snapshot";
import {
  candidate,
  type MetadataProvider,
  type ReleaseCandidate,
} from "../../packages/providers";
import { createPublishers } from "../../packages/providers/publishers";
const providers = createPublishers(providerCache);

function mergeCandidates(
  rows: ListingObservation[],
): ReleaseCandidate | undefined {
  const first = rows[0];
  if (!("seriesId" in first)) return;
  if (rows.length === 1) return first;
  const merged = new Map<string, unknown>();
  for (const row of rows) {
    if (!("seriesId" in row)) return;
    for (const [field, value] of Object.entries(row)) {
      if (
        value == null ||
        ((field === "status" || field === "dateKind") && value === "unknown")
      )
        continue;
      if (merged.has(field) && merged.get(field) !== value) return;
      merged.set(field, value);
    }
  }
  // Validate related fields together: a dated observation cannot supplement an explicit withdrawal.
  return candidate.safeParse({ ...first, ...Object.fromEntries(merged) }).data;
}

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
    // Series titles are compared within one page. Every current provider returns one document per page, with
    // its own fetch time and citation (Seven Seas: the release list, then the archive), so pages are separate
    // observations. A provider that splits one delivery across pages must compare titles across its pages.
    const titles = new Map<string, string>();
    const disputedSeries = new Set<string>();
    for (const { seriesId, series } of result.data) {
      const previous = titles.get(seriesId);
      if (previous !== undefined && previous !== series) {
        disputedSeries.add(seriesId);
        warnings.add(
          `Reconcile conflicting ${p.id} series titles for ${seriesId}`,
        );
      } else titles.set(seriesId, series);
    }
    const groups = new Map<string, ListingObservation[]>();
    for (const row of [...result.data, ...(result.exclusions ?? [])]) {
      const key = JSON.stringify([row.productId, row.format]);
      const rows = groups.get(key);
      if (rows) rows.push(row);
      else groups.set(key, [row]);
    }
    for (const rows of groups.values()) {
      const row = rows[0];
      const excluded = rows.every((other) => "classification" in other);
      const merged = mergeCandidates(rows);
      try {
        if (!merged) {
          if (!excluded || rows.some((other) => !isDeepStrictEqual(row, other)))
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
        } else {
          await ingest(
            p.id,
            p.version,
            merged,
            result.fetchedAt,
            result.sourceUrl,
            warnings,
            disputedSeries.has(merged.seriesId),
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
