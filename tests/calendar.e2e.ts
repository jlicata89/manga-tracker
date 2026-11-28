import { test, expect, type APIResponse } from "@playwright/test";
const root = process.env.APP_URL || "http://localhost:3100";

type Restore = () => Promise<Pick<APIResponse, "ok" | "status">>;
async function restoreCatalogState(
  restoreOwnership: Restore,
  restoreFollow: Restore,
) {
  const results = await Promise.allSettled([
    restoreOwnership(),
    restoreFollow(),
  ]);
  const labels = ["Restore manual ownership", "Restore series follow"];
  return results.flatMap((result, index) => {
    if (result.status === "rejected")
      return [labels[index] + ": " + String(result.reason)];
    return result.value.ok()
      ? []
      : [labels[index] + ": HTTP " + result.value.status()];
  });
}

test("catalog cleanup reports failed restorations and attempts both requests", async () => {
  const errors = await restoreCatalogState(
    async () => ({ ok: () => false, status: () => 401 }),
    async () => ({ ok: () => false, status: () => 503 }),
  );
  expect(errors).toEqual([
    "Restore manual ownership: HTTP 401",
    "Restore series follow: HTTP 503",
  ]);

  let followed = false;
  const interrupted = await restoreCatalogState(
    async () => {
      throw Error("connection closed");
    },
    async () => {
      followed = true;
      return { ok: () => true, status: () => 200 };
    },
  );
  expect(followed).toBe(true);
  expect(interrupted).toEqual([
    "Restore manual ownership: Error: connection closed",
  ]);
});
test("browse a calendar edition, follow the series, and preserve manual ownership", async ({
  page,
  request,
}) => {
  await page.goto(root);
  await page.getByLabel("Admin password").fill(process.env.ADMIN_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Release calendar" }),
  ).toBeVisible();
  const books = await (
    await page.request.get(root + "/api/v1/releases?scope=calendar&limit=1")
  ).json();
  const book = books.items[0];
  expect(book?.release_date).toBeTruthy();
  const headers = { Origin: root };
  try {
    await page.getByLabel("Go to date").fill(book.release_date);
    await page.getByLabel("Search releases").fill(book.title);
    await page
      .getByRole("combobox", { name: "Publisher", exact: true })
      .selectOption(book.publisher);
    await page
      .getByRole("combobox", { name: "Format", exact: true })
      .selectOption(book.format);
    await expect(
      page.getByRole("link", { name: book.title, exact: true }).first(),
    ).toBeVisible();
    await page.getByRole("button", { name: "Month", exact: true }).click();
    await expect(page.locator(".day").first()).toBeVisible();
    await page.getByRole("button", { name: "Week", exact: true }).click();
    await expect(page.locator(".day")).toHaveCount(7);
    await page.getByRole("button", { name: "Agenda", exact: true }).click();
    await page
      .getByRole("link", { name: book.title, exact: true })
      .first()
      .click();
    await expect(
      page.getByRole("heading", { name: book.title, exact: true }),
    ).toBeVisible();
    if (!book.followed)
      await page
        .getByRole("button", { name: "Follow series", exact: true })
        .click();
    await expect(
      page.getByRole("button", { name: "Unfollow series" }),
    ).toBeVisible();
    await page.getByLabel("Manual ownership").selectOption("owned");
    await expect(page.getByLabel("Manual ownership")).toHaveValue("owned");
    await page.reload();
    await expect(page.getByLabel("Manual ownership")).toHaveValue("owned");
    await page.getByText(/^Metadata sources/).click();
    await expect(
      page
        .locator("dt")
        .filter({ hasText: /^date$/ })
        .first(),
    ).toBeVisible();
    await page.getByRole("link", { name: book.series, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: book.series, exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Series", exact: true }).click();
    await page.getByLabel("Search series").fill(book.series);
    await page.getByLabel("Followed series").check();
    await expect(
      page.getByRole("link", { name: book.series, exact: true }).first(),
    ).toBeVisible();
    const anon = await request.get(root + "/api/v1/dashboard");
    expect(anon.status()).toBe(401);
    const csrf = await page.request.put(
      root + "/api/v1/releases/" + book.id + "/tracking",
      {
        headers: { Origin: "https://example.invalid" },
        data: { status: "wanted" },
      },
    );
    expect(csrf.status()).toBe(403);
  } finally {
    const failures = await restoreCatalogState(
      () =>
        page.request.put(root + "/api/v1/releases/" + book.id + "/tracking", {
          headers,
          data: { status: book.tracking },
        }),
      () =>
        page.request.post(root + "/api/v1/series/follow", {
          headers,
          data: { seriesId: book.series_id, follow: book.followed },
        }),
    );
    expect
      .soft(failures, "Restore tracking after the calendar test")
      .toEqual([]);
  }
});
test("an owned edition excluded by publisher evidence stays inspectable until ownership is removed", async ({
  page,
}) => {
  const title = "Example series Art Book";
  const headers = { Origin: root };
  const ownedIds = async () =>
    (
      await (
        await page.request.get(
          root + "/api/v1/releases?scope=all&tracking=owned&limit=250",
        )
      ).json()
    ).items.map((b: { id: string }) => b.id);
  const calendarIds = async () =>
    (
      await (
        await page.request.get(
          root +
            "/api/v1/releases?scope=calendar&limit=250&query=" +
            encodeURIComponent(title),
        )
      ).json()
    ).items.map((b: { id: string }) => b.id);
  await page.goto(root);
  await page.getByLabel("Admin password").fill(process.env.ADMIN_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Release calendar" }),
  ).toBeVisible();
  let id: string | undefined;
  try {
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await page.getByRole("link", { name: "Owned editions" }).click();
    await expect(
      page.getByRole("heading", { name: "Owned editions" }),
    ).toBeVisible();
    await page.getByRole("link", { name: title, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible();
    id = location(page.url());
    expect(await calendarIds()).not.toContain(id);
    await expect(
      page.getByText(
        "Publisher classification excludes this edition from the calendar.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Publisher listing evidence" }),
    ).toBeVisible();
    const evidence = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Publisher listing evidence" }),
    });
    await evidence.getByText(/^Classification exclusion/).click();
    await expect(
      evidence.locator("dt").filter({ hasText: /^classification$/ }),
    ).toBeVisible();
    await expect(evidence.getByText("art book", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Manual ownership")).toHaveValue("owned");

    await page.getByLabel("Manual ownership").selectOption("");
    await expect(page.getByLabel("Manual ownership")).toHaveValue("");
    await expect.poll(ownedIds).not.toContain(id);
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await page.getByRole("link", { name: "Owned editions" }).click();
    await expect(
      page.getByRole("heading", { name: "Owned editions" }),
    ).toBeVisible();
    await expect(page.locator(".booklist, .empty").first()).toBeVisible();
    await expect(
      page.getByRole("link", { name: title, exact: true }),
    ).toHaveCount(0);

    expect(await calendarIds()).not.toContain(id);
    await page
      .getByRole("link", { name: "Release calendar", exact: true })
      .click();
    await page.getByLabel("Go to date").fill("2026-12-08");
    await page.getByLabel("Search releases").fill(title);
    await page.getByRole("button", { name: "Agenda", exact: true }).click();
    await expect(page.getByText(/^0 edition releases$/)).toBeVisible();
    await expect(
      page.getByRole("link", { name: title, exact: true }),
    ).toHaveCount(0);
  } finally {
    if (id) {
      const restored = await page.request.put(
        root + "/api/v1/releases/" + id + "/tracking",
        { headers, data: { status: "owned" } },
      );
      expect
        .soft(restored.ok(), "Restore ownership after the exclusion test")
        .toBe(true);
    }
  }
});

function location(url: string) {
  const id = new URL(url).hash.replace(/^#\/release\//, "");
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  return id;
}
