"use client";
import { useEffect, useState } from "react";
import Calendar, { useCalendar } from "./calendar";
import { Jobs, Manual, Sources } from "./admin";
import {
  Rows,
  ReleasePage,
  SeriesIndex,
  SeriesPage,
  Wait,
  useResource,
} from "./components";
import { allPages, get, day, offset, type Book } from "./client";
function Dashboard() {
  const [windowDays, span] = useState("30"),
    [only, follow] = useState(false);
  const { data, error } = useResource(
    (signal) =>
      Promise.all([
        get<Record<string, number>>("dashboard", signal),
        allPages<Book>(
          "releases",
          new URLSearchParams({
            scope: "upcoming",
            from: day(new Date()),
            to: day(offset(new Date(), Number(windowDays))),
            followed: String(only),
          }),
          signal,
        ),
      ]),
    windowDays + only,
  );
  return (
    <>
      <h1>Dashboard</h1>
      {data ? (
        <>
          <div className="stats">
            {Object.entries(data[0]).map(([key, val]) => (
              <article key={key}>
                <span>
                  {key === "owned" ? (
                    <a href="#/owned">Owned editions</a>
                  ) : key === "upcoming" ? (
                    "Next 30 days"
                  ) : (
                    key
                  )}
                </span>
                <strong>{val}</strong>
              </article>
            ))}
          </div>
          <div className="toolbar">
            <h2>Upcoming releases</h2>
            <label>
              Window
              <select value={windowDays} onChange={(e) => span(e.target.value)}>
                {[7, 30, 90].map((n) => (
                  <option key={n} value={n}>
                    {n} days
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={only}
                onChange={(e) => follow(e.target.checked)}
              />
              Followed only
            </label>
          </div>
          <Rows books={data[1]} />
          <a href="#/calendar">Open release calendar →</a>
        </>
      ) : (
        <Wait error={error} />
      )}
    </>
  );
}
function OwnedEditions() {
  const { data, error } = useResource(
    (signal) =>
      allPages<Book>(
        "releases",
        new URLSearchParams({ scope: "all", tracking: "owned" }),
        signal,
      ),
    "owned",
  );
  return (
    <>
      <a href="#/dashboard">← Dashboard</a>
      <h1>Owned editions</h1>
      {data ? <Rows books={data} /> : <Wait error={error} />}
    </>
  );
}
const links = [
  ["calendar", "Release calendar"],
  ["dashboard", "Dashboard"],
  ["series", "Series"],
  ["sources", "Sources"],
  ["jobs", "Jobs"],
];
export function Workspace({ logout }: { logout: () => void }) {
  const [path, set] = useState("calendar");
  const calendar = useCalendar();
  useEffect(() => {
    const change = () => set(location.hash.replace(/^#\/?/, "") || "calendar");
    change();
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const [route, id] = path.split("/");
  return (
    <>
      <nav aria-label="Catalog navigation">
        {links.map(([slug, title]) => (
          <a
            key={slug}
            aria-current={route === slug ? "page" : undefined}
            href={"#/" + slug}
          >
            {title}
          </a>
        ))}
        <button className="textbutton" onClick={logout}>
          Sign out
        </button>
      </nav>
      {route === "calendar" ? (
        <Calendar {...calendar} />
      ) : route === "dashboard" ? (
        <Dashboard />
      ) : route === "owned" ? (
        <OwnedEditions />
      ) : route === "series" ? (
        id ? (
          <SeriesPage id={id} />
        ) : (
          <SeriesIndex />
        )
      ) : route === "release" && id ? (
        <ReleasePage id={id} />
      ) : route === "sources" ? (
        <Sources />
      ) : route === "jobs" ? (
        <Jobs />
      ) : route === "manual" ? (
        <Manual />
      ) : (
        <p>
          Page unavailable. <a href="#/calendar">Open calendar</a>
        </p>
      )}
    </>
  );
}
