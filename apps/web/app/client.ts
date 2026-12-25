export type Book = {
  id: string;
  series_id: string;
  series: string;
  title: string;
  number_label: string | null;
  publisher: string;
  edition: string;
  format: string;
  release_date: string | null;
  precision: string | null;
  date_kind: string;
  first_seen: string;
  status: string;
  source: string;
  source_url: string | null;
  cover_url: string | null;
  description: string | null;
  isbn13: string | null;
  last_seen: string;
  followed: boolean;
  tracking: string | null;
  inferred_missing: boolean;
  is_publication: boolean;
  date_changed: boolean;
};
export type Series = {
  preferred_format?: string | null;
  preferred_edition?: string | null;
  id: string;
  title: string;
  publisher: string;
  followed: boolean;
  volumes?: number;
};
export type Source = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  note: string;
  lastSuccess: string | null;
  run: { state: string; detail: string | null } | null;
};
export type Detail = Book & {
  excluded: boolean;
  listing_issues: {
    issue: "contradiction" | "exclusion";
    source_url: string;
    parser_version: string;
    first_seen: string;
    last_seen: string;
    observation: Record<string, unknown>;
  }[];
  claims: {
    field: string;
    value: unknown;
    source_url: string | null;
    fetched_at: string;
  }[];
  changes: {
    previous_date: string | null;
    previous_precision: string | null;
    new_date: string | null;
    new_precision: string | null;
    observed_at: string;
  }[];
  conflicts: {
    field: string;
    canonical_value: string;
    observed_value: string;
    source_url: string | null;
    observed_at: string;
  }[];
};
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const r = await fetch("/api/v1/" + path, {
    method,
    signal,
    cache: "no-store",
    ...(body !== undefined
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!r.ok) {
    if (r.status === 401)
      throw Error("Your session has expired. Sign in again.");
    const m = await r.json().catch(() => ({}));
    throw Error(m.error || "Request failed (" + r.status + ")");
  }
  return r.json();
}
export function get<T>(path: string, signal: AbortSignal) {
  return api<T>(path, "GET", undefined, signal);
}
export function dateLabel(date: string | null, precision: string | null) {
  if (!date || !precision) return "Date pending";
  if (precision === "year") return date.slice(0, 4);
  const value = new Date(date + "T12:00:00Z");
  if (precision === "month")
    return value.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  if (precision === "day")
    return value.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
  return "Date pending";
}
export function day(d: Date) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}
export const offset = (d: Date, n: number) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export async function allPages<T>(
  path: string,
  query: URLSearchParams,
  signal: AbortSignal,
) {
  const params = new URLSearchParams(query);
  params.set("limit", "250");
  let cursor: number | null = 0;
  const result: T[] = [];
  while (cursor !== null) {
    signal.throwIfAborted();
    params.set("cursor", String(cursor));
    const row: { items: T[]; nextCursor: number | null } = await get(
      path + "?" + params,
      signal,
    );
    result.push(...row.items);
    cursor = row.nextCursor;
  }
  return result;
}
