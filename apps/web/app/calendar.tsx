"use client";
import { useState } from "react";
import { api, allPages, day, offset, type Book } from "./client";
import { Rows, useResource, Wait } from "./components";
export default function Calendar() {
  const [date, choose] = useState(() => day(new Date())),
    [view, show] = useState("Agenda"),
    [activity, activityFilter] = useState(""),
    [publisher, publish] = useState(""),
    [q, search] = useState(""),
    [format, chooseFormat] = useState(""),
    [only, follow] = useState(false),
    [tracking, track] = useState(""),
    [dayFocus, focus] = useState("");
  const d = new Date(date + "T12:00:00"),
    week = view === "Week";
  const start = week
      ? offset(d, -d.getDay())
      : new Date(d.getFullYear(), d.getMonth(), 1),
    end = week
      ? offset(start, 6)
      : new Date(d.getFullYear(), d.getMonth() + 1, 0);
  const first = day(start),
    last = day(end);
  const query = new URLSearchParams({
    scope: "calendar",
    from: first,
    to: last,
    publisher,
    query: q,
    followed: String(only),
  });
  if (activity) query.set("activity", activity);
  if (format) query.set("format", format);
  if (tracking) query.set("tracking", tracking);
  const { data, error } = useResource(
    () => allPages<Book>("releases", query),
    query.toString(),
  );
  const publishers = useResource(
    () => api<{ items: string[] }>("publishers"),
    "publishers",
  );
  const changeDate = (value: string) => {
    if (value) {
      choose(value);
      focus("");
    }
  };
  const nav = (n: number) =>
    changeDate(
      day(
        week
          ? offset(d, 7 * n)
          : new Date(d.getFullYear(), d.getMonth() + n, 1),
      ),
    );
  const count = week ? 7 : Math.ceil((start.getDay() + end.getDate()) / 7) * 7;
  const gridStart = week ? start : offset(start, -start.getDay());
  const dated =
    data?.filter((book) => book.release_date && book.precision === "day") ?? [];
  const tentative =
    data?.filter((book) => !book.release_date || book.precision !== "day") ??
    [];
  return (
    <>
      <div className="heading">
        <h1>Release calendar</h1>
        <a className="button" href="#/manual">
          Add release
        </a>
      </div>
      <div className="filters">
        <label>
          Search releases
          <input
            value={q}
            onChange={(e) => search(e.target.value)}
            placeholder="Series or volume title"
          />
        </label>
        <label>
          Publisher
          <select value={publisher} onChange={(e) => publish(e.target.value)}>
            <option value="">All publishers</option>
            {publishers.data?.items.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Format
          <select value={format} onChange={(e) => chooseFormat(e.target.value)}>
            <option value="">All formats</option>
            <option>print</option>
            <option>digital</option>
            <option>unknown</option>
          </select>
        </label>
        <label>
          Tracking
          <select value={tracking} onChange={(e) => track(e.target.value)}>
            <option value="">All releases</option>
            {["owned", "wanted", "missing", "not-owned", "ignored"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Catalog updates
          <select
            value={activity}
            onChange={(e) => activityFilter(e.target.value)}
          >
            <option value="">All updates</option>
            <option value="new">First seen this week</option>
            <option value="changed">Release date changed</option>
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={only}
            onChange={(e) => follow(e.target.checked)}
          />
          Followed series
        </label>
      </div>
      <div className="toolbar">
        <div>
          <button
            className="secondary"
            onClick={() => nav(-1)}
            aria-label="Previous period"
          >
            ‹
          </button>{" "}
          <strong>
            {d.toLocaleDateString("en-US", { month: "long", year: "numeric" })}
          </strong>{" "}
          <button
            className="secondary"
            onClick={() => nav(1)}
            aria-label="Next period"
          >
            ›
          </button>
        </div>
        <label className="picker">
          Go to date
          <input
            type="date"
            value={date}
            onChange={(e) => changeDate(e.target.value)}
          />
        </label>
        <div className="switch">
          {["Agenda", "Month", "Week"].map((v) => (
            <button
              key={v}
              aria-pressed={v === view}
              onClick={() => {
                show(v);
                focus("");
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      {data ? (
        <>
          {view === "Agenda" ? (
            <>
              <p>{data.length} edition releases</p>
              {(dated.length > 0 || tentative.length === 0) && (
                <Rows books={dated} />
              )}
            </>
          ) : (
            <>
              <div className="gridwrap">
                <div className="calgrid">
                  {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(
                    (x) => (
                      <b key={x}>{x}</b>
                    ),
                  )}
                  {Array.from({ length: count }, (_, i) => {
                    const cell = offset(gridStart, i),
                      key = day(cell),
                      inRange = key >= first && key <= last,
                      books = dated.filter((b) => b.release_date === key);
                    return (
                      <div
                        className={"day " + (!inRange ? "muted" : "")}
                        key={key}
                      >
                        <span>{cell.getDate()}</span>
                        {books.slice(0, week ? 6 : 2).map((b) => (
                          <a key={b.id} href={"#/release/" + b.id}>
                            {b.title} · {b.format}
                          </a>
                        ))}
                        {books.length > (week ? 6 : 2) && (
                          <button
                            className="textbutton"
                            onClick={() => focus(key)}
                          >
                            All {books.length} releases
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
              {dayFocus && (
                <>
                  <h2>{dayFocus}</h2>
                  <Rows
                    books={dated.filter((b) => b.release_date === dayFocus)}
                  />
                </>
              )}
            </>
          )}
          {tentative.length > 0 && (
            <section aria-labelledby="tentative-dates">
              <h2 id="tentative-dates">Date to be confirmed</h2>
              <Rows books={tentative} />
            </section>
          )}
        </>
      ) : (
        <Wait error={error} />
      )}
    </>
  );
}
