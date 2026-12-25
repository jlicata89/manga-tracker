import type { Job } from "bullmq";
import { reconcileInboxes } from "./inbox.ts";
import { listRoots } from "../../packages/library/roots.ts";
import {
  ScanInProgressError,
  ScanLeaseLostError,
  scanRoot,
  type ScanMode,
  type ScanResult,
} from "../../packages/library/scan.ts";

// Library scans run on their own queue, apart from publisher crawls (spec section 13), one at a time. A scan only
// reads files; results are kept in scan_jobs and library_files. A scan that ends "failed" fails its job, so BullMQ and
// the worker's failure handler see it. "root-unavailable" (an offline share) is an expected outcome and does not.

const MODES: readonly ScanMode[] = ["incremental", "full", "dry-run"];

function failIfAnyFailed(results: ScanResult[]) {
  const failed = results.filter((r) => r.status === "failed");
  if (failed.length > 0)
    throw new Error(
      failed
        .map((r) => `Library scan ${r.scanId} failed: ${r.message}`)
        .join("; "),
    );
  return results;
}

export async function libraryProcessor(job: Job): Promise<ScanResult[]> {
  if (job.name === "inbox-reconcile") {
    await reconcileInboxes();
    return [];
  }
  if (job.name === "scan") {
    const { rootId, mode = "incremental" } = job.data as {
      rootId?: unknown;
      mode?: unknown;
    };
    if (typeof rootId !== "string" || !MODES.includes(mode as ScanMode))
      throw new Error("Invalid library scan job");
    return failIfAnyFailed([
      await scanRoot(rootId, { mode: mode as ScanMode }),
    ]);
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
    // Only now, so one root's failing share does not keep the others from being scanned.
    return failIfAnyFailed(results);
  }
  throw new Error("Unknown library job " + job.name);
}
