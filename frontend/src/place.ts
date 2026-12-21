// Where you are, carried across pages: the header links of Daily Counts, Weekday Patterns and Value Shapes open
// the table, day, window, segment, time in view and finding you were looking at. Each page shows some of these (they are in its URL, present or
// cleared) and carries the rest along: the hour of Weekday Patterns and the column of Value Shapes come back on
// their page as long as the table is the same (the hour and a finding only while the day is too). The window is
// the selected time where it is not a whole day (an hour, a finer cell, a week); a window of one hour selects that
// hour on Weekday Patterns, and goes without a table when it spans every table. The segment (`column = value`) belongs to its table. The time in view (`span`) is not
// in any URL a page keeps: each page reports it, and a header link asks the next page to fit it once.
//
// What is remembered lives in memory only: the URL alone opens a page, and switching the dataset reloads the app.

import type { Anomaly, Finding } from "./api";
import {
  countsHash,
  dayOf,
  dayWin,
  fitsCounts,
  fitsLoom,
  fitsShapes,
  hourOf,
  hourWin,
  loomHash,
  parseRange,
  parseSeg,
  parseWin,
  sameWin,
  shapesHash,
  type Segment,
  type ViewPage,
  type Win,
} from "./links";
import { parseGroupKey } from "./manage/groups";
import { EARLIER, parseRef, type Ref } from "./shared/reference";

export type Route = ViewPage | "manage";

export interface Place {
  table: string | null;
  day: string | null;
  hour: number | null;
  column: string | null;
  finding: string | null;
  /** the selected time: the day's, or a part of it, or more */
  win: Win | null;
  seg: Segment | null;
  /** the column the table is split by: drawn on Daily Counts and Weekday Patterns, carried along by Value Shapes */
  split: string | null;
  /** what cells are compared with: one choice for every page and table */
  against: Ref;
  /** the time in view on the page last shown */
  span: Win | null;
}

export const NOWHERE: Place = { table: null, day: null, hour: null, column: null, finding: null, win: null, seg: null, split: null, against: EARLIER, span: null };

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
  counts: ["table", "day", "win", "seg", "split", "against"],
  loom: ["table", "day", "hour", "win", "seg", "split", "against"],
  shapes: ["table", "day", "column", "win", "seg", "against"],
  manage: ["table", "day", "hour", "column", "finding", "win", "seg"],
};

const isDay = (d: string | null, ctx: PlaceContext): d is string =>
  !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !!ctx.span && d >= ctx.span[0] && d <= ctx.span[1];

/** A time on the Anomalies page (a finding's, a group's or an anomaly's start) as a place. */
function at(table: string, ms: number, ctx: PlaceContext, rest: Partial<Place> = {}, end?: number): Partial<Place> {
  return { table, day: dayOf(ms, ctx.tz), hour: hourOf(ms, ctx.tz), win: end != null && end > ms ? [ms, end] : null, ...rest };
}

/** The place a URL shows; null where it shows none (the Anomalies list with nothing selected). */
function read(route: Route, params: URLSearchParams, ctx: PlaceContext): Partial<Place> | null {
  const finding = params.get("finding");
  if (route === "manage") {
    if (finding) {
      const f = ctx.findings.find((x) => x.id === finding);
      const r = f ?? parseRange(params);
      // its hour only where Weekday Patterns shows the finding: elsewhere it would select an hour for no reason
      return r ? at(r.table, r.start, ctx, { finding, column: f?.column ?? null, ...(f && !fitsLoom(f) ? { hour: null } : {}) }, r.end) : null;
    }
    const g = params.get("group") ? parseGroupKey(params.get("group")!) : null;
    if (g) return at(g.table, g.start, ctx, {}, g.end);
    const a = ctx.anomalies.find((x) => x.anomaly_id === params.get("anomaly"));
    if (!a) return null;
    const start = a.predicate.time?.start ? Date.parse(`${a.predicate.time.start}Z`) : NaN;
    const column = a.predicate.value?.column ?? a.columns[0] ?? null;
    const end = a.predicate.time?.end ? Date.parse(`${a.predicate.time.end}Z`) : NaN;
    return Number.isFinite(start) ? at(a.table_name, start, ctx, { column }, Number.isFinite(end) ? end : undefined) : { table: a.table_name, column };
  }
  const raw = params.get("day");
  const h = params.get("hour");
  // a suspicious date or "No date" (Daily Counts only) keeps the table, not the day
  const day = isDay(raw, ctx) ? raw : null;
  const hour = h != null && h !== "" && Number.isFinite(Number(h)) ? Number(h) : null;
  // Daily Counts: a table picked inside the day, or the one filling every day
  const table = route === "counts" ? (params.get("pick") ?? params.get("table")) : params.get("table");
  return {
    table,
    day,
    hour,
    column: params.get("column"),
    finding,
    win: parseWin(params) ?? (day ? (route === "loom" && hour != null ? hourWin(day, hour, ctx.tz) : dayWin(day, ctx.tz)) : null),
    seg: table ? parseSeg(params.get("seg")) : null,
    split: table ? params.get("split") : null,
    against: parseRef(params.get("ref")),
  };
}

/** The hour a window is, if it is one whole hour. */
function hourIn(win: Win | null, ctx: PlaceContext): number | null {
  if (!win || Math.abs(win[1] - win[0] - 3_600_000) > 1000) return null;
  const h = hourOf(win[0], ctx.tz);
  return sameWin(win, hourWin(dayOf(win[0], ctx.tz), h, ctx.tz)) ? h : null;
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
  if (!sameTable && !shows.includes("split")) out.split = null;
  if (!sameDay && !shows.includes("hour")) out.hour = null;
  // an hour picked on another page is the hour of Weekday Patterns
  if (!shows.includes("hour") && hourIn(out.win, ctx) != null && dayOf(out.win![0], ctx.tz) === out.day) out.hour = hourIn(out.win, ctx);
  if (route !== "manage" && !cur.finding) {
    // a finding this page can't show is carried along, as long as the table and day are its own
    const f = mem.finding ? ctx.findings.find((x) => x.id === mem.finding) : undefined;
    out.finding = f && sameDay && !FITS[route](f) ? f.id : null;
  } else out.finding = cur.finding ?? null;
  return out;
}

/** A header link: the page at the remembered place, with the finding if the page shows it, and the time in view. */
export function pageLink(page: ViewPage, p: Place, ctx: PlaceContext): string {
  const f = p.finding ? ctx.findings.find((x) => x.id === p.finding) : undefined;
  const finding = f && FITS[page](f) ? f.id : null;
  const table = p.table;
  // a span of every table (Daily Counts with no table picked) goes along as its first day and window, without a table
  const allSpan = !table && !!p.day && !!p.win && !sameWin(p.win, dayWin(p.day, ctx.tz));
  const day = table || allSpan ? p.day : null;
  const hour = page === "loom" && table && day ? p.hour : null;
  // the window only where it is not the page's own cell: the day, or on Weekday Patterns the hour
  const own = p.day ? (hour != null ? hourWin(p.day, hour, ctx.tz) : dayWin(p.day, ctx.tz)) : null;
  const shared = { win: day && p.win && !sameWin(p.win, own) ? p.win : null, seg: table ? p.seg : null, split: table ? p.split : null, span: p.span, against: p.against };
  // `pick`, never `table`: switching pages never turns on Daily Counts' single-table filter
  if (page === "counts") return countsHash({ day: p.day, pick: day ? table : null, finding, ...shared });
  if (page === "loom") return loomHash({ table, day, hour, finding, ...shared });
  return shapesHash({ table, column: table ? p.column : null, day, finding, ...shared });
}
