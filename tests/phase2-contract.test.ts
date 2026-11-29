import assert from "node:assert/strict";
import { test } from "node:test";
import { dateLabel } from "../apps/web/app/client";

test("publication date labels retain the precision of the publisher claim", () => {
  assert.equal(dateLabel("2026-11-01", "month"), "November 2026");
  assert.equal(dateLabel("2026-01-01", "year"), "2026");
  assert.equal(dateLabel("2028-02-29", "day"), "Feb 29, 2028");
  assert.equal(dateLabel(null, null), "Date pending");
});
