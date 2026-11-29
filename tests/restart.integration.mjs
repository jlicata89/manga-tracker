import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
const root = process.env.APP_URL || "http://localhost:3100",
  file = ".local/restart-check.json";
const login = await fetch(root + "/api/v1/login", {
  method: "POST",
  headers: { origin: root, "Content-Type": "application/json" },
  body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
});
assert.equal(login.status, 200);
const cookie = login.headers.get("set-cookie").split(";")[0];
async function request(path, method = "GET", body) {
  const r = await fetch(root + "/api/v1/" + path, {
    method,
    headers: {
      cookie,
      origin: root,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.ok(r.ok, path + " returned " + r.status);
  return r.json();
}
const mode = process.argv[2];
if (mode === "mark") {
  const { items } = await request("releases?limit=100");
  const book = items.find((b) => !b.followed && !b.tracking);
  assert.ok(book, "Verification needs an untracked development edition");
  await mkdir(".local", { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ id: book.id, series: book.series_id, root }),
    { flag: "wx" },
  );
  await request("series/follow", "POST", {
    seriesId: book.series_id,
    follow: true,
  });
  await request("releases/" + book.id + "/tracking", "PUT", {
    status: "owned",
  });
  console.log("Development tracking set for restart check");
} else if (mode === "verify") {
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.root, root);
  try {
    const book = await request("releases/" + saved.id);
    assert.equal(book.tracking, "owned");
    assert.equal(book.followed, true);
    console.log("Owned and followed survived service restart");
  } finally {
    await request("releases/" + saved.id + "/tracking", "PUT", {
      status: null,
    });
    await request("series/follow", "POST", {
      seriesId: saved.series,
      follow: false,
    });
    await unlink(file);
  }
} else throw Error("Use mark before restarting services, then verify");
