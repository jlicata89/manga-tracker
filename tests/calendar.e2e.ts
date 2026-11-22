import { test, expect } from "@playwright/test";
const root = process.env.APP_URL || "http://localhost:3100";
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
    await page.request.get(root + "/api/v1/releases?limit=1")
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
    await page.request.put(root + "/api/v1/releases/" + book.id + "/tracking", {
      headers,
      data: { status: book.tracking },
    });
    await page.request.post(root + "/api/v1/series/follow", {
      headers,
      data: { seriesId: book.series_id, follow: book.followed },
    });
  }
});
