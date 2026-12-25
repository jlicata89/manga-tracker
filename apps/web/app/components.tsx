"use client";
import { useEffect, useState } from "react";
import { ComicVineLink } from "./comicvine";
import {
  api,
  get,
  dateLabel,
  day,
  type Book,
  type Detail,
  type Series,
  allPages,
} from "./client";
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  key: string,
) {
  const [result, set] = useState<{
    key: string;
    data: T | null;
    error: string;
  }>({ key: "", data: null, error: "" });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    load(signal).then(
      (data) => {
        if (!signal.aborted) set({ key, data, error: "" });
      },
      (e) => {
        if (!signal.aborted) set({ key, data: null, error: e.message });
      },
    );
    return () => controller.abort();
  }, [key]);
  return result.key === key ? result : { data: null, error: "" };
}
export function Wait({ error }: { error: string }) {
  return error ? <p role="alert">{error}</p> : <p role="status">Loading…</p>;
}
export function Follow({
  id,
  followed,
  refresh,
}: {
  id: string;
  followed: boolean;
  refresh: () => void;
}) {
  const [busy, set] = useState(false),
    [err, fail] = useState("");
  return (
    <>
      <button
        className="secondary"
        aria-pressed={followed}
        disabled={busy}
        onClick={async () => {
          set(true);
          fail("");
          try {
            await api("series/follow", "POST", {
              seriesId: id,
              follow: !followed,
            });
            refresh();
          } catch (e) {
            fail(String(e));
          } finally {
            set(false);
          }
        }}
      >
        {followed ? "Unfollow series" : "Follow series"}
      </button>
      {err && <span role="alert">{err}</span>}
    </>
  );
}
export function Ownership({
  book,
  refresh,
}: {
  book: Book;
  refresh: () => void;
}) {
  const [busy, set] = useState(false),
    [err, fail] = useState("");
  return (
    <label>
      Manual ownership
      <select
        value={book.tracking || ""}
        disabled={busy}
        onChange={async (e) => {
          set(true);
          fail("");
          try {
            await api("releases/" + book.id + "/tracking", "PUT", {
              status: e.target.value || null,
            });
            refresh();
          } catch (e) {
            fail(String(e));
          } finally {
            set(false);
          }
        }}
      >
        <option value="">Unmarked</option>
        {["owned", "wanted", "missing", "not-owned", "ignored"].map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
      {err && <span role="alert">{err}</span>}
    </label>
  );
}
function sourceCitation(url: string | null, label: string) {
  if (!url) return null;
  return url.startsWith("https://") ? (
    <a href={url} rel="noreferrer" target="_blank">
      {label} ↗
    </a>
  ) : (
    <span>{url}</span>
  );
}
function trackingLabel(book: Book, today: string) {
  if (book.tracking) return book.tracking;
  if (book.inferred_missing) return "Missing";
  if (
    book.is_publication &&
    book.precision === "day" &&
    book.release_date &&
    book.release_date >= today
  )
    return "Upcoming";
  return book.status;
}
export function Rows({ books }: { books: Book[] }) {
  if (!books.length)
    return <p className="empty">No releases match these filters.</p>;
  const today = day(new Date());
  return (
    <ul className="booklist">
      {books.map((b) => (
        <li key={b.id}>
          <div className="datecol">
            {dateLabel(b.release_date, b.precision)}
          </div>
          <div className="bookname">
            <a href={"#/release/" + b.id}>{b.title}</a>
            <small>
              {b.publisher} · {b.edition}
              {b.date_changed ? " · Date changed" : ""}
            </small>
          </div>
          <span className="format">{b.format}</span>
          <span className="mark">{trackingLabel(b, today)}</span>
          {b.source_url && (
            <a
              className="sourceLink"
              href={b.source_url}
              rel="noreferrer"
              target="_blank"
            >
              Source ↗
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}
export function ReleasePage({ id }: { id: string }) {
  const [rev, set] = useState(0);
  const { data: b, error } = useResource<Detail>(
    (signal) => get("releases/" + id, signal),
    id + "/" + rev,
  );
  if (!b) return <Wait error={error} />;
  const refresh = () => set((i) => i + 1);
  return (
    <>
      <a href="#/calendar">← Release calendar</a>
      <div className="detail">
        {b.cover_url && (
          <img
            className="cover"
            src={b.cover_url}
            alt={"Cover of " + b.title}
            referrerPolicy="no-referrer"
          />
        )}
        <div>
          <p>
            {b.publisher} · {b.format} · {b.edition}
          </p>
          <h1>{b.title}</h1>
          {b.excluded && (
            <p>
              Publisher classification excludes this edition from the calendar.
            </p>
          )}
          <a href={"#/series/" + b.series_id}>{b.series}</a>
          <p>
            {b.date_kind} · {dateLabel(b.release_date, b.precision)} ·{" "}
            {b.status}
          </p>
          <p>ISBN {b.isbn13 || "unavailable"}</p>
          {b.description && <p>{b.description}</p>}
          <div className="actions">
            <Follow id={b.series_id} followed={b.followed} refresh={refresh} />
            <Ownership book={b} refresh={refresh} />
          </div>
        </div>
      </div>
      {b.listing_issues.length > 0 && (
        <section>
          <h2>Publisher listing evidence</h2>
          {b.listing_issues.map((issue, i) => (
            <details key={i}>
              <summary>
                {issue.issue === "exclusion"
                  ? "Classification exclusion"
                  : "Contradictory listing"}{" "}
                · {new Date(issue.last_seen).toLocaleDateString()}
              </summary>
              <p>
                {sourceCitation(issue.source_url, "Source")} · Parser{" "}
                {issue.parser_version}
              </p>
              <p>
                First observed {new Date(issue.first_seen).toLocaleString()} ·
                Last observed {new Date(issue.last_seen).toLocaleString()}
              </p>
              <dl>
                {Object.entries(issue.observation).map(([field, value]) => (
                  <div key={field}>
                    <dt>{field}</dt>
                    <dd>{value === null ? "Unknown" : String(value)}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ))}
        </section>
      )}
      {b.conflicts?.length > 0 && (
        <section aria-labelledby="identity-conflicts">
          <h2 id="identity-conflicts">Identity conflicts</h2>
          <dl>
            {b.conflicts.map((conflict, i) => (
              <div key={i}>
                <dt>{conflict.field}</dt>
                <dd>Catalog value · {conflict.canonical_value}</dd>
                <dd>
                  Reported value · {conflict.observed_value} ·{" "}
                  {new Date(conflict.observed_at).toLocaleDateString()}{" "}
                  {sourceCitation(conflict.source_url, "Source")}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <section>
        <h2>Publication record</h2>
        <p>
          First seen {new Date(b.first_seen).toLocaleDateString()} · Last
          checked {new Date(b.last_seen).toLocaleString()}
        </p>
        {sourceCitation(
          b.source_url,
          b.source === "manual" ? "Reference" : "Publisher product page",
        )}
        {b.changes.map((c) => (
          <p key={c.observed_at}>
            {dateLabel(c.previous_date, c.previous_precision)} →{" "}
            {dateLabel(c.new_date, c.new_precision)} · observed{" "}
            {new Date(c.observed_at).toLocaleDateString()}
          </p>
        ))}
        <details>
          <summary>Metadata sources ({b.claims.length})</summary>
          <dl>
            {b.claims.map((c, i) => (
              <div key={i}>
                <dt>{c.field}</dt>
                <dd>
                  {String(c.value)} ·{" "}
                  {new Date(c.fetched_at).toLocaleDateString()}{" "}
                  {sourceCitation(c.source_url, "Source")}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      </section>
    </>
  );
}
function EditionPreference({
  series,
  books,
  refresh,
}: {
  series: Series;
  books: Book[];
  refresh: () => void;
}) {
  const [error, fail] = useState("");
  const [saving, setSaving] = useState(false);
  async function save(format: string | null, edition: string | null) {
    setSaving(true);
    fail("");
    try {
      await api("series/" + series.id + "/preferences", "PUT", {
        format,
        edition,
      });
      refresh();
    } catch (e) {
      setSaving(false);
      fail(String(e));
    }
  }
  return (
    <div className="filters">
      <label>
        Format for missing volumes
        <select
          disabled={saving}
          value={series.preferred_format || ""}
          onChange={(e) =>
            save(e.target.value || null, series.preferred_edition ?? null)
          }
        >
          <option value="">Any format</option>
          <option>print</option>
          <option>digital</option>
        </select>
      </label>
      <label>
        Edition for missing volumes
        <select
          disabled={saving}
          value={series.preferred_edition || ""}
          onChange={(e) =>
            save(series.preferred_format ?? null, e.target.value || null)
          }
        >
          <option value="">Any edition</option>
          {[...new Set(books.map((b) => b.edition))].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
export function SeriesPage({ id }: { id: string }) {
  const [rev, set] = useState(0);
  const { data, error } = useResource(
    (signal) =>
      Promise.all([
        get<Series>("series/" + id, signal),
        allPages<Book>("releases", new URLSearchParams({ series: id }), signal),
      ]),
    id + "/" + rev,
  );
  if (!data) return <Wait error={error} />;
  const [s, books] = data;
  return (
    <>
      <a href="#/series">← All series</a>
      <div className="heading">
        <div>
          <p>{s.publisher} · English publication</p>
          <h1>{s.title}</h1>
        </div>
        <Follow
          id={id}
          followed={s.followed}
          refresh={() => set((i) => i + 1)}
        />
      </div>
      <ComicVineLink seriesId={id} title={s.title} />
      {s.followed && (
        <EditionPreference
          series={s}
          books={books}
          refresh={() => set((i) => i + 1)}
        />
      )}
      {[...new Set(books.map((b) => b.format + " · " + b.edition))].map(
        (group) => (
          <section key={group}>
            <h2>{group}</h2>
            <Rows
              books={books.filter(
                (b) => b.format + " · " + b.edition === group,
              )}
            />
          </section>
        ),
      )}
    </>
  );
}
export function SeriesIndex() {
  const [q, set] = useState(""),
    [only, follow] = useState(false),
    [cursor, move] = useState(0);
  const { data, error } = useResource(
    (signal) =>
      get<{ items: Series[]; nextCursor: number | null }>(
        "series?" +
          new URLSearchParams({
            query: q,
            followed: String(only),
            cursor: String(cursor),
            limit: "50",
          }),
        signal,
      ),
    JSON.stringify([q, only, cursor]),
  );
  return (
    <>
      <h1>Series</h1>
      <div className="filters">
        <label>
          Search series
          <input
            value={q}
            onChange={(e) => {
              set(e.target.value);
              move(0);
            }}
            placeholder="Series title"
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={only}
            onChange={(e) => {
              follow(e.target.checked);
              move(0);
            }}
          />
          Followed series
        </label>
      </div>
      {data ? (
        <>
          <ul className="serieslist">
            {data.items.map((s) => (
              <li key={s.id}>
                <a href={"#/series/" + s.id}>{s.title}</a>
                <small>
                  {s.publisher} · {s.volumes} edition releases
                  {s.followed ? " · Following" : ""}
                </small>
              </li>
            ))}
          </ul>
          {!data.items.length && <p>No matching series.</p>}
          <div className="actions">
            {cursor > 0 && (
              <button onClick={() => move(cursor - 50)}>Previous</button>
            )}
            {data.nextCursor !== null && (
              <button onClick={() => move(data.nextCursor!)}>Next</button>
            )}
          </div>
        </>
      ) : (
        <Wait error={error} />
      )}
    </>
  );
}
