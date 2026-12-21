"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api, get, type Source } from "./client";
import { Wait, useResource } from "./components";
export function Sources() {
  const [rev, set] = useState(0),
    [msg, report] = useState("");
  useEffect(() => {
    const t = setInterval(() => set((i) => i + 1), 15000);
    return () => clearInterval(t);
  }, []);
  const { data, error } = useResource(
    (signal) => get<{ items: Source[] }>("providers/status", signal),
    String(rev),
  );
  return (
    <>
      <h1>Publisher sources</h1>
      {msg && <p role="status">{msg}</p>}
      {data ? (
        <div className="sources">
          {data.items.map((s) => (
            <article key={s.id}>
              <h2>{s.name}</h2>
              <strong>
                {s.enabled
                  ? (s.run?.state ?? "Awaiting first sync")
                  : "Unavailable"}
              </strong>
              <p>{s.note}</p>
              <small>
                Last successful sync ·{" "}
                {s.lastSuccess
                  ? new Date(s.lastSuccess).toLocaleString()
                  : "None yet"}
              </small>
              {s.run?.detail && <p>{s.run.detail}</p>}
              <div className="actions">
                <a href={s.url} target="_blank" rel="noreferrer">
                  Publisher ↗
                </a>
                {s.enabled && (
                  <button
                    className="secondary"
                    onClick={async () => {
                      try {
                        await api("providers/" + s.id + "/sync", "POST");
                        report(s.name + " sync queued.");
                        set((i) => i + 1);
                      } catch (e) {
                        report(String(e));
                      }
                    }}
                  >
                    Sync now
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <Wait error={error} />
      )}
    </>
  );
}
function manualDraftId() {
  // randomUUID is secure-context only, but getRandomValues also works on a LAN.
  return (
    crypto.randomUUID?.() ??
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("")
  );
}
export function Manual() {
  const [draftId] = useState(manualDraftId);
  const [err, fail] = useState(""),
    [busy, set] = useState(false);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget),
      v = (k: string) => String(f.get(k) || "").trim();
    const entered = v("isbn");
    const isbn = entered ? entered.replace(/[-\s]/g, "") : null;
    set(true);
    fail("");
    try {
      const b = await api<{ id: string }>("releases/manual", "POST", {
        seriesId: JSON.stringify([v("publisher"), v("series")]),
        productId: isbn ?? draftId,
        series: v("series"),
        publisher: v("publisher"),
        title: v("title"),
        language: "en",
        market: "US",
        format: v("format"),
        edition: v("edition"),
        number: v("number") || null,
        isbn,
        date: v("date") || null,
        precision: v("date") ? "day" : null,
        dateKind: "publication",
        status: v("status"),
        sourceUrl: v("url") || null,
        coverUrl: null,
        description: v("description") || null,
      });
      window.location.hash = "/release/" + b.id;
    } catch (e) {
      fail(String(e));
    } finally {
      set(false);
    }
  }
  return (
    <>
      <h1>Add an English release</h1>
      <form className="manual" onSubmit={save}>
        {[
          ["series", "Series title"],
          ["publisher", "Publisher"],
          ["title", "Volume title"],
          ["number", "Volume number"],
          ["edition", "Edition label"],
          ["isbn", "ISBN-13"],
        ].map(([name, label]) => (
          <label key={name}>
            {label}
            <input
              name={name}
              required={["series", "publisher", "title", "edition"].includes(
                name,
              )}
              defaultValue={name === "edition" ? "Publisher edition" : ""}
              maxLength={name === "number" ? 80 : 150}
            />
          </label>
        ))}
        <label>
          Format
          <select name="format">
            <option>print</option>
            <option>digital</option>
            <option>unknown</option>
          </select>
        </label>
        <label>
          Publication date
          <input type="date" name="date" />
        </label>
        <label>
          Publication status
          <select name="status">
            {[
              "scheduled",
              "released",
              "announced",
              "delayed",
              "cancelled",
              "unknown",
            ].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Source URL
          <input type="url" name="url" pattern="https://.*" />
        </label>
        <label>
          Description
          <textarea name="description" />
        </label>
        <button disabled={busy}>Save release</button>
        {err && <p role="alert">{err}</p>}
      </form>
    </>
  );
}
export function Jobs() {
  const [rev, set] = useState(0);
  const [scope, setScope] = useState("all");
  const { data, error } = useResource(
    (signal) =>
      get<{
        items: {
          id: string;
          source: string;
          state: string;
          attempts: number;
          detail: string;
          started_at: string;
        }[];
      }>("jobs?scope=" + scope, signal),
    scope + rev,
  );
  return (
    <>
      <div className="heading">
        <h1>Background jobs</h1>
        <label>
          Job type
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="all">All jobs</option>
            <option value="publisher">Publisher syncs</option>
          </select>
        </label>
        <button className="secondary" onClick={() => set((i) => i + 1)}>
          Refresh
        </button>
      </div>
      {data ? (
        <ul className="serieslist">
          {data.items.map((j) => (
            <li key={j.id}>
              <strong>
                {j.source} · {j.state}
              </strong>
              <small>
                {new Date(j.started_at).toLocaleString()} · attempt {j.attempts}{" "}
                · {j.detail}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <Wait error={error} />
      )}
    </>
  );
}
