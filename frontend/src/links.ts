// Shareable links. A finding's id is a hash of table, test, column, entities, value and start, so the same
// finding keeps its id across reruns on the same data; table and time range ride along so that a link whose
// finding is gone (other data, other settings) can still open that stretch on Daily Counts.

import type { Finding } from "./api";
import { dateFormat } from "./format";
import { localToUtc, parseDay } from "./pages/time";
import { fmtRef, type Ref } from "./shared/reference";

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

/** A time window in UTC ms, half-open [start, end). */
export type Win = [number, number];

/** A segment of a table: only its rows where `column` holds `value` (as text, the way it is shown); with `not`, its
 * rows where `column` holds any value but these (the rest of a split: "other values"; empty ones are in neither). */
export interface Segment {
  column: string;
  value: string;
  not?: string[];
}

/**
 * What every diagram page shares besides its own cell (place.ts):
 * - `win`: the selected window where it is not the page's own cell (an hour picked on Daily Counts, a week on Value Shapes);
 * - `seg`: the segment (`column = value`) the selection keeps to; it belongs to its table and goes when the table does;
 * - `split`: the column the table's cells are split by (Daily Counts, Weekday Patterns); it belongs to its table too;
 * - `span`: the time in view, which a page fits once when it is opened from another.
 * `seg` and `split` left out (undefined) are carried from the current URL while the table stays the same; null drops them.
 */
export interface Shared {
  win?: Win | null;
  seg?: Segment | null;
  split?: string | null;
  span?: Win | null;
  /** what cells are compared with (shared/reference.ts): left out, carried from the current URL on every page */
  against?: Ref | null;
}

export const fmtSeg = (s: Segment) => (s.not ? `${s.column}!=${JSON.stringify(s.not)}` : `${s.column}=${s.value}`);
export function parseSeg(v: string | null): Segment | null {
  if (!v) return null;
  const n = v.indexOf("!=[");
  const i = v.indexOf("=");
  if (n > 0 && n < i) {
    try {
      const not = JSON.parse(v.slice(n + 2));
      if (Array.isArray(not) && not.every((x) => typeof x === "string")) return { column: v.slice(0, n), value: "", not };
    } catch {
      return null;
    }
    return null;
  }
  return i > 0 ? { column: v.slice(0, i), value: v.slice(i + 1) } : null;
}
export const sameSeg = (a: Segment | null | undefined, b: Segment | null | undefined) => (a ?? null) === (b ?? null) || (!!a && !!b && fmtSeg(a) === fmtSeg(b));
/** A segment in a few words. */
export const segText = (s: Segment) => (s.not ? `${s.column}: other values` : `${s.column} = ${s.value}`);
function parseWinOf(a: string | null, b: string | null): Win | null {
  if (a == null || b == null || a === "" || b === "") return null;
  const s = Number(a);
  const e = Number(b);
  return Number.isFinite(s) && Number.isFinite(e) && e > s ? [s, e] : null;
}
/** The window a URL names (`from`, `to`), if any. */
export const parseWin = (p: URLSearchParams): Win | null => parseWinOf(p.get("from"), p.get("to"));
/** The time in view a URL asks for (`span=start~end`), if any. */
export function parseSpan(p: URLSearchParams): Win | null {
  const [a, b] = (p.get("span") ?? "").split("~");
  return parseWinOf(a ?? null, b ?? null);
}
/** The table a URL is about: Daily Counts' picked table, or its filter, or any page's table. */
const tableOf = (p: URLSearchParams) => p.get("pick") ?? p.get("table");

/** The current URL's parameter `k` (seg, split), if its table is `table`. */
function carried(table: string | null | undefined, k: string): string | null {
  if (!table) return null;
  const cur = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  return tableOf(cur) === table ? cur.get(k) : null;
}

function addShared(p: URLSearchParams, table: string | null | undefined, o: Shared) {
  if (o.win) {
    p.set("from", String(Math.round(o.win[0])));
    p.set("to", String(Math.round(o.win[1])));
  }
  const seg = o.seg === undefined ? parseSeg(carried(table, "seg")) : table ? o.seg : null;
  if (seg) p.set("seg", fmtSeg(seg));
  const split = o.split === undefined ? carried(table, "split") : table ? o.split : null;
  if (split) p.set("split", split);
  if (o.span) p.set("span", `${Math.round(o.span[0])}~${Math.round(o.span[1])}`);
  const ref = o.against === undefined ? new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("ref") : o.against ? fmtRef(o.against) : null;
  if (ref) p.set("ref", ref);
}

/** A day in the reporting time zone as a window. */
export function dayWin(day: string, tz: string): Win {
  const [y, m, d] = parseDay(day);
  return [localToUtc(y, m, d, 0, 0, tz), localToUtc(y, m, d + 1, 0, 0, tz)];
}
/** An hour of a day in the reporting time zone as a window. */
export function hourWin(day: string, hour: number, tz: string): Win {
  const [y, m, d] = parseDay(day);
  const s = localToUtc(y, m, d, hour, 0, tz);
  return [s, s + 3_600_000];
}
export const sameWin = (a: Win | null | undefined, b: Win | null | undefined) => !!a && !!b && Math.abs(a[0] - b[0]) < 1000 && Math.abs(a[1] - b[1]) < 1000;

/** A day on Daily Counts: `table` fills every day with one table; `pick` picks a table inside the day with every table shown. */
export function countsHash(o: { table?: string | null; day?: string | null; pick?: string | null } & Shared): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.day) p.set("day", o.day);
  if (o.pick) p.set("pick", o.pick);
  addShared(p, o.pick ?? o.table, o);
  return `#/counts${p.size ? `?${p}` : ""}`;
}

/** A column's day on Value Shapes. */
export function shapesHash(o: { table?: string | null; column?: string | null; day?: string | null } & Shared): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.column) p.set("column", o.column);
  if (o.day) p.set("day", o.day);
  addShared(p, o.table, o);
  return `#/shapes${p.size ? `?${p}` : ""}`;
}

/** An hour (or a whole day, without `hour`) of a table on Weekday Patterns. */
export function loomHash(o: { table?: string | null; day?: string | null; hour?: number | null } & Shared): string {
  const p = new URLSearchParams();
  if (o.table) p.set("table", o.table);
  if (o.day) p.set("day", o.day);
  if (o.hour != null) p.set("hour", String(o.hour));
  addShared(p, o.table, o);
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

/** The hash that opens a finding's place on a page: its table, day and window, and its group of rows where it is one. */
export function pageHash(f: Finding, page: ViewPage, tz: string): string {
  const day = dayOf(f.start, tz);
  const win: Win | null = sameWin([f.start, f.end], dayWin(day, tz)) ? null : [f.start, f.end];
  const seg: Segment | null = f.entity_column && f.entities?.length === 1 ? { column: f.entity_column, value: f.entities[0] } : null;
  if (page === "counts") return countsHash({ day, pick: f.table, win, seg });
  if (page === "loom") return loomHash({ table: f.table, day, hour: hourOf(f.start, tz), win, seg });
  return shapesHash({ table: f.table, column: f.column, day, win, seg });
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

/** What App gives every diagram page besides its own cell: from the URL, and where to report the time in view. */
export interface SharedProps {
  /** the selected window, where the URL names one that is not the page's own cell */
  win: Win | null;
  seg: Segment | null;
  /** the column the selected table is split by */
  split: string | null;
  /** what cells are compared with */
  against: Ref;
  /** the time to fit once, from a header link */
  span: Win | null;
  onSpan: (span: Win | null) => void;
}
