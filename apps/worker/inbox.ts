import { watch } from "node:fs";
import { readlink, realpath } from "node:fs/promises";
import type { LibraryRoot } from "../../packages/library/roots.ts";
import type { ScanResult } from "../../packages/library/scan.ts";
import { fdPath, openRoot } from "../../packages/library/walk.ts";

type Root = Pick<LibraryRoot, "id" | "path" | "kind" | "enabled">;
const enabledInbox = (root: Root) => root.enabled && root.kind === "inbox";
const warn = (event: string) => console.error(JSON.stringify({ event }));

// Pass only the files seen by this particular completed scan to stabilization. A held scan
// can have zero missingHeld (too many skipped paths), but always reports a message.
export async function scanInboxes(
  roots: Root[],
  scan: (root: Root) => Promise<
    | (Pick<ScanResult, "status" | "message" | "scanId"> & {
        counters: { missingHeld: number };
      })
    | undefined
  >,
  observe: (rootId: string, scanId: string) => Promise<void>,
) {
  let failed = false;
  for (const root of roots.filter(enabledInbox)) {
    try {
      const result = await scan(root);
      if (result?.status === "failed") failed = true;
      if (
        result?.status === "completed" &&
        !result.message &&
        !result.counters.missingHeld
      )
        await observe(root.id, result.scanId);
    } catch {
      // Do not log raw filesystem errors or strand other inboxes behind an offline share.
      failed = true;
    }
  }
  if (failed) throw Error("Inbox reconciliation failed for one or more roots");
}

export async function reconcileInboxes(): Promise<void> {
  const { listRoots } = await import("../../packages/library/roots.ts");
  const { scanRoot, ScanInProgressError, ScanLeaseLostError } =
    await import("../../packages/library/scan.ts");
  const { observeInbox } = await import("../../packages/importer/service.ts");
  await scanInboxes(
    await listRoots(),
    async (root) => {
      try {
        return await scanRoot(root.id, {
          mode: "incremental",
          beforeWalk: async () => {
            if ((await realpath(root.path)) !== root.path)
              throw Error("Invalid inbox path");
          },
        });
      } catch (error) {
        // A concurrent scan owns this root. A later reconciliation will observe it.
        if (
          error instanceof ScanInProgressError ||
          error instanceof ScanLeaseLostError
        )
          return;
        throw error;
      }
    },
    observeInbox,
  );
}

// Subscribe to the verified directory itself, never to a path supplied by a notification.
// A shallow watch avoids recursively following links. Periodic scans include all descendants.
export async function watchInbox(path: string, notify: () => void) {
  if ((await realpath(path)) !== path) throw Error("Invalid inbox path");
  const root = await openRoot(path);
  try {
    const descriptor = fdPath(root.handle);
    if (root.real !== path || (await readlink(descriptor)) !== path)
      throw Error("Invalid inbox path");
    const watcher = watch(descriptor, { persistent: false }, notify);
    watcher.on("error", () => {
      watcher.close();
      warn("inbox_watch_failed");
    });
    return () => watcher.close();
  } finally {
    await root.handle.close();
  }
}

function periodic(task: () => Promise<void>, period: number, failure: string) {
  let active: Promise<void> | undefined;
  function tick() {
    if (active) return;
    active = task()
      .catch(() => warn(failure))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, period);
  tick();
  return {
    tick,
    close() {
      clearInterval(timer);
      return active;
    },
  };
}

export function startInboxMonitor({
  interval,
  roots,
  enqueue,
  recover,
  subscribe = watchInbox,
}: {
  interval?: string;
  roots: () => Promise<Root[]>;
  enqueue: () => Promise<void>;
  recover?: () => Promise<void>;
  subscribe?: typeof watchInbox;
}) {
  const every = Number(interval);
  if (
    interval &&
    (!Number.isSafeInteger(every) || every < 1000 || every > 2_147_483_647)
  )
    throw Error("Invalid IMPORT_INBOX_INTERVAL_MS");
  // Recovery is independent of discovery. A committed copy can still need its database
  // record repaired when the inbox has disappeared or automatic discovery is off.
  const recovery = recover && periodic(recover, 5000, "import_recovery_failed");
  let closing = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const stops: (() => void)[] = [];
  function notify() {
    if (closing || pending) return;
    pending = setTimeout(() => {
      pending = undefined;
      discovery?.tick();
    }, 1000);
  }
  const discovery = interval
    ? periodic(
        async () => {
          const current = (await roots()).filter(enabledInbox);
          // Re-arm watches on every pass to notice new roots, remounts and disabled inboxes.
          for (const stop of stops.splice(0)) stop();
          for (const root of current) {
            if (closing) return;
            try {
              stops.push(await subscribe(root.path, notify));
            } catch {
              // Watches are optional on NAS shares. Still perform the authoritative scan.
              warn("inbox_watch_unavailable");
            }
          }
          if (!closing && current.length) await enqueue();
        },
        every,
        "inbox_schedule_failed",
      )
    : undefined;
  return async () => {
    closing = true;
    clearTimeout(pending);
    await Promise.all([discovery?.close(), recovery?.close()]);
    for (const stop of stops.splice(0)) stop();
  };
}
