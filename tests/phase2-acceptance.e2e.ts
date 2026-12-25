import { expect, test } from "@playwright/test";
import type { Detail, Source } from "../apps/web/app/client";
import type { ReleaseCandidate } from "../packages/providers";

const root = process.env.APP_URL || "http://localhost:3100";
const observationTime = "2028-02-01T12:00:00Z";
const manualBook: Detail = {
  id: "018fffff-0000-4000-a000-000000000001",
  series_id: "018fffff-0000-4000-a000-000000000002",
  series: "A Winter Shelf",
  title: "A Winter Shelf, Vol. 1.5",
  publisher: "Fixture Press",
  edition: "Deluxe",
  format: "digital",
  number_label: "1.5",
  release_date: null,
  precision: null,
  date_kind: "publication",
  status: "announced",
  source: "manual",
  source_url: null,
  first_seen: observationTime,
  last_seen: observationTime,
  cover_url: null,
  isbn13: null,
  description: null,
  followed: false,
  tracking: null,
  inferred_missing: false,
  is_publication: true,
  conflicts: [],
  excluded: false,
  listing_issues: [],
  date_changed: false,
  claims: [],
  changes: [],
};

// Serve the actual web app. Catch every API request so no test can write into
// the operator's catalog or enqueue a provider job.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "GET") {
      if (path === "/api/v1/dashboard")
        return route.fulfill({
          json: { series: 0, releases: 0, followed: 0, owned: 0, upcoming: 0 },
        });
      if (path === "/api/v1/publishers")
        return route.fulfill({ json: { items: [] } });
      if (path === "/api/v1/releases")
        return route.fulfill({ json: { items: [], nextCursor: null } });
    }
    return route.fulfill({
      status: 404,
      json: { error: "unhandled_test_request" },
    });
  });
});

test("series preferences save both values from the refreshed series and recover after a failed save", async ({
  page,
}) => {
  const seriesPath = "/api/v1/series/" + manualBook.series_id;
  type Preferences = { format: string | null; edition: string | null };
  const requests: Preferences[] = [];
  let saved: Preferences = { format: null, edition: null };
  let finishSave!: () => void, finishRefresh!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  const pendingRefresh = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  await page.route("**" + seriesPath + "/preferences", async (route) => {
    const values: Preferences = route.request().postDataJSON();
    requests.push(values);
    if (requests.length === 1)
      return route.fulfill({
        status: 503,
        json: { error: "service_unavailable" },
      });
    if (requests.length === 2) await pendingSave;
    saved = values;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**" + seriesPath, async (route) => {
    if (requests.length === 2) await pendingRefresh;
    return route.fulfill({
      json: {
        id: manualBook.series_id,
        title: manualBook.series,
        publisher: manualBook.publisher,
        followed: true,
        preferred_format: saved.format,
        preferred_edition: saved.edition,
      },
    });
  });
  await page.route("**" + seriesPath + "/comicvine", (route) =>
    route.fulfill({ json: { configured: false, link: null } }),
  );
  await page.route("**/api/v1/releases?**", (route) =>
    route.fulfill({ json: { items: [manualBook], nextCursor: null } }),
  );
  await page.goto(root + "/#/series/" + manualBook.series_id);
  const format = page.getByLabel("Format for missing volumes");
  const edition = page.getByLabel("Edition for missing volumes");
  await format.selectOption("digital");
  await expect(
    page.getByRole("alert").filter({ hasText: "service_unavailable" }),
  ).toBeVisible();
  await expect(edition).toBeEnabled();
  await format.selectOption("digital");
  await expect(format).toBeDisabled();
  await expect(edition).toBeDisabled();
  const refreshing = page.waitForRequest(
    (req) => new URL(req.url()).pathname === seriesPath,
  );
  finishSave();
  await refreshing;
  await expect(format.and(page.locator(":enabled"))).toHaveCount(0);
  await expect(edition.and(page.locator(":enabled"))).toHaveCount(0);
  finishRefresh();
  await expect(format).toHaveValue("digital");
  await edition.selectOption("Deluxe");
  await expect(edition).toHaveValue("Deluxe");
  await expect(format).toHaveValue("digital");
  expect(requests).toEqual([
    { format: "digital", edition: null },
    { format: "digital", edition: null },
    { format: "digital", edition: "Deluxe" },
  ]);
});

