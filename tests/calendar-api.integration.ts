import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { execFileSync } from "node:child_process";
test("authenticated catalog API preserves manual editions and filters confirmed missing volumes", async (t) => {
  const url = new URL(process.env.DATABASE_URL!);
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const schema = "verify_" + randomUUID().replaceAll("-", "");
  await db.query("CREATE SCHEMA " + schema);
  url.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = url.href;
  const origin = process.env.APP_URL!;
  process.env.COMICVINE_API_KEY = "synthetic-local-link-test";
  try {
    execFileSync(process.execPath, [
      "--import",
      "tsx",
      "packages/db/migrate.ts",
    ]);
    const { buildApp } = await import("../apps/api/app");
    process.env.APP_URL = "file:///invalid-origin";
    try {
      await assert.rejects(buildApp(), /HTTP or HTTPS origin/);
    } finally {
      process.env.APP_URL = origin;
    }
    const logs: string[] = [];
    const app = await buildApp({ write: (line) => logs.push(line) });
    try {
      const anon = await app.inject("/api/v1/series");
      assert.equal(anon.statusCode, 401);
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/login",
        headers: { origin },
        payload: { password: process.env.ADMIN_PASSWORD },
      });
      assert.equal(login.statusCode, 200);
      const headers = {
        cookie: String(login.headers["set-cookie"]).split(";")[0],
        origin,
      };
      await t.test(
        "sessions are valid only under the issuing password and logout revokes them",
        async () => {
          const { authorized, createSession } =
            await import("../apps/api/auth");
          const admin = process.env.ADMIN_PASSWORD!;
          const rotated = randomUUID();
          assert.equal(await authorized(headers.cookie, admin), true);
          assert.equal(await authorized(headers.cookie, rotated), false);
          const other = "mt_session=" + (await createSession(rotated));
          assert.equal(await authorized(other, rotated), true);
          assert.equal(
            (
              await app.inject({
                url: "/api/v1/dashboard",
                headers: { cookie: other },
              })
            ).statusCode,
            401,
          );
          const cookie = "mt_session=" + (await createSession(admin));
          const logout = await app.inject({
            method: "POST",
            url: "/api/v1/logout",
            headers: { cookie, origin },
          });
          assert.equal(logout.statusCode, 200);
          assert.equal(await authorized(cookie, admin), false);
          assert.equal(await authorized(headers.cookie, admin), true);
        },
      );
      await t.test(
        "logs keep route context without search terms or unmatched identifiers",
        async () => {
          const known = await app.inject({
            url: "/api/v1/series?query=private-search-value",
            headers,
          });
          assert.equal(known.statusCode, 200);
          const unknown = await app.inject({
            url: "/api/v1/series/private-id/extra?query=private-search-value",
            headers,
          });
          assert.equal(unknown.statusCode, 404);
          const logged = logs.join("");
          assert.ok(logged.includes("/api/v1/series/[unmatched]"));
          assert.ok(!logged.includes("private-search-value"));
          assert.ok(!logged.includes("private-id"));
          assert.ok(!logged.includes(headers.cookie));
        },
      );
      const req = async (
        path: string,
        method: "POST" | "PUT" | "GET" = "GET",
        payload?: Record<string, unknown>,
      ) => {
        const res = await app.inject({
          url: "/api/v1/" + path,
          method,
          headers,
          payload,
        });
        assert.ok(res.statusCode < 300, path + " " + res.payload);
        return res.json();
      };
      await t.test(
        "publisher jobs retain older reconciliation warnings behind newer heartbeats",
        async () => {
          await db.query(`INSERT INTO ${schema}.job_runs(id,source,state,started_at,detail) VALUES
          ('warning','seven-seas','completed',now()-interval '2 hours','Reconcile product Y'),
          ('clean','seven-seas','completed',now(),'No warnings')`);
          await db.query(`INSERT INTO ${schema}.job_runs(id,source,state,started_at)
          SELECT 'health-' || n,'catalog-health','completed',now()-n*interval '1 minute'
          FROM generate_series(1,51) n`);
          const recent = await req("jobs");
          assert.equal(recent.items.length, 50);
          assert.equal(recent.items[0].id, "clean");
          assert.ok(
            recent.items.every((run: { id: string }) => run.id !== "warning"),
          );
          const publisher = await req("jobs?scope=publisher");
          assert.deepEqual(
            publisher.items.map((run: { id: string; detail: string }) => [
              run.id,
              run.detail,
            ]),
            [
              ["clean", "No warnings"],
              ["warning", "Reconcile product Y"],
            ],
          );
        },
      );
      await t.test(
        "serves request and response contracts for catalog and Comic Vine clients",
        async () => {
          const { paths } = await req("openapi.json");
          const manual = paths["/api/v1/releases/manual"].post;
          assert.equal(manual.requestBody?.required, true);
          const candidate =
            manual.requestBody.content["application/json"].schema;
          for (const key of [
            "seriesId",
            "productId",
            "format",
            "edition",
            "date",
            "precision",
          ]) {
            assert.ok(candidate.required.includes(key), key);
          }
          assert.equal(candidate.properties.date.nullable, true);
          assert.ok(candidate.properties.precision.enum.includes(null));
          assert.equal(candidate.properties.date.format, "date");
          assert.ok(candidate.properties.format.enum.includes("digital"));
          assert.equal(
            manual.responses["201"].content["application/json"].schema
              .properties.id.format,
            "uuid",
          );

          const releases = paths["/api/v1/releases"].get;
          const limit = releases.parameters.find(
            (p: { name: string }) => p.name === "limit",
          );
          assert.equal(limit.in, "query");
          assert.equal(limit.schema.type, "integer");
          const page =
            releases.responses["200"].content["application/json"].schema
              .properties;
          assert.equal(page.nextCursor.nullable, true);
          assert.equal(page.items.items.properties.release_date.nullable, true);
          const detail = paths["/api/v1/releases/{id}"].get;
          const id = detail.parameters.find(
            (p: { name: string }) => p.name === "id",
          );
          assert.equal(id.in, "path");
          assert.equal(id.required, true);
          assert.equal(id.schema.format, "uuid");
          assert.ok(
            detail.responses["200"].content["application/json"].schema
              .properties.claims.items.properties.field,
          );
          const changeFields =
            detail.responses["200"].content["application/json"].schema
              .properties.changes.items.properties;
          for (const field of ["previous_date", "new_date"]) {
            assert.equal(changeFields[field].format, "date");
            assert.equal(changeFields[field].nullable, true);
          }
          assert.equal(
            detail.responses["404"].content["application/json"].schema
              .properties.error.type,
            "string",
          );

          const search = paths["/api/v1/comicvine/search"].get;
          const query = search.parameters.find(
            (p: { name: string }) => p.name === "query",
          );
          assert.equal(query.in, "query");
          assert.equal(query.required, true);
          assert.equal(query.schema.type, "string");
          assert.ok(
            search.responses["200"].content["application/json"].schema
              .properties.data.items.properties.sourceUrl,
          );
          assert.equal(
            search.responses["503"].content["application/json"].schema
              .properties.error.type,
            "string",
          );
          const links = paths["/api/v1/series/{id}/comicvine"];
          const selection =
            links.put.requestBody.content["application/json"].schema;
          const alternatives = selection.oneOf ?? selection.anyOf;
          assert.ok(
            alternatives.some((s: { required: string[] }) =>
              s.required.includes("externalId"),
            ),
          );
          assert.ok(
            alternatives.some((s: { required: string[] }) =>
              s.required.includes("link"),
            ),
          );
          assert.equal(
            links.get.responses["200"].content["application/json"].schema
              .properties.link.nullable,
            true,
          );
        },
      );
      const base = {
        seriesId: "s",
        productId: "p",
        series: "Synthetic Manga",
        publisher: "Test House",
        title: "Synthetic Manga Vol. 1",
        language: "en",
        market: "US",
        edition: "single",
        format: "print",
        number: "1",
        isbn: null,
        date: "2001-05-02",
        precision: "day",
        dateKind: "publication",
        status: "released",
        sourceUrl: null,
        coverUrl: null,
        description: null,
      };
      const invalidIsbn = await app.inject({
        method: "POST",
        url: "/api/v1/releases/manual",
        headers,
        payload: { ...base, isbn: "4006381333931" },
      });
      assert.equal(invalidIsbn.statusCode, 400);
      const a = await req("releases/manual", "POST", base),
        b = await req("releases/manual", "POST", {
          ...base,
          format: "digital",
        });
      assert.notEqual(a.id, b.id);
      const s = (await req("series?query=synthetic")).items[0];
      await req("series/follow", "POST", { seriesId: s.id, follow: true });
      await req("series/" + s.id + "/preferences", "PUT", {
        format: "print",
        edition: "single",
      });
      const missing = await req("releases?tracking=missing");
      assert.deepEqual(
        missing.items.map((r: { id: string }) => r.id),
        [a.id],
      );
      await req("releases/" + a.id + "/tracking", "PUT", { status: "owned" });
      await t.test(
        "invalid dates, blank numbers and publisher collisions leave tracked identity intact",
        async () => {
          const submit = (changes: Record<string, unknown>) =>
            app.inject({
              method: "POST",
              url: "/api/v1/releases/manual",
              headers,
              payload: { ...base, ...changes },
            });
          for (const key of ["from", "to"]) {
            const response = await app.inject({
              url: "/api/v1/releases?" + key + "=0000-01-01",
              headers,
            });
            assert.equal(response.statusCode, 400);
          }
          assert.equal((await submit({ date: "0000-01-01" })).statusCode, 400);
          for (const number of ["", "   "]) {
            assert.equal((await submit({ number })).statusCode, 400);
          }
          const conflict = await submit({ number: "2" });
          assert.equal(conflict.statusCode, 409);
          assert.equal(conflict.json().existingReleaseId, a.id);
          const collision = await submit({
            publisher: "Different House",
            productId: "new-product",
          });
          assert.equal(collision.statusCode, 409);
          assert.match(collision.json().error, /different publisher/);
          assert.equal(collision.json().existingReleaseId, undefined);
          assert.ok(
            !(await req("publishers")).items.includes("Different House"),
          );
          assert.partialDeepStrictEqual(await req("releases/" + a.id), {
            number_label: "1",
            tracking: "owned",
            followed: true,
            publisher: base.publisher,
          });
        },
      );
      await req("releases/manual", "POST", { ...base, date: "2001-08-01" });
      const detail = await req("releases/" + a.id);
      assert.equal(detail.tracking, "owned");
      assert.equal(detail.changes.length, 1);
      assert.equal(
        (
          await req(
            "releases?activity=changed&publisher=Test%20House&format=print",
          )
        ).items.length,
        1,
      );
      assert.equal((await req("releases?from=2002-01-01")).items.length, 0);
      const initial = await req("releases/manual", "POST", {
        ...base,
        productId: "stable",
        sourceUrl: "https://example.org/calendar",
        isbn: "9780306406157",
      });
      await req("releases/" + initial.id + "/tracking", "PUT", {
        status: "owned",
      });
      const conflictingUpdate = await app.inject({
        method: "POST",
        url: "/api/v1/releases/manual",
        headers,
        payload: {
          ...base,
          productId: "stable",
          sourceUrl: "https://example.org/calendar",
          title: "Other identity",
          isbn: "9783161484100",
          number: "2",
          date: "2029-07-02",
        },
      });
      assert.equal(conflictingUpdate.statusCode, 409);
      assert.equal(conflictingUpdate.json().existingReleaseId, initial.id);
      const kept = await req("releases/" + initial.id);
      assert.equal(kept.title, base.title);
      assert.equal(kept.isbn13, "9780306406157");
      assert.equal(kept.release_date, base.date);
      assert.equal(kept.tracking, "owned");
      assert.equal(kept.conflicts.length, 2);
      // Earlier versions accepted checksum-valid retail barcodes as ISBNs.
      const legacy = await req("releases/manual", "POST", {
        ...base,
        productId: "legacy-barcode",
      });
      await db.query(`UPDATE ${schema}.releases SET isbn13=$1 WHERE id=$2`, [
        "4006381333931",
        legacy.id,
      ]);
      await req("releases/manual", "POST", {
        ...base,
        productId: "legacy-barcode",
        isbn: "9780306406157",
      });
      const corrected = await req("releases/" + legacy.id);
      assert.equal(corrected.isbn13, "9780306406157");
      assert.deepEqual(corrected.conflicts, []);
      await req("releases/manual", "POST", {
        ...base,
        productId: "legacy-barcode",
      });
      assert.equal(
        (await req("releases/" + legacy.id)).isbn13,
        corrected.isbn13,
      );
      const sibling = await req("releases/manual", "POST", {
        ...base,
        productId: "other-draft",
        sourceUrl: "https://example.org/calendar",
        number: "2",
      });
      assert.notEqual(sibling.id, initial.id);
      const change = await req("releases/manual", "POST", {
        ...base,
        productId: "promoted",
        dateKind: "preorder",
        date: "2031-05-01",
        status: "announced",
      });
      await req("releases/manual", "POST", {
        ...base,
        productId: "promoted",
        dateKind: "publication",
        date: "2031-09-01",
        precision: "month",
        status: "scheduled",
      });
      await req("releases/manual", "POST", {
        ...base,
        productId: "promoted",
        dateKind: "preorder",
        date: "2031-06-20",
        status: "announced",
      });
      const promoted = await req("releases/" + change.id);
      assert.equal(promoted.date_kind, "publication");
      assert.equal(promoted.precision, "month");
      assert.equal(promoted.status, "scheduled");
      for (const [productId, kind, state] of [
        ["store", "preorder", "scheduled"],
        ["void", "publication", "cancelled"],
        ["news", "announcement", "announced"],
      ])
        await req("releases/manual", "POST", {
          ...base,
          productId,
          dateKind: kind,
          status: state,
          date: "2031-09-19",
        });
      const week = "from=2031-09-14&to=2031-09-20";
      assert.deepEqual(
        (await req("releases?scope=calendar&" + week)).items.map(
          (r: { id: string }) => r.id,
        ),
        [change.id],
      );
      assert.equal(
        (await req("releases?scope=upcoming&" + week)).items.length,
        0,
      );
      const searchable = await req("releases/manual", "POST", {
        ...base,
        productId: "accent",
        seriesId: "accent",
        title: "Café: South Gate",
        series: "Café: South Gate",
      });
      assert.equal(
        (await req("releases?query=gate%20cafe")).items[0].id,
        searchable.id,
      );
      const linkPath = "series/" + s.id + "/comicvine";
      const cvLink = {
        externalId: "4050-99",
        sourceUrl: "https://comicvine.gamespot.com/example/4050-99/",
        title: "Example catalog record",
      };
      await req(linkPath, "PUT", cvLink);
      assert.deepEqual((await req(linkPath)).link, cvLink);
      assert.equal((await req("releases/" + a.id)).tracking, "owned");
      const wrongUrl = await app.inject({
        url: "/api/v1/" + linkPath,
        method: "PUT",
        headers,
        payload: { ...cvLink, sourceUrl: "https://example.org/4050-99/" },
      });
      assert.equal(wrongUrl.statusCode, 400);
      await req(linkPath, "PUT", { link: null });
      assert.equal((await req(linkPath)).link, null);
      const invalid = await app.inject({
        url: "/api/v1/releases?from=bad",
        headers,
      });
      assert.equal(invalid.statusCode, 400);
      const blocked = await app.inject({
        method: "POST",
        url: "/api/v1/providers/viz/sync",
        headers,
      });
      assert.equal(blocked.statusCode, 409);
      await t.test(
        "manual ISBN identity conflicts return the tracked release and preserve both submissions",
        async () => {
          const isbn = "9780306406157";
          const payload = { ...base, productId: isbn, isbn };
          const { id } = await req("releases/manual", "POST", payload);
          await req("releases/" + id + "/tracking", "PUT", { status: "owned" });
          const res = await app.inject({
            method: "POST",
            url: "/api/v1/releases/manual",
            headers,
            payload: {
              ...payload,
              seriesId: "other-series",
              series: "Other series",
              number: "3",
              title: "Other volume",
            },
          });
          assert.equal(res.statusCode, 409);
          assert.equal(res.json().existingReleaseId, id);
          assert.match(res.json().error, /conflict/i);
          const release = await req("releases/" + id);
          assert.equal(release.tracking, "owned");
          assert.equal(release.title, payload.title);
          assert.equal(release.number_label, "1");
          assert.deepEqual(
            release.conflicts.map((c: { field: string }) => c.field).sort(),
            ["number", "seriesId"],
          );
          assert.ok(
            release.claims.some(
              (c: { field: string; value: unknown }) =>
                c.field === "title" && c.value === "Other volume",
            ),
          );
        },
      );
      await t.test(
        "a release exposes pre-discovery listing evidence and remains manageable after exclusion",
        async () => {
          const { candidate } = await import("../packages/providers");
          const { ingest } = await import("../packages/db/catalog");
          const { recordListingIssue } =
            await import("../packages/db/snapshot");
          const source = "seven-seas",
            version = "4";
          const row = candidate.parse({
            ...base,
            seriesId: "retained",
            productId: "/books/retained/",
            title: "Retained edition",
            date: "2030-01-03",
          });
          const earlier = ["2030-01-01", "2030-01-02"].map((date) => ({
            ...row,
            date,
          }));
          const t1 = "2029-01-01T00:00:00.000Z",
            t2 = "2029-01-02T00:00:00.000Z",
            t3 = "2029-01-03T00:00:00.000Z";
          const archive = "https://example.org/archive",
            current = "https://example.org/current";
          await recordListingIssue(
            source,
            version,
            earlier,
            t1,
            archive,
            "contradiction",
          );
          const id = await ingest(source, version, row, t2, current);
          const path = "releases/" + id;
          const before = await req(path);
          assert.equal(before.excluded, false);
          assert.deepEqual(before.changes, []);
          assert.deepEqual(
            before.listing_issues
              .map((i: { observation: { date: string } }) => i.observation.date)
              .sort(),
            earlier.map((r) => r.date),
          );
          for (const i of before.listing_issues) {
            assert.equal(i.issue, "contradiction");
            assert.equal(i.source_url, archive);
            assert.equal(i.first_seen, t1);
            assert.equal(i.last_seen, t1);
            assert.equal(i.parser_version, version);
          }
          assert.ok(
            before.claims.some(
              (c: { value: string; source_url: string }) =>
                c.value === row.date && c.source_url === current,
            ),
          );
          await recordListingIssue(
            source,
            version,
            earlier,
            t1,
            archive,
            "contradiction",
          );
          await ingest(source, version, row, t2, current);
          const replayed = await req(path);
          assert.deepEqual(replayed.listing_issues, before.listing_issues);
          assert.deepEqual(replayed.changes, []);
          await req(path + "/tracking", "PUT", { status: "owned" });
          const excluded = {
            format: row.format,
            productId: row.productId,
            title: row.title,
            classification: "Light Novel",
          };
          await recordListingIssue(
            source,
            version,
            [excluded],
            t3,
            current,
            "exclusion",
          );
          const query = "&query=Retained%20edition";
          assert.deepEqual(
            (await req("releases?scope=calendar&tracking=owned" + query)).items,
            [],
          );
          assert.deepEqual((await req("releases?scope=all" + query)).items, []);
          const owned = "releases?scope=all&tracking=owned" + query;
          assert.equal((await req(owned)).items[0].id, id);
          const retained = await req(path);
          assert.equal(retained.excluded, true);
          assert.equal(retained.tracking, "owned");
          assert.equal(retained.classification_seen, undefined);
          assert.partialDeepStrictEqual(retained.listing_issues[0], {
            issue: "exclusion",
            source_url: current,
            observation: excluded,
          });
          await req(path + "/tracking", "PUT", { status: null });
          assert.deepEqual((await req(owned)).items, []);
          assert.equal((await req(path)).tracking, null);
        },
      );
      await t.test(
        "a corrected source series title and its prior alias find the original follow",
        async () => {
          const { candidate } = await import("../packages/providers");
          const { ingest } = await import("../packages/db/catalog");
          const old = candidate.parse({
            ...base,
            seriesId: "publisher-series",
            productId: "onix-record-1",
            series: "Original Label",
            title: "First Light",
          });
          const corrected = { ...old, series: "Revised Label" };
          const t1 = "2026-02-01T00:00:00Z",
            t2 = "2026-02-02T00:00:00Z",
            t3 = "2026-02-03T00:00:00Z";
          await ingest("viz-onix", "1", old, t1);
          const id = (await req("series?query=Original%20Label")).items[0].id;
          await req("series/follow", "POST", { seriesId: id, follow: true });
          await ingest("viz-onix", "1", corrected, t3);
          await ingest("viz-onix", "1", old, t1);
          await ingest(
            "viz-onix",
            "1",
            { ...old, productId: "onix-record-2", number: "2" },
            t2,
          );
          await ingest(
            "viz-onix",
            "1",
            { ...corrected, productId: "onix-record-3", number: "3" },
            "2026-02-04T00:00:00Z",
          );
          for (const q of ["Original%20Label", "Revised%20Label"]) {
            const result = await req("series?followed=true&query=" + q);
            assert.equal(result.items.length, 1);
            assert.partialDeepStrictEqual(result.items[0], {
              id,
              title: corrected.series,
              followed: true,
              volumes: 3,
            });
            const calendar = await req("releases?scope=calendar&query=" + q);
            assert.equal(calendar.items.length, 3);
            assert.ok(
              calendar.items.every(
                (r: { title: string; series_id: string }) =>
                  r.title === "First Light" && r.series_id === id,
              ),
            );
          }
          const rows = await req("releases?query=Revised%20Label");
          assert.equal(rows.items.length, 3);
        },
      );
      await t.test(
        "date history and changed activity include both ends of an undated publication period",
        async () => {
          const preorder = {
            ...base,
            productId: "pending-date",
            title: "Pending date example",
            dateKind: "preorder",
            status: "announced",
          };
          const undated = {
            ...preorder,
            dateKind: "publication",
            status: "scheduled",
            date: null,
            precision: null,
          };
          const dated = { ...undated, date: "2032-02-01", precision: "month" };
          const { id } = await req("releases/manual", "POST", preorder);
          const detailPath = "releases/" + id;
          const activityPath =
            "releases?activity=changed&query=Pending%20date%20example";
          assert.deepEqual((await req(detailPath)).changes, []);
          assert.deepEqual((await req(activityPath)).items, []);

          await req("releases/manual", "POST", undated);
          await req("releases/manual", "POST", undated);
          const cleared = await req(detailPath);
          assert.equal(cleared.changes.length, 1);
          assert.partialDeepStrictEqual(cleared.changes[0], {
            previous_date: preorder.date,
            previous_precision: "day",
            new_date: null,
            new_precision: null,
          });
          const changed = await req(activityPath);
          assert.equal(changed.items.length, 1);
          assert.partialDeepStrictEqual(changed.items[0], {
            id,
            date_changed: true,
            release_date: null,
          });

          await req("releases/manual", "POST", dated);
          await req("releases/manual", "POST", dated);
          const assigned = await req(detailPath);
          assert.equal(assigned.changes.length, 2);
          assert.partialDeepStrictEqual(assigned.changes[0], {
            previous_date: null,
            previous_precision: null,
            new_date: dated.date,
            new_precision: dated.precision,
          });
          assert.deepEqual(assigned.changes[1], cleared.changes[0]);
        },
      );
    } finally {
      await app.close();
    }
  } finally {
    await db.query("DROP SCHEMA " + schema + " CASCADE");
    await db.end();
  }
});
