// Shareable links. A finding's id is a hash of table, test, column, entities, value and start, so the same
// finding keeps its id across reruns on the same data; table and time range ride along so that a link whose
// finding is gone (other data, other settings) can still open that stretch on Daily Counts.

import type { Finding } from "./api";
import { dateFormat } from "./format";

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

export type Page = "counts" | "shapes" | "loom" | "manage";

export function findingHash(f: FindingRef, view?: string | null): string {
  const p = new URLSearchParams({ finding: f.id, table: f.table, start: String(Math.round(f.start)), end: String(Math.round(f.end)) });
  if (view) p.set("view", view);
  return `#/manage?${p}`;
}

/** An automatic group of findings (table~start~end) on the Anomalies page. */
export const groupHash = (key: string) => `#/manage?${new URLSearchParams({ group: key })}`;

/** A recorded anomaly on the Anomalies page. */
export const anomalyHash = (id: string) => `#/manage?${new URLSearchParams({ anomaly: id })}`;

/** The local calendar day (YYYY-MM-DD) of a time in the reporting time zone. */
export const dayOf = (ms: number, tz: string) => dateFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

/** A day on Daily Counts: `table` fills every day with one table; `pick` picks a table inside the day with every table shown. */
export function countsHash(o: { table?: string | null; day?: string | null; pick?: string | null; finding?: string | null }): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.day) p.set("day", o.day);
  if (o.pick) p.set("pick", o.pick);
  if (o.finding) p.set("finding", o.finding);
  return `#/counts${p.size ? `?${p}` : ""}`;
}

/** A column's day on Value Shapes. */
export function shapesHash(o: { table?: string | null; column?: string | null; day?: string | null; finding?: string | null }): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.column) p.set("column", o.column);
  if (o.day) p.set("day", o.day);
  if (o.finding) p.set("finding", o.finding);
  return `#/shapes${p.size ? `?${p}` : ""}`;
}

/** An hour (or a whole day, without `hour`) of a table on Weekday Patterns. */
export function loomHash(o: { table?: string | null; day?: string | null; hour?: number | null; finding?: string | null }): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.day) p.set("day", o.day);
  if (o.hour != null) p.set("hour", String(o.hour));
  if (o.finding) p.set("finding", o.finding);
  return `#/weekdays${p.size ? `?${p}` : ""}`;
}

type Tests = Pick<Finding, "test" | "also">;
const has = (f: Tests, test: string) => f.test === test || f.also.some((a) => a.test === test);
export const fitsCounts = (f: Tests) => has(f, "rows");
export const fitsShapes = (f: Tests) => has(f, "shape");
/** Weekday Patterns draws row counts per hour, so it shows row-count findings and duplicate rows (loads written twice). */
export const fitsLoom = (f: Tests) => has(f, "rows") || has(f, "duplicates");

export type ViewPage = "counts" | "loom" | "shapes";
export const PAGE_LABEL: Record<ViewPage, string> = { counts: "Daily Counts", loom: "Weekday Patterns", shapes: "Value Shapes" };

/** Every page that shows a finding, best first: row counts on Daily Counts and Weekday Patterns, duplicates on Weekday Patterns,
 * format shapes on Value Shapes. A finding that folded another test in (`also`) is shown where that one fits too. */
export function pagesOf(f: Tests): ViewPage[] {
  const out: ViewPage[] = [];
  if (fitsCounts(f)) out.push("counts");
  if (fitsLoom(f)) out.push("loom");
  if (fitsShapes(f)) out.push("shapes");
  return out;
}

/** The hash that shows a finding on a page. */
export function pageHash(f: Finding, page: ViewPage, tz: string): string {
  const day = dayOf(f.start, tz);
  if (page === "counts") return countsHash({ day, pick: f.table, finding: f.id });
  if (page === "loom") return loomHash({ table: f.table, day, hour: hourOf(f.start, tz), finding: f.id });
  return shapesHash({ table: f.table, column: f.column, day, finding: f.id });
}

/** The local hour (0–23) of a time in the reporting time zone. */
export const hourOf = (ms: number, tz: string) => Number(dateFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)));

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