test("sign-out after session expiry opens the login form in the current tab", async ({
  page,
}) => {
  await page.route("**/api/v1/logout", (route) =>
    route.fulfill({ status: 401, json: { error: "sign_in_required" } }),
  );
  await page.route(
    "**/api/v1/logout",
    (route) =>
      route.fulfill({ status: 503, json: { error: "service_unavailable" } }),
    { times: 1 },
  );
  await page.goto(root);
  const signOut = page.getByRole("button", { name: "Sign out" });
  await signOut.click();
  const error = page
    .getByRole("alert")
    .filter({ hasText: "Could not sign out. Try again." });
  await expect(error).toBeVisible();
  await signOut.click();
  await expect(
    page.getByRole("heading", { name: "Admin sign in" }),
  ).toBeVisible();
  await expect(signOut).toHaveCount(0);
  await expect(error).toHaveCount(0);
});

test("the dashboard includes the last page of followed releases in the selected window", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date(2028, 1, 1, 12));
  const books = Array.from({ length: 251 }, (_, index) => ({
    ...manualBook,
    id: "018fffff-0000-4000-a000-" + String(index + 1).padStart(12, "0"),
    title: "Spring edition " + (index + 1),
    release_date: "2028-04-30",
    precision: "day",
    followed: true,
  }));
  await page.route("**/api/v1/releases?**", (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (
      q.get("scope") !== "upcoming" ||
      q.get("followed") !== "true" ||
      q.get("from") !== "2028-02-01" ||
      q.get("to") !== "2028-05-01"
    )
      return route.fulfill({ json: { items: [], nextCursor: null } });
    const start = Number(q.get("cursor"));
    const end = start + Number(q.get("limit"));
    return route.fulfill({
      json: {
        items: books.slice(start, end),
        nextCursor: end < books.length ? end : null,
      },
    });
  });
  await page.goto(root + "/#/dashboard");
  await page.getByLabel("Window").selectOption("90");
  await page.getByLabel("Followed only").check();
  const last = books[250];
  await expect(
    page.getByRole("link", { name: last.title, exact: true }),
  ).toHaveAttribute("href", "#/release/" + last.id);
  await page.getByLabel("Window").selectOption("7");
  await expect(
    page.getByText("No releases match these filters."),
  ).toBeVisible();
});

