"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api } from "./client";

type Link = { externalId: string; title: string; sourceUrl: string };
type LinkState = { configured: boolean; link: Link | null };
type SearchResult = {
  data: { seriesId: string; title: string; sourceUrl: string }[];
  fetchedAt: string;
  sourceUrl: string;
  warnings: string[];
};

export function ComicVineLink(props: { seriesId: string; title: string }) {
  return <SeriesLink key={props.seriesId} {...props} />;
}

function SeriesLink({ seriesId, title }: { seriesId: string; title: string }) {
  const path = "series/" + encodeURIComponent(seriesId) + "/comicvine";
  const [state, setState] = useState<LinkState | null>(null);
  const [query, setQuery] = useState(title);
  const [results, setResults] = useState<SearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    api<LinkState>(path).then(
      (data) => {
        if (active) setState(data);
      },
      (reason: Error) => {
        if (active) setError(reason.message);
      },
    );
    return () => {
      active = false;
    };
  }, [path, revision]);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = query.trim();
    if (busy || !term) return;
    setBusy(true);
    setError("");
    setResults(null);
    try {
      const params = new URLSearchParams({ query: term });
      setResults(await api<SearchResult>("comicvine/search?" + params));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Search failed.");
    } finally {
      setBusy(false);
    }
  }

  async function save(link: Link | null) {
    if (!state || busy) return;
    setBusy(true);
    setError("");
    try {
      await api(path, "PUT", link ?? { link: null });
      setState({ ...state, link });
      setResults(null);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not save this link.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (!state && !error) return <p role="status">Checking ComicVine link…</p>;
  if (state && !state.configured && !state.link) return null;
  return (
    <section aria-label="ComicVine series reference">
      <h2>ComicVine series reference</h2>
      <p>A linked series supplies supplemental catalog metadata.</p>
      {error && <p role="alert">{error}</p>}
      {!state && (
        <button
          className="secondary"
          onClick={() => {
            setError("");
            setRevision((value) => value + 1);
          }}
        >
          Retry
        </button>
      )}
      {state?.link && (
        <p>
          <a href={state.link.sourceUrl} target="_blank" rel="noreferrer">
            {state.link.title} on ComicVine ↗
          </a>{" "}
          <button
            className="secondary"
            disabled={busy}
            onClick={() => save(null)}
          >
            Remove link
          </button>
        </p>
      )}
      {state?.configured && (
        <form onSubmit={search}>
          <label>
            Search ComicVine series
            <input
              value={query}
              maxLength={200}
              required
              onChange={(e) => {
                setQuery(e.target.value);
                setResults(null);
              }}
              disabled={busy}
            />
          </label>
          <button disabled={busy || !query.trim()}>Search ComicVine</button>
        </form>
      )}
      {busy && <p role="status">Contacting the catalog…</p>}
      {results && (
        <div>
          <p role="status">
            {results.data.length} results from{" "}
            <a href={results.sourceUrl} target="_blank" rel="noreferrer">
              ComicVine ↗
            </a>{" "}
            · {new Date(results.fetchedAt).toLocaleString()}
          </p>
          {results.warnings.map((warning, i) => (
            <p key={i}>{warning}</p>
          ))}
          {results.data.length > 0 && (
            <ul className="serieslist">
              {results.data.map((item) => (
                <li key={item.seriesId}>
                  <a href={item.sourceUrl} target="_blank" rel="noreferrer">
                    {item.title} ↗
                  </a>{" "}
                  <button
                    className="secondary"
                    disabled={busy || state?.link?.externalId === item.seriesId}
                    aria-label={"Link ComicVine series " + item.title}
                    onClick={() =>
                      save({
                        externalId: item.seriesId,
                        title: item.title,
                        sourceUrl: item.sourceUrl,
                      })
                    }
                  >
                    {state?.link?.externalId === item.seriesId
                      ? "Linked"
                      : "Link series"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
