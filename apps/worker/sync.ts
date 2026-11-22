import type { Job } from "bullmq";
import { providerCache } from "../../packages/db/provider-cache";
import { AmbiguousProductError, ingest } from "../../packages/db/catalog";
import type { MetadataProvider } from "../../packages/providers";
import { createPublishers } from "../../packages/providers/publishers";
const providers = createPublishers(providerCache);
export async function sync(
  job: Pick<Job, "name" | "updateProgress">,
  available: readonly MetadataProvider[] = providers,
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
    );
    for (const message of result.warnings) warnings.add(message);
    for (const row of result.data) {
      try {
        await ingest(
          p.id,
          p.version,
          row,
          result.fetchedAt,
          result.sourceUrl,
          warnings,
        );
      } catch (error) {
        if (!(error instanceof AmbiguousProductError)) throw error;
        warnings.add(error.message);
      }
      n++;
      if (n % 25 === 0) await job.updateProgress({ checked: n });
    }
    cursor = result.cursor;
  } while (cursor);
  return [n + " edition releases checked", ...warnings]
    .join(". ")
    .slice(0, 350);
}
