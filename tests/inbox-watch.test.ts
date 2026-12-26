import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import {
  scanInboxes,
  startInboxMonitor,
  watchInbox,
} from "../apps/worker/inbox.ts";

const inbox = {
  id: "one",
  path: "/inbox",
  kind: "inbox",
  enabled: true,
} as const;
const library = { ...inbox, id: "library", kind: "library" } as const;
const disabled = { ...inbox, id: "off", enabled: false };

test("only a completed, unheld inbox scan advances stability, even when an earlier root failed", async () => {
  const seen: string[] = [];
  const roots = [
    "failed",
    "offline",
    "leased",
    "overflow",
    "held",
    "broken",
    "ok",
  ];
  const visited: string[] = [];
  await assert.rejects(
    scanInboxes(
      [disabled, library, ...roots.map((id) => ({ ...inbox, id }))],
      async ({ id }) => {
        visited.push(id);
        if (id === "leased") return;
        if (id === "broken") throw Error("private path");
        return {
          scanId: id + "-scan",
          status:
            id === "offline"
              ? "root-unavailable"
              : id === "failed"
                ? "failed"
                : "completed",
          message: id === "overflow" ? "skipped paths" : undefined,
          counters: { missingHeld: id === "held" ? 1 : 0 },
        };
      },
      async (id, scanId) => {
        seen.push(id, scanId);
      },
    ),
    { message: "Inbox reconciliation failed for one or more roots" },
  );
  assert.deepEqual(visited, roots);
  assert.deepEqual(seen, ["ok", "ok-scan"]);
});

test("notification bursts coalesce, periodic scans cover lost events and disabled roots lose their watches", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let active = true,
    queued = 0,
    closed = 0;
  const callbacks: (() => void)[] = [];
  const stop = startInboxMonitor({
    interval: "10000",
    roots: async () => [library, { ...inbox, enabled: active }, disabled],
    async subscribe(path, hint) {
      assert.equal(path, inbox.path);
      callbacks.push(hint);
      return () => {
        closed++;
      };
    },
    async enqueue() {
      queued++;
    },
  });
  t.after(stop);
  await flush();
  assert.equal(queued, 1);
  assert.equal(callbacks.length, 1);
  for (let i = 0; i < 100; i++) callbacks[0]();
  t.mock.timers.tick(999);
  await flush();
  assert.equal(queued, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(queued, 2);
  assert.equal(closed, 1);
  t.mock.timers.tick(9000);
  await flush();
  assert.equal(queued, 3);
  active = false;
  t.mock.timers.tick(10000);
  await flush();
  assert.equal(queued, 3);
  assert.equal(closed, 3);
  await stop();
  callbacks[0]();
  t.mock.timers.tick(20000);
  await flush();
  assert.equal(queued, 3);
  assert.equal(callbacks.length, 3);
});

test("watch failure still enqueues reconciliation and shutdown waits for a slow queue", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const errors = t.mock.method(console, "error", () => {});
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let queued = 0;
  const stop = startInboxMonitor({
    interval: "1000",
    roots: async () => [inbox],
    async subscribe() {
      throw Error("private path");
    },
    async enqueue() {
      queued++;
      await slow;
    },
  });
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(queued, 1);
  assert.deepEqual(errors.mock.calls[0].arguments, [
    JSON.stringify({ event: "inbox_watch_unavailable" }),
  ]);
  let done = false;
  const shutdown = stop().then(() => {
    done = true;
  });
  await flush();
  assert.equal(done, false);
  release();
  await shutdown;
  assert.equal(done, true);
});

test("discovery is opt-in, recovery starts independently and does not overlap", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let scans = 0,
    runs = 0;
  const options = {
    async roots() {
      scans++;
      return [inbox];
    },
    async enqueue() {
      scans++;
    },
    async recover() {
      runs++;
      await flush();
    },
  };
  for (const interval of ["0", "abc", "1.5", "999", "2147483648"]) {
    assert.throws(
      () => startInboxMonitor({ ...options, interval }),
      /IMPORT_INBOX_INTERVAL_MS/,
    );
  }
  assert.equal(runs, 0);
  const stop = startInboxMonitor(options);
  assert.equal(runs, 1);
  t.mock.timers.tick(10000);
  assert.equal(runs, 1);
  await flush();
  t.mock.timers.tick(5000);
  assert.equal(runs, 2);
  await stop();
  t.mock.timers.tick(10000);
  assert.equal(runs, 2);
  assert.equal(scans, 0);
});

test(
  "a real directory watch reports new files and rejects a linked inbox",
  {
    skip:
      process.platform !== "linux" && "verified watch handles require Linux",
    timeout: 15_000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mt-inbox-watch-"));
    const path = join(dir, "inbox");
    const alias = join(dir, "alias");
    try {
      await mkdir(path);
      await symlink(path, alias, "dir");
      await assert.rejects(
        watchInbox(alias, () => {}),
        /Invalid inbox path/,
      );
      let notify!: () => void;
      const event = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const stop = await watchInbox(path, notify);
      try {
        await writeFile(join(path, "example.cbz"), "synthetic");
        await Promise.race([
          event,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(Error("missing inbox notification")),
              5000,
            );
            t.after(() => clearTimeout(timer));
          }),
        ]);
      } finally {
        stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