test("a month-only release is visible without assigning it a day in the calendar", async ({
  page,
}) => {
  const partial = {
    ...manualBook,
    title: "The November Edition",
    precision: "month",
    release_date: "2026-11-01",
  };
  const dated = {
    ...manualBook,
    id: manualBook.series_id,
    title: "The Dated Edition",
    precision: "day",
    release_date: "2026-11-02",
  };
  await page.route("**/api/v1/releases?**", (route) => {
    const q = new URL(route.request().url()).searchParams;
    const matches =
      q.get("scope") === "calendar" &&
      q.get("from") === "2026-11-01" &&
      q.get("to") === "2026-11-30";
    return route.fulfill({
      json: { items: matches ? [partial, dated] : [], nextCursor: null },
    });
  });
  await page.goto(root);
  await page.getByLabel("Go to date").fill("2026-11-02");
  for (const view of ["Agenda", "Month"]) {
    await page.getByRole("button", { name: view, exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Date to be confirmed" }),
    ).toBeVisible();
    const pending = page.getByRole("listitem").filter({
      has: page.getByRole("link", { name: partial.title, exact: true }),
    });
    await expect(pending).toContainText("November 2026");
    await expect(pending).not.toContainText("Nov 1, 2026");
  }
  await expect(
    page.locator(".day").getByRole("link", { name: new RegExp(partial.title) }),
  ).toHaveCount(0);
  await expect(
    page.locator(".day").getByRole("link", { name: new RegExp(dated.title) }),
  ).toBeVisible();
});

test("returning from a release restores calendar controls and fetches fresh results", async ({
  page,
}) => {
  const book = {
    ...manualBook,
    release_date: "2028-02-29",
    precision: "day",
    tracking: "owned",
    followed: true,
    date_changed: true,
  };
  let detailRead = false;
  await page.route("**/api/v1/publishers", (route) =>
    route.fulfill({ json: { items: [book.publisher] } }),
  );
  await page.route("**/api/v1/releases/" + book.id, (route) => {
    detailRead = true;
    return route.fulfill({ json: book });
  });
  await page.route("**/api/v1/releases?**", (route) => {
    const q = new URL(route.request().url()).searchParams;
    const matches =
      q.get("from") === "2028-02-27" &&
      q.get("to") === "2028-03-04" &&
      q.get("publisher") === book.publisher &&
      q.get("query") === "Winter" &&
      q.get("format") === "digital" &&
      q.get("tracking") === "owned" &&
      q.get("activity") === "changed" &&
      q.get("followed") === "true";
    const title = detailRead ? "Winter, revised title" : book.title;
    return route.fulfill({
      json: { items: matches ? [{ ...book, title }] : [], nextCursor: null },
    });
  });
  await page.goto(root);
  await page.getByLabel("Go to date").fill(book.release_date);
  const week = page.getByRole("button", { name: "Week", exact: true });
  await week.click();
  const publisher = page.getByRole("combobox", {
    name: "Publisher",
    exact: true,
  });
  await publisher.selectOption(book.publisher);
  await page.getByLabel("Search releases").fill("Winter");
  await page
    .getByRole("combobox", { name: "Format", exact: true })
    .selectOption("digital");
  await page.getByLabel("Tracking").selectOption("owned");
  await page.getByLabel("Catalog updates").selectOption("changed");
  await page.getByLabel("Followed series").check();
  await page.getByRole("link", { name: book.title + " · digital" }).click();
  await expect(page.getByRole("heading", { name: book.title })).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole("link", { name: "Winter, revised title · digital" }),
  ).toBeVisible();
  await expect(week).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Go to date")).toHaveValue(book.release_date);
  await expect(page.getByLabel("Search releases")).toHaveValue("Winter");
  await expect(publisher).toHaveValue(book.publisher);
  await expect(page.getByLabel("Followed series")).toBeChecked();
});

test("long publisher names and titles fit the agenda on phones and tablets", async ({
  page,
}) => {
  const title = "Winter".repeat(30);
  const publisher = "House".repeat(29);
  await page.route("**/api/v1/publishers", (route) =>
    route.fulfill({ json: { items: [publisher] } }),
  );
  await page.route("**/api/v1/releases?**", (route) => {
    const date = new URL(route.request().url()).searchParams.get("from");
    return route.fulfill({
      json: {
        items: [
          {
            ...manualBook,
            title,
            publisher,
            release_date: date,
            precision: "day",
          },
        ],
        nextCursor: null,
      },
    });
  });
  await page.goto(root);
  for (const width of [390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await page
      .getByRole("combobox", { name: "Publisher", exact: true })
      .selectOption(publisher);
    const book = page.getByRole("link", { name: title });
    await expect(book).toBeVisible();
    expect(
      await book.evaluate((el) => el.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(width);
    expect(
      await page.locator("html").evaluate((el) => el.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
});

test("changing a search or leaving the calendar aborts its pending page", async ({
  page,
}) => {
  // Stop on the second page until the browser signals cancellation. No
  // network timing or Playwright routing behavior determines the outcome.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && input.startsWith("/api/v1/releases?")) {
        const params = new URL(input, location.href).searchParams;
        const query = params.get("query");
        if (query === "obsolete" || query === "leaving") {
          if (params.get("cursor") === "0")
            return Promise.resolve(Response.json({ items: [], nextCursor: 1 }));
          const state = document.documentElement.dataset;
          state.pending = query;
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                state.cancelled = query;
                reject(init.signal?.reason);
              },
              { once: true },
            );
          });
        }
      }
      return fetch(input, init);
    };
  });
  await page.goto(root);
  const search = page.getByLabel("Search releases");
  const html = page.locator("html");
  await search.fill("obsolete");
  await expect(html).toHaveAttribute("data-pending", "obsolete");
  await search.fill("current");
  await expect(html).toHaveAttribute("data-cancelled", "obsolete");
  await expect(
    page.getByText("No releases match these filters."),
  ).toBeVisible();
  await search.fill("leaving");
  await expect(html).toHaveAttribute("data-pending", "leaving");
  await page.getByRole("link", { name: "Dashboard" }).click();
  await expect(html).toHaveAttribute("data-cancelled", "leaving");
});

