// Where you are, carried across pages: the header links of Daily Counts, Weekday Patterns, Value Shapes, Keys, Duplicates and Relations open
// the table, day, window, segment, time in view and reference you were looking at. Each page shows some of these (they are in its URL, present or
// cleared) and carries the rest along: the hour of Weekday Patterns and the column of Value Shapes come back on
// their page as long as the table is the same (the hour only while the day is too). The window is
// the selected time where it is not a whole day (an hour, a finer cell, a week); a window of one hour selects that
// hour on Weekday Patterns, and goes without a table when it spans every table. The segment (`column = value`) belongs to its table. The time in view (`span`) is not
// in any URL a page keeps: each page reports it, and a header link asks the next page to fit it once.
//
// What is remembered lives in memory only: the URL alone opens a page, and switching the dataset reloads the app.

import {
  countsHash,
  dayOf,
  dayWin,
  dupesHash,
  hourOf,
  hourWin,
  keysHash,
  loomHash,
  parseSeg,
  parseWin,
  relationsHash,
  sameWin,
  shapesHash,
  type Segment,
  type ViewPage,
  type Win,
} from "./links";
import { EARLIER, parseRef, type Ref } from "./shared/reference";

export type Route = ViewPage;

export interface Place {
  table: string | null;
  day: string | null;
  hour: number | null;
  column: string | null;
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

export const NOWHERE: Place = { table: null, day: null, hour: null, column: null, win: null, seg: null, split: null, against: EARLIER, span: null };

export interface PlaceContext {
  tz: string;
  /** the days the data covers, YYYY-MM-DD in `tz`: other days are suspicious dates, which only Daily Counts shows */
  span: [string, string] | null;
}

/** What each page shows, and so sets from its URL; the rest it carries along. */
const SHOWS: Record<Route, (keyof Place)[]> = {
  counts: ["table", "day", "win", "seg", "split", "against"],
  loom: ["table", "day", "hour", "win", "seg", "split", "against"],
  shapes: ["table", "day", "column", "win", "seg", "against"],
  keys: ["table", "day", "column", "win", "seg", "against"],
  dupes: ["table", "seg", "against"],
  relations: ["table"],
};

const isDay = (d: string | null, ctx: PlaceContext): d is string =>
  !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !!ctx.span && d >= ctx.span[0] && d <= ctx.span[1];

/** The place a URL shows. */
function read(route: Route, params: URLSearchParams, ctx: PlaceContext): Partial<Place> {
  const raw = params.get("day");
  const h = params.get("hour");
  // a suspicious date or "No date" (Daily Counts only) keeps the table, not the day
  const day = isDay(raw, ctx) ? raw : null;
  const hour = h != null && h !== "" && Number.isFinite(Number(h)) ? Number(h) : null;
  // Daily Counts: a table picked inside the day, or the one filling every day
  // Relations: the table of the rule shown (its id starts with it), or the one it keeps to
  const table =
    route === "counts" ? (params.get("pick") ?? params.get("table")) : route === "relations" ? (params.get("rel")?.split("~")[0] ?? params.get("table")) : params.get("table");
  return {
    table,
    day,
    hour,
    column: params.get("column"),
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
  const shows = SHOWS[route];
  const out: Place = { ...mem };
  for (const k of shows) (out[k] as Place[typeof k]) = cur[k] ?? null;
  const sameTable = out.table === mem.table;
  const sameDay = sameTable && out.day === mem.day;
  if (!sameTable && !shows.includes("column")) out.column = null;
  if (!sameTable && !shows.includes("split")) out.split = null;
  if (!sameTable && !shows.includes("seg")) out.seg = null;
  if (!sameDay && !shows.includes("hour")) out.hour = null;
  // a bar picked on Duplicates or Relations is the day the other pages open; without one, theirs stays
  const on = route === "dupes" || route === "relations" ? params.get("on") : null;
  if (isDay(on, ctx)) Object.assign(out, { day: on, win: dayWin(on, ctx.tz), hour: null });
  // an hour picked on another page is the hour of Weekday Patterns
  if (!shows.includes("hour") && hourIn(out.win, ctx) != null && dayOf(out.win![0], ctx.tz) === out.day) out.hour = hourIn(out.win, ctx);
  return out;
}

/** A header link: the page at the remembered place, and the time in view. */
export function pageLink(page: ViewPage, p: Place, ctx: PlaceContext): string {
  const table = p.table;
  // a span of every table (Daily Counts with no table picked) goes along as its first day and window, without a table
  const allSpan = !table && !!p.day && !!p.win && !sameWin(p.win, dayWin(p.day, ctx.tz));
  const day = table || allSpan ? p.day : null;
  const hour = page === "loom" && table && day ? p.hour : null;
  // the window only where it is not the page's own cell: the day, or on Weekday Patterns the hour
  const own = p.day ? (hour != null ? hourWin(p.day, hour, ctx.tz) : dayWin(p.day, ctx.tz)) : null;
  const shared = { win: day && p.win && !sameWin(p.win, own) ? p.win : null, seg: table ? p.seg : null, split: table ? p.split : null, span: p.span, against: p.against };
  // `pick`, never `table`: switching pages never turns on Daily Counts' single-table filter
  if (page === "counts") return countsHash({ day: p.day, pick: day ? table : null, ...shared });
  if (page === "loom") return loomHash({ table, day, hour, ...shared });
  if (page === "relations") return relationsHash({ table });
  if (page === "dupes") return dupesHash({ table, seg: shared.seg, split: shared.split, against: p.against });
  return (page === "keys" ? keysHash : shapesHash)({ table, column: table ? p.column : null, day, ...shared });
}
