// Shareable links to a scan finding. The id is a hash of table, test, column, entities, value and start, so
// the same finding keeps its id across reruns on the same data; table and time range ride along so that a
// link whose finding is gone (other data, other settings) can still open that stretch in Explore.

export interface FindingRef {
  id: string;
  table: string;
  start: number;
  end: number;
}

export interface LinkRange {
  table: string;
  start: number;
  end: number;
}

export function findingHash(page: "manage" | "eda", f: FindingRef, view?: string | null): string {
  const p = new URLSearchParams({ finding: f.id, table: f.table, start: String(Math.round(f.start)), end: String(Math.round(f.end)) });
  if (view) p.set("view", view);
  return `#/${page}?${p}`;
}

/** An automatic group of findings (table~start~end) on the Anomalies page. */
export const groupHash = (key: string) => `#/manage?${new URLSearchParams({ group: key })}`;

/** A recorded anomaly on the Anomalies page. */
export const anomalyHash = (id: string) => `#/manage?${new URLSearchParams({ anomaly: id })}`;

export const rangeHash = (r: LinkRange) =>
  `#/eda?${new URLSearchParams({ table: r.table, start: String(Math.round(r.start)), end: String(Math.round(r.end)) })}`;

/** Go to a hash; `replace` swaps the current history entry (stepping with ↑/↓, switching a view) instead of adding one. */
export function navigate(hash: string, replace = false): void {
  if (window.location.hash === hash) return;
  if (replace) {
    history.replaceState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else window.location.hash = hash;
}

export function parseRange(params: URLSearchParams): LinkRange | null {
  const table = params.get("table");
  const start = Number(params.get("start"));
  const end = Number(params.get("end"));
  return table && Number.isFinite(start) && Number.isFinite(end) && end > start ? { table, start, end } : null;
}