test("manual drafts can retry without randomUUID and use a compact ISBN for both identifiers", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
  });
  const drafts: ReleaseCandidate[] = [];
  await page.route("**/api/v1/releases/manual", (route) => {
    drafts.push(route.request().postDataJSON());
    return route.fulfill({
      status: 503,
      json: { error: "retry " + drafts.length },
    });
  });
  await page.goto(root + "/#/manual");
  await page.getByLabel("Series title").fill(manualBook.series);
  await page
    .getByLabel("Publisher", { exact: true })
    .fill(manualBook.publisher);
  await page.getByLabel("Volume title").fill(manualBook.title);
  const save = page.getByRole("button", { name: "Save release" });
  const error = page.locator("form").getByRole("alert");
  await save.click();
  await expect(error).toContainText("retry 1");
  await save.click();
  await expect(error).toContainText("retry 2");
  expect(drafts[0].productId).toBeTruthy();
  expect(drafts[1].productId).toBe(drafts[0].productId);
  await page.getByLabel("ISBN-13").fill("978-0 306-40615-7");
  await save.click();
  await expect(error).toContainText("retry 3");
  expect(drafts[2]).toMatchObject({
    productId: "9780306406157",
    isbn: "9780306406157",
  });
});

test("a publisher denial leaves manual catalog entry available and a retry keeps the draft identity", async ({
  page,
}) => {
  const sources: Source[] = [
    {
      id: "kodansha",
      name: "Kodansha",
      enabled: true,
      url: "https://kodansha.us/calendar/",
      note: "English volumes",
      lastSuccess: null,
      run: { state: "failed", detail: "Publisher HTTP 403" },
    },
    {
      id: "viz",
      name: "VIZ",
      enabled: false,
      url: "https://www.viz.com/calendar",
      note: "Automated access requires consent.",
      lastSuccess: null,
      run: null,
    },
  ];
  await page.route("**/api/v1/providers/status", (route) =>
    route.fulfill({ json: { items: sources } }),
  );
  const drafts: ReleaseCandidate[] = [];
  await page.route("**/api/v1/releases/manual", async (route) => {
    expect(route.request().method()).toBe("POST");
    drafts.push(route.request().postDataJSON());
    return drafts.length === 1
      ? route.fulfill({ status: 503, json: { error: "service_unavailable" } })
      : route.fulfill({ status: 201, json: { id: manualBook.id } });
  });
  await page.route("**/api/v1/releases/" + manualBook.id, (route) =>
    route.fulfill({ json: manualBook }),
  );
  await page.goto(root + "/#/sources");
  const denied = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "Kodansha" }) });
  await expect(denied.getByText("Publisher HTTP 403")).toBeVisible();
  const unavailable = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "VIZ" }) });
  await expect(
    unavailable.getByText("Unavailable", { exact: true }),
  ).toBeVisible();
  await expect(
    unavailable.getByRole("button", { name: "Sync now" }),
  ).toHaveCount(0);
  await page
    .getByRole("link", { name: "Release calendar", exact: true })
    .click();
  await expect(
    page.getByText("No releases match these filters."),
  ).toBeVisible();
  await page.getByRole("link", { name: "Add release" }).click();
  await page.getByLabel("Series title").fill(manualBook.series);
  await page
    .getByLabel("Publisher", { exact: true })
    .fill(manualBook.publisher);
  await page.getByLabel("Volume title").fill(manualBook.title);
  await page.getByLabel("Volume number").fill("1.5");
  await page.getByLabel("Edition label").fill(manualBook.edition);
  await page
    .getByRole("combobox", { name: "Format", exact: true })
    .selectOption("digital");
  await page
    .getByRole("combobox", { name: "Publication status" })
    .selectOption("announced");
  await page.getByRole("button", { name: "Save release" }).click();
  await expect(page.locator("form").getByRole("alert")).toContainText(
    "service_unavailable",
  );
  await expect(page.getByLabel("Volume title")).toHaveValue(manualBook.title);
  await page.getByRole("button", { name: "Save release" }).click();
  await expect(
    page.getByRole("heading", { name: manualBook.title }),
  ).toBeVisible();
  await expect(page.getByText(/Date pending/)).toBeVisible();
  expect(drafts).toHaveLength(2);
  expect(drafts[1]).toEqual(drafts[0]);
  expect(drafts[0]).toMatchObject({
    series: manualBook.series,
    title: manualBook.title,
    publisher: manualBook.publisher,
    edition: "Deluxe",
    language: "en",
    market: "US",
    number: "1.5",
    format: "digital",
    status: "announced",
    date: null,
    precision: null,
    isbn: null,
    sourceUrl: null,
  });
  expect(drafts[0].productId.length).toBeGreaterThan(0);
});

