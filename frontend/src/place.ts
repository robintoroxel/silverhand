// Where you are, carried across pages: the header links of Daily Counts, Weekday Patterns and Value Shapes open
// the table, day and finding you were looking at. Each page shows some of these (they are in its URL, present or
// cleared) and carries the rest along: the hour of Weekday Patterns and the column of Value Shapes come back on
// their page as long as the table is the same (the hour and a finding only while the day is too).
//
// What is remembered lives in memory only: the URL alone opens a page, and switching the dataset reloads the app.

import type { Anomaly, Finding } from "./api";
import { countsHash, dayOf, fitsCounts, fitsLoom, fitsShapes, hourOf, loomHash, parseRange, shapesHash, type ViewPage } from "./links";
import { parseGroupKey } from "./manage/groups";

export type Route = ViewPage | "manage";

export interface Place {
  table: string | null;
  day: string | null;
  hour: number | null;
  column: string | null;
  finding: string | null;
}

export const NOWHERE: Place = { table: null, day: null, hour: null, column: null, finding: null };

export interface PlaceContext {
  tz: string;
  /** the days the data covers, YYYY-MM-DD in `tz`: other days are suspicious dates, which only Daily Counts shows */
  span: [string, string] | null;
  findings: Finding[];
  anomalies: Anomaly[];
}

const FITS: Record<ViewPage, (f: Finding) => boolean> = { counts: fitsCounts, loom: fitsLoom, shapes: fitsShapes };

/** What each page shows, and so sets from its URL; the rest it carries along. */
const SHOWS: Record<Route, (keyof Place)[]> = {
  counts: ["table", "day"],
  loom: ["table", "day", "hour"],
  shapes: ["table", "day", "column"],
  manage: ["table", "day", "hour", "column", "finding"],
};

const isDay = (d: string | null, ctx: PlaceContext): d is string =>
  !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !!ctx.span && d >= ctx.span[0] && d <= ctx.span[1];

/** A time on the Anomalies page (a finding's, a group's or an anomaly's start) as a place. */
function at(table: string, ms: number, ctx: PlaceContext, rest: Partial<Place> = {}): Partial<Place> {
  return { table, day: dayOf(ms, ctx.tz), hour: hourOf(ms, ctx.tz), ...rest };
}

/** The place a URL shows; null where it shows none (the Anomalies list with nothing selected). */
function read(route: Route, params: URLSearchParams, ctx: PlaceContext): Partial<Place> | null {
  const finding = params.get("finding");
  if (route === "manage") {
    if (finding) {
      const f = ctx.findings.find((x) => x.id === finding);
      const r = f ?? parseRange(params);
      // its hour only where Weekday Patterns shows the finding: elsewhere it would select an hour for no reason
      return r ? at(r.table, r.start, ctx, { finding, column: f?.column ?? null, ...(f && !fitsLoom(f) ? { hour: null } : {}) }) : null;
    }
    const g = params.get("group") ? parseGroupKey(params.get("group")!) : null;
    if (g) return at(g.table, g.start, ctx);
    const a = ctx.anomalies.find((x) => x.anomaly_id === params.get("anomaly"));
    if (!a) return null;
    const start = a.predicate.time?.start ? Date.parse(`${a.predicate.time.start}Z`) : NaN;
    const column = a.predicate.value?.column ?? a.columns[0] ?? null;
    return Number.isFinite(start) ? at(a.table_name, start, ctx, { column }) : { table: a.table_name, column };
  }
  const day = params.get("day");
  const hour = params.get("hour");
  return {
    // Daily Counts: a table picked inside the day, or the one filling every day
    table: route === "counts" ? (params.get("pick") ?? params.get("table")) : params.get("table"),
    // a suspicious date or "No date" (Daily Counts only) keeps the table, not the day
    day: isDay(day, ctx) ? day : null,
    hour: hour != null && hour !== "" && Number.isFinite(Number(hour)) ? Number(hour) : null,
    column: params.get("column"),
    finding,
  };
}

/** The place after a page's URL: what it shows replaces what was remembered, the rest stays while it still applies. */
export function remember(mem: Place, route: Route, params: URLSearchParams, ctx: PlaceContext): Place {
  const cur = read(route, params, ctx);
  if (!cur) return mem;
  const shows = SHOWS[route];
  const out: Place = { ...mem };
  for (const k of shows) (out[k] as Place[typeof k]) = cur[k] ?? null;
  const sameTable = out.table === mem.table;
  const sameDay = sameTable && out.day === mem.day;
  if (!sameTable && !shows.includes("column")) out.column = null;
  if (!sameDay && !shows.includes("hour")) out.hour = null;
  if (route !== "manage" && !cur.finding) {
    // a finding this page can't show is carried along, as long as the table and day are its own
    const f = mem.finding ? ctx.findings.find((x) => x.id === mem.finding) : undefined;
    out.finding = f && sameDay && !FITS[route](f) ? f.id : null;
  } else out.finding = cur.finding ?? null;
  return out;
}

/** A header link: the page at the remembered place, with the finding if the page shows it. */
export function pageLink(page: ViewPage, p: Place, ctx: PlaceContext): string {
  const f = p.finding ? ctx.findings.find((x) => x.id === p.finding) : undefined;
  const finding = f && FITS[page](f) ? f.id : null;
  const table = p.table;
  const day = table ? p.day : null;
  // `pick`, never `table`: switching pages never turns on Daily Counts' single-table filter
  if (page === "counts") return countsHash({ day: p.day, pick: day ? table : null, finding });
  if (page === "loom") return loomHash({ table, day, hour: day ? p.hour : null, finding });
  return shapesHash({ table, column: table ? p.column : null, day, finding });
}
