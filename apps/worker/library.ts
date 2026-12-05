import type { Job } from "bullmq";
import { listRoots } from "../../packages/library/roots.ts";
import {
  ScanInProgressError,
  ScanLeaseLostError,
  scanRoot,
  type ScanMode,
  type ScanResult,
} from "../../packages/library/scan.ts";

// Library scans run on their own queue, apart from publisher crawls (spec section 13), one at a time. A scan only
// reads files; results are kept in scan_jobs and library_files.

const MODES: readonly ScanMode[] = ["incremental", "full", "dry-run"];

export async function libraryProcessor(job: Job): Promise<ScanResult[]> {
  if (job.name === "scan") {
    const { rootId, mode = "incremental" } = job.data as {
      rootId?: unknown;
      mode?: unknown;
    };
    if (typeof rootId !== "string" || !MODES.includes(mode as ScanMode))
      throw new Error("Invalid library scan job");
    return [await scanRoot(rootId, { mode: mode as ScanMode })];
  }
  if (job.name === "scan-all") {
    const results: ScanResult[] = [];
    for (const root of await listRoots()) {
      if (!root.enabled) continue;
      try {
        results.push(await scanRoot(root.id));
      } catch (error) {
        // Another caller is scanning this root; the schedule tries again next time.
        if (
          !(error instanceof ScanInProgressError) &&
          !(error instanceof ScanLeaseLostError)
        )
          throw error;
      }
    }
    return results;
  }
  throw new Error("Unknown library job " + job.name);
}