test("leap-day releases on a second results page are accessible from a busy month cell and its cross-month week", async ({
  page,
}) => {
  const date = "2028-02-29";
  const books = [1, 2, 3].map((n) => ({
    ...manualBook,
    id: manualBook.id.slice(0, -1) + n,
    title: "Leap Day Book " + n,
    release_date: date,
    precision: "day",
    status: "scheduled",
  }));
  const ranges: string[] = [];
  await page.route("**/api/v1/releases?**", async (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = q.get("from")!,
      to = q.get("to")!;
    ranges.push(from + "/" + to);
    if (date < from || date > to)
      return route.fulfill({ json: { items: [], nextCursor: null } });
    return q.get("cursor") === "0"
      ? route.fulfill({ json: { items: books.slice(0, 2), nextCursor: 2 } })
      : route.fulfill({ json: { items: books.slice(2), nextCursor: null } });
  });
  await page.goto(root);
  await page.getByLabel("Go to date").fill(date);
  await expect(
    page.getByRole("link", { name: books[2].title, exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Month", exact: true }).click();
  await page.getByRole("button", { name: "All 3 releases" }).click();
  await expect(page.getByRole("heading", { name: date })).toBeVisible();
  await expect(
    page.getByRole("link", { name: books[2].title, exact: true }),
  ).toHaveAttribute("href", "#/release/" + books[2].id);
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(
    page.getByRole("link", { name: books[2].title + " · digital" }),
  ).toBeVisible();
  expect(ranges).toContain("2028-02-01/2028-02-29");
  expect(ranges).toContain("2028-02-27/2028-03-04");
  await page.getByRole("button", { name: "Next period" }).click();
  await expect(
    page.getByRole("link", { name: books[2].title + " · digital" }),
  ).toHaveCount(0);
  await expect.poll(() => ranges.at(-1)).toBe("2028-03-05/2028-03-11");
});
