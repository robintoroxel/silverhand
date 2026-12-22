// Daily Counts: rows per cell of a zoomable, nested calendar, coloured by how far each cell is from usual
// (by default the same weekday, and hour, in the 6 weeks before; shared/reference.ts). The levels come from the data: years or months at the
// top, then days, then, for a table busy enough, hours and finer cells (15, 5 or 1 minute).
// Click a day to read it, see what is far from usual on it, and propose an anomaly. The panel lists what is odd in view.

import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import { api, ROWS_TRACK, type CalendarPlan, type Catalog, type CountEvent, type Counts, type FineCells, type GrainCells } from "../api";
import { countCss } from "../shared/countScale";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { ProposalList } from "../shared/ProposalList";
import { MarkCard, type Card } from "../shared/MarkCard";
import { drawMark, hitMark, markTitle, overlaps, shown as shownProposal, useProposals, winOf, type Mark, type ProposalInfo } from "../shared/proposals";
import { clampCam, cutText, fit, fly, prepare, useSize, useWheel, zoomAt, type Box, type Camera } from "../shared/canvas";
import { countsHash, dayOf, fmtSeg, navigate, sameWin, segText, type SharedProps, type Win } from "../links";
import { bySpanNoise, fmtWin, RefPicker, segClause, SelectionPanel, selPredicate, SpanTables } from "../shared/SelectionPanel";
import { laneName, laneOf, lanesOf, laneWhere, SegmentControl, useSplits, type Lane } from "../shared/segments";
import { fmtNum, isoNoZ } from "../format";
import { calmRanker, ranker } from "../shared/rank";
import { DAY_MULTIPLE, HOUR_MULTIPLE, HOUR_RULE, MULTIPLES, oddCells, oddOf, rebase, rowEvents, strengthOf, stronger, usualAtRef, type Odd, type OddCells, type UsualAt } from "./countEvents";
import { fmtRef, type Ref } from "../shared/reference";
import { daysIn, dayKey, defaultDate, fmtDay, fmtMult, hourKey, hourKeys, localToUtc, MONTHS, NO_DATE, pad2, parseDay, weekday, WEEKDAYS } from "./time";
import "@fontsource/red-hat-display/700.css";
import "@fontsource/red-hat-display/800.css";
import "@fontsource/red-hat-text/400.css";
import "@fontsource/red-hat-text/600.css";
import "./countsMap.css";
import { LoadingNote } from "../shared/LoadingNote";

// ------------------------------------------------------------------ layout (world units)
const D = 10; // day cell
const G = 1.2; // gap between days
const MW = 7 * D + 6 * G;
const MH = 6 * D + 5 * G;
const TABLE_PAD = 0.05; // room around the tables inside a day, as a share of the day
const TABLE_GAP = 0.025; // and between them
const HEAD = 9; // month label band
const MGAP = 14;
const YHEAD = 18;
const YGAP = 30;
const HOUR_MIN = 96; // px a day (or a table's cell in a day) needs before it shows hours
const FINE_MIN = 64; // px an hour cell needs before it shows finer cells
const BREAK = 18; // world units between the tiles of suspicious dates (placeholder timestamps) and the calendar, with a line across
const TILE_READ = 110; // px a suspicious date's tile needs to be read without zooming in
const FINE_GRID: Record<number, [number, number]> = { 15: [2, 2], 5: [4, 3], 1: [10, 6] };
const PLATE = 6; // world units of plate around the calendar
const RULE_T = 22; // px: the ruler along the top of the canvas (weekdays)
const RULE_R = 22; // px: the ruler down its right (years), clear of the panel


// ------------------------------------------------------------------ the map look
// The whole canvas is the picture: every cell coloured by its rank among the cells of its level (so the whole
// ramp is used and rhythm shows everywhere), one level coloured at a time, with a small caption above each
// block of the levels over it, never across the cells. Cells far from usual leave the ramp: SPIKE or GAP, at the deepest level drawn, and the boxes around
// them (day, table, hour) each have a rim in that colour.
const MAP_BG = "#07080c";
const MAP_PLATE = "#0b0d13"; // the surface the calendar lies on: between the page and a day outside the data
const MAP_NONE = "#191b25"; // a cell with no data
const MAP_OUT = "#0e1016"; // a day outside the data
const DISPLAY = `"Red Hat Display", system-ui, sans-serif`;
// Ordinary cells are the background: dark and muted from end to end, so that rhythm can be read but the busiest usual
// hour is still far darker than a spike or a gap, which alone are bright.
// its floor stays clear of the page (MAP_BG, a gap's hole): a cell with rows never looks like a hole
export const EMBER = ["#16131e", "#191522", "#281d2f", "#392636", "#4a3138", "#5b4039", "#6c513f"];
const EMBER_LUT = (() => {
  const st = EMBER.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const out: string[] = [];
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (st.length - 1);
    const j = Math.min(st.length - 2, Math.floor(x));
    const f = x - j;
    out.push(`rgb(${st[j].map((v, k) => Math.round(v + (st[j + 1][k] - v) * f)).join(",")})`);
  }
  return out;
})();
const ember = (u: number) => EMBER_LUT[Math.max(0, Math.min(255, Math.floor(u * 256)))];
const EMBER_RGB = EMBER_LUT.map((c) => c.slice(4, -1).split(",").map(Number));
// Far from usual. A spike is the ramp pushed past its top: white-hot cream with an ember glow (pure white is the
// selection's and the pointer's). A gap is a hole: the cell cut out to the page behind the map, darker than any cell,
// with a dashed cold-blue edge (GAP), the one cool colour on the map; its rims and glow are that blue too.
const SPIKE = "#fff4d6";
const SPIKE_GLOW = "#ff8a3c";
const GAP = "#5cc8ff";
const GAP_GLOW = "#2f9fe8";
/** a colour as the 32-bit word of its pixel in an image */
const pixel = (rgb: number[]) => new Uint32Array(Uint8ClampedArray.of(...rgb, 255).buffer)[0];
const EMBER_PIXEL = EMBER_RGB.map(pixel);
const emberPixel = (u: number) => EMBER_PIXEL[Math.max(0, Math.min(255, Math.floor(u * 256)))];
const HOLE = MAP_BG;
const ODD_PIXEL = [0, ...[SPIKE, HOLE].map((c) => pixel([1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))))]; // by OddCells.cells
// A rim's glow grows with how far from usual its box is, up to 1000× (STRENGTH_MAX powers of ten), and has at least
// GLOW_PER_TENFOLD px per power of ten, so that a day of a few px far off stands out from one just over the rule.
const STRENGTH_MAX = 3;
const GLOW_PER_TENFOLD = 6;
const FAR_RING = "#ff3b3b"; // a thin circle around a day this far over usual (FAR_RING_FROM powers of ten: 100×)
const FAR_RING_FROM = 2;
const RIM_HOUR = 5; // px an hour needs before it has a rim of its own inside its table's
const RIM_HOURS = 60; // px a table's day needs before odd hours alone give it a rim (smaller: only its own colour)
// "All tables": a day always holds its tables, in the same places and colours, so zooming in only adds to them. From
// DAY_CELL px a day's tables are cells of their own to point at, and between these sizes their rims appear.
const DAY_CELL = 64;
const DAY_FULL = 104;
// A table's cell is one colour (with its odd hours marked) until its hours can be read: they fade in between these sizes, in px.
const HOURS_FROM = 34;
const HOURS_TO = 56;
const CELL_MIN = 3; // px a finer cell needs inside a table of "All tables" (smaller: the table is drawn at its hours)
const GRAIN_HOUR = 40; // px an hour needs before it becomes a cell of its own (smaller: part of its day's picture)
const GRAIN_FINE = 10; // px a finer cell needs before it becomes a cell of its own (smaller: part of its hour's picture)

// Gaps are for reading single cells. Zoomed out they would only thin the colours, so there every block closes up
// to a hairline (hours: to nothing) and the calendar reads as solid; zooming in opens them to their full size.
const DAY_HAIR = 2; // px between days: more than between the tables inside them, so that days stay apart
const TABLE_HAIR = 0.8;
const ramp = (x: number, from: number, to: number) => Math.max(0, Math.min(1, (x - from) / (to - from)));
/** the gap between days, in px, where the layout leaves `full` px */
const dayGapPx = (full: number) => Math.min(full, DAY_HAIR + Math.max(0, full - 4) * 1.2);
/** the gap between hours, in px, where an hour has w px */
const hourGapPx = (w: number) => Math.min(6, Math.max(0, w - 6) * 0.1);

/**
 * The finest grain of a table: rows per cell of every day of its span, ranked among all of
 * them. A day is drawn as one small picture, a pixel per cell: its 24 hours as 4 × 6 blocks, every hour a block of
 * its finer cells (an hour-only table: one pixel). The gaps between hours are drawn over it (hourGaps).
 */
interface Grain {
  g: GrainCells;
  step: number;
  c: number; // cells across an hour block
  r: number; // and down
  slots: number; // cells a day
  first: number; // UTC ms of the first day (calendar arithmetic, not an instant)
  rank: (x: number) => number;
  /** the rank as coloured: calm near the median */
  tone: (x: number) => number;
  /** every day's picture, in one image (a canvas per day and table is thousands of them) */
  atlas: HTMLCanvasElement;
  across: number; // pictures in a row of it
  complete: Uint8Array; // per day: 1 when it is one of the table's complete days
  /** its gaps are in the pictures from the start, its spikes once `markGrain` has set the multiple */
  odd: OddCells;
  hourly: HourPics;
  /** what is usual for one of its cells, by the reference */
  usual: UsualAt;
}
const dayNum = (k: string) => {
  const [y, m, d] = parseDay(k);
  return Date.UTC(y, m, d) / 864e5;
};
function makeGrain(g: GrainCells, td: TableDays, against: Ref): Grain {
  const [c, r] = g.step === 60 ? [1, 1] : FINE_GRID[g.step];
  const rank = ranker(g.n);
  const tone = calmRanker(g.n, rank);
  const first = dayNum(g.first);
  const keys = Array.from({ length: g.days }, (_, i) => new Date((first + i) * 864e5).toISOString().slice(0, 10));
  const complete = Uint8Array.from(keys, (k) => (td.idx.has(k) ? 1 : 0));
  const rows = td.c.tracks[ROWS_TRACK];
  const dayGap = (d: number) => {
    const i = td.idx.get(keys[d])!;
    return rows.n[i] === 0 && rows.median[i] >= td.c.rule.gap_baseline;
  };
  const exists = (d: number, h: number) => {
    const [y, m, dd] = parseDay(keys[d]);
    return hourKey(localToUtc(y, m, dd, h, 0, td.c.tz), td.c.tz) === `${keys[d]} ${pad2(h)}`;
  };
  const inWin = (d: number) => {
    const i = td.idx.get(keys[d]);
    return against.kind === "win" && i !== undefined && td.c.starts[i] >= against.win[0] && td.c.ends[i] <= against.win[1];
  };
  const usual = usualAtRef(against, inWin);
  const odd = oddCells(g.n, g.step, complete, dayGap, exists, usual);
  const { w, h } = picSize({ c, r });
  const across = Math.max(1, Math.ceil(Math.sqrt((g.days * h) / w))); // about square: far below any canvas limit
  const atlas = document.createElement("canvas");
  atlas.width = across * w;
  atlas.height = Math.max(1, Math.ceil(g.days / across)) * h;
  const ctx = atlas.getContext("2d")!;
  const img = ctx.createImageData(atlas.width, atlas.height);
  const px = new Uint32Array(img.data.buffer);
  const colours = new Map<number, number>(); // value → pixel: there are few distinct values
  const colour = (n: number) => {
    let p = colours.get(n);
    if (p === undefined) colours.set(n, (p = emberPixel(tone(n))));
    return p;
  };
  const per = 60 / g.step; // cells an hour
  for (let d = 0, k = 0; d < g.days; d++) {
    const at = Math.floor(d / across) * h * atlas.width + (d % across) * w;
    for (let hr = 0; hr < 24; hr++) {
      const o = at + Math.floor(hr / 4) * r * atlas.width + (hr % 4) * c;
      for (let j = 0; j < per; j++, k++) {
        px[o + Math.floor(j / c) * atlas.width + (j % c)] = odd.cells[k] ? ODD_PIXEL[odd.cells[k]] : colour(g.n[k]);
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  const hourly = hourPics(first, Float32Array.from(odd.hourly, calmRanker(odd.hourly, ranker(odd.hourly))), (at) => oddHour({ odd, step: g.step }, at));
  return { g, step: g.step, c, r, slots: (24 * 60) / g.step, first, rank, tone, atlas, across, complete, odd, hourly, usual };
}
/** Marks the grain's spikes for a multiple, and paints only the hours that changed into its pictures. */
function markGrain(gr: Grain, multiple: number) {
  if (gr.odd.multiple === multiple) return;
  const changed = gr.odd.mark(multiple);
  gr.hourly.paint(); // an hour can turn odd without a cell that changes
  if (!changed.length) return;
  const ctx = gr.atlas.getContext("2d")!;
  const block = ctx.createImageData(gr.c, gr.r);
  const px = new Uint32Array(block.data.buffer);
  const { w, h } = picSize(gr);
  const per = 60 / gr.step;
  for (const at of changed) {
    for (let j = 0; j < per; j++) {
      const k = at * per + j;
      px[j] = gr.odd.cells[k] ? ODD_PIXEL[gr.odd.cells[k]] : emberPixel(gr.tone(gr.g.n[k])); // cells run across the block, row by row, as its pixels do
    }
    const d = Math.floor(at / 24);
    const hr = at % 24;
    ctx.putImageData(block, (d % gr.across) * w + (hr % 4) * gr.c, Math.floor(d / gr.across) * h + Math.floor(hr / 4) * gr.r);
  }
}
/** Days at one pixel an hour (4 × 6): a table's, where its finer cells would be noise. */
interface HourPics {
  first: number; // day number of the first day
  days: number;
  across: number;
  atlas: HTMLCanvasElement;
  /** place on the ramp, 0…1, per day · 24 + hour; NaN: no data */
  u: Float32Array;
  /** paints every hour again, for the odd hours as they are now */
  paint: () => void;
}
function hourPics(first: number, u: Float32Array, odd: (at: number) => number): HourPics {
  const days = u.length / 24;
  const across = Math.max(1, Math.ceil(Math.sqrt((days * 6) / 4)));
  const atlas = document.createElement("canvas");
  atlas.width = across * 4;
  atlas.height = Math.max(1, Math.ceil(days / across)) * 6;
  const ctx = atlas.getContext("2d")!;
  const img = ctx.createImageData(atlas.width, atlas.height);
  const px = new Uint32Array(img.data.buffer);
  const paint = () => {
    for (let at = 0; at < u.length; at++) {
      const d = Math.floor(at / 24);
      const h = at % 24;
      const o = odd(at);
      px[(Math.floor(d / across) * 6 + Math.floor(h / 4)) * atlas.width + (d % across) * 4 + (h % 4)] = o ? ODD_PIXEL[o] : Number.isNaN(u[at]) ? 0 : emberPixel(u[at]);
    }
    ctx.putImageData(img, 0, 0);
  };
  paint();
  return { first, days, across, atlas, u, paint };
}
/** what is odd about hour `at` of a grain, as in OddCells.cells */
function oddHour({ odd, step }: { odd: OddCells; step: number }, at: number): number {
  const o = odd.hours.get(at);
  if (o) return o.kind === "gap" ? 2 : 1;
  return odd.cells[(at * 60) / step] === 2 ? 2 : 0; // an hour of a day without any rows
}
/** draws a day of them; false: it has none */
function drawHours(ctx: CanvasRenderingContext2D, p: HourPics, k: string, s: Box): boolean {
  const i = dayNum(k) - p.first;
  if (i < 0 || i >= p.days || Number.isNaN(p.u[i * 24])) return false;
  ctx.imageSmoothingEnabled = s.w < 4;
  ctx.drawImage(p.atlas, (i % p.across) * 4, Math.floor(i / p.across) * 6, 4, 6, s.x, s.y, s.w, s.h);
  ctx.fillStyle = "#0d0f15";
  hourGaps(ctx, s);
  return true;
}
/** index of the day in the grain, or -1 */
const grainDay = (gr: Grain, k: string) => {
  const i = dayNum(k) - gr.first;
  return i >= 0 && i < gr.g.days ? i : -1;
};
const picSize = (gr: { c: number; r: number }) => ({ w: 4 * gr.c, h: 6 * gr.r });
/** hour h of a day cell (4 columns × 6 rows), where 1 unit of the day's box is k px */
function hourBox(b: Box, h: number, k = 1): Box {
  const w = b.w / 4;
  const hh = b.h / 6;
  const g = hourGapPx(w * k) / k;
  return { x: b.x + (h % 4) * w + g / 2, y: b.y + Math.floor(h / 4) * hh + g / 2, w: w - g, h: hh - g };
}
/** the gaps between the hours, over a day's picture */
function hourGaps(ctx: CanvasRenderingContext2D, s: Box) {
  const g = hourGapPx(s.w / 4);
  if (g <= 0) return;
  for (let i = 1; i < 4; i++) ctx.fillRect(s.x + (i * s.w) / 4 - g / 2, s.y, g, s.h);
  for (let i = 1; i < 6; i++) ctx.fillRect(s.x, s.y + (i * s.h) / 6 - g / 2, s.w, g);
}
/** where the day's picture sits in the atlas */
function grainPic(gr: Grain, k: string): { x: number; y: number; w: number; h: number } | null {
  const i = grainDay(gr, k);
  if (i < 0) return null;
  const { w, h } = picSize(gr);
  return { x: (i % gr.across) * w, y: Math.floor(i / gr.across) * h, w, h };
}

const DAY_MULTIPLE_KEY = "silverhand.counts.dayMultiple";
const HOUR_MULTIPLE_KEY = "silverhand.counts.hourMultiple";
/** A spike multiple, remembered in the browser. Moving its slider is a transition: the thumb never waits for the canvas. */
function useMultiple(key: string, initial: number): [number, (m: number) => void] {
  const [m, set] = useState(() => {
    const kept = Number(localStorage.getItem(key));
    return MULTIPLES.includes(kept) ? kept : initial;
  });
  return [
    m,
    (to) => {
      localStorage.setItem(key, String(to));
      startTransition(() => set(to));
    },
  ];
}

interface MonthBox {
  y: number;
  m: number;
  x: number;
  top: number; // top of the day grid (the label sits above)
}

/** The line between the tiles of suspicious dates and the calendar. */
interface Break {
  y: number;
  x0: number;
  x1: number;
}

/** The dates of a strip that have no tile of their own. */
interface More {
  n: number;
  b: Box;
}

interface DayBox {
  key: string;
  /** null: a suspicious date outside the calendar, drawn as a tile */
  month: MonthBox | null;
  /** a suspicious date without a tile of its own: its box is the "+n more" tile */
  folded?: boolean;
  b: Box; // world
  start: number; // UTC ms
  end: number;
  inData: boolean;
}

/**
 * Months laid out to fill the view. Days before or after them with rows far outside their table's span (placeholder
 * timestamps such as 1970-01-01 or 1900-01-01) are not part of the calendar: each is one tile, in a strip just above
 * (or below) it, behind a dashed line. Where they don't all fit, the dates with the most rows have one.
 */
function layout(plan: CalendarPlan, aspect: number): { months: MonthBox[]; days: DayBox[]; years: { y: number; x: number; top: number }[]; breaks: Break[]; more: More[]; bounds: Box } {
  const first = parseDay(dayOf(plan.start, plan.tz));
  const last = parseDay(dayOf(plan.end, plan.tz));
  const firstKey = dayOf(plan.start, plan.tz);
  const lastKey = dayOf(plan.end, plan.tz);
  const list: [number, number][] = [];
  for (let y = first[0], m = first[1]; y < last[0] || (y === last[0] && m <= last[1]); m === 11 ? (y++, (m = 0)) : m++) list.push([y, m]);
  const months: MonthBox[] = [];
  const years: { y: number; x: number; top: number }[] = [];
  const bestCols = (n: number, w: number, h: number) => {
    let best = 1;
    let err = Infinity;
    for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c);
      const e = Math.abs(Math.log((c * w) / (r * h) / aspect));
      if (e < err) {
        err = e;
        best = c;
      }
    }
    return best;
  };
  if (plan.top === "month") {
    const cols = bestCols(list.length, MW + MGAP, MH + HEAD + MGAP);
    list.forEach(([y, m], i) => months.push({ y, m, x: (i % cols) * (MW + MGAP), top: Math.floor(i / cols) * (MH + HEAD + MGAP) + HEAD }));
  } else {
    const ys = [...new Set(list.map(([y]) => y))];
    const YW = 4 * MW + 3 * MGAP;
    const YH = YHEAD + 3 * (MH + HEAD) + 2 * MGAP;
    const cols = bestCols(ys.length, YW + YGAP, YH + YGAP);
    ys.forEach((y, i) => {
      const x0 = (i % cols) * (YW + YGAP);
      const y0 = Math.floor(i / cols) * (YH + YGAP);
      years.push({ y, x: x0, top: y0 });
      list.filter(([yy]) => yy === y).forEach(([, m]) => months.push({ y, m, x: x0 + (m % 4) * (MW + MGAP), top: y0 + YHEAD + Math.floor(m / 4) * (MH + HEAD + MGAP) + HEAD }));
    });
  }
  // suspicious dates: a strip of tiles before the calendar and one after it
  const strays = new Map<string, number>();
  for (const c of plan.strays ?? []) {
    const k = dayOf(c.start, plan.tz);
    strays.set(k, (strays.get(k) ?? 0) + c.n);
  }
  const breaks: Break[] = [];
  const more: More[] = [];
  const tiles: DayBox[] = [];
  const x0 = Math.min(...months.map((m) => m.x));
  const x1 = Math.max(...months.map((m) => m.x)) + MW;
  const topEdge = Math.min(...months.map((m) => m.top)) - HEAD - (plan.top === "year" ? YHEAD : 0);
  const bottomEdge = Math.max(...months.map((m) => m.top)) + MH;
  // a share of the calendar's width, so that they can be read with the whole calendar in view
  const tw = Math.max(MW, (x1 - x0) / 5);
  const th = tw * 0.42;
  const fits = Math.max(2, Math.floor((x1 - x0 + MGAP) / (tw + MGAP)));
  const strip = (keys: string[], top: number, fits: number) => {
    const at = (i: number): Box => ({ x: x0 + i * (tw + MGAP), y: top, w: tw, h: th });
    // "No date" always has its tile, and the first one
    const rank = (k: string) => (k === NO_DATE ? Infinity : strays.get(k)!);
    const most = [...keys].sort((a, b) => rank(b) - rank(a));
    const own = keys.length > fits ? keys.filter((k) => most.indexOf(k) < fits - 1) : keys;
    const rest = keys.filter((k) => !own.includes(k));
    const tile = (key: string, b: Box, folded?: boolean) => {
      if (key === NO_DATE) {
        tiles.push({ key, month: null, b, start: NaN, end: NaN, inData: true }); // at no time: overlaps nothing
        return;
      }
      const [y, m, d] = parseDay(key);
      tiles.push({ key, month: null, folded, b, start: localToUtc(y, m, d, 0, 0, plan.tz), end: localToUtc(y, m, d + 1, 0, 0, plan.tz), inData: true });
    };
    own.forEach((k, i) => tile(k, at(i)));
    rest.forEach((k) => tile(k, at(own.length), true));
    if (rest.length) more.push({ n: rest.length, b: at(own.length) });
  };
  const before = [...strays.keys()].filter((k) => k < firstKey).sort();
  if (plan.undated?.length) before.unshift(NO_DATE);
  const after = [...strays.keys()].filter((k) => k > lastKey).sort();
  if (before.length) {
    strip(before, topEdge - BREAK - th, Math.max(2, fits - 1)); // the top right corner is where the view's name floats
    breaks.push({ y: topEdge - BREAK / 2, x0, x1 });
  }
  if (after.length) {
    strip(after, bottomEdge + BREAK, fits);
    breaks.push({ y: bottomEdge + BREAK / 2, x0, x1 });
  }
  const days: DayBox[] = [];
  for (const mb of months) {
    const off = weekday(mb.y, mb.m, 1);
    for (let d = 1; d <= daysIn(mb.y, mb.m); d++) {
      const i = d - 1 + off;
      const key = dayKey(mb.y, mb.m, d);
      days.push({
        key,
        month: mb,
        b: { x: mb.x + (i % 7) * (D + G), y: mb.top + Math.floor(i / 7) * (D + G), w: D, h: D },
        start: localToUtc(mb.y, mb.m, d, 0, 0, plan.tz),
        end: localToUtc(mb.y, mb.m, d + 1, 0, 0, plan.tz),
        inData: key >= firstKey && key <= lastKey,
      });
    }
  }
  const xEnd = Math.max(x1, ...tiles.map((t) => t.b.x + t.b.w));
  const y0 = Math.min(topEdge, ...tiles.map((t) => t.b.y));
  const y1 = Math.max(bottomEdge, ...tiles.map((t) => t.b.y + t.b.h));
  return { months, days: [...days, ...tiles], years, breaks, more, bounds: { x: x0, y: y0, w: xEnd - x0, h: y1 - y0 } };
}

function fineBox(b: Box, j: number, step: number): Box {
  const [c, r] = FINE_GRID[step];
  const w = b.w / c;
  const h = b.h / r;
  return { x: b.x + (j % c) * w, y: b.y + Math.floor(j / c) * h, w, h };
}

// ------------------------------------------------------------------ data per table
interface TableDays {
  c: Counts;
  idx: Map<string, number>; // day key → index
  keys: string[]; // index → day key
  strays: Map<string, number>; // day key → rows outside the table's span (placeholder timestamps); NO_DATE → rows without a time
}

interface TableHours {
  c: Counts;
  keys: string[]; // index → "YYYY-MM-DD HH"
  idx: Map<string, number>; // "YYYY-MM-DD HH" → index
}

/** What a tile outside the calendar stands for, in a few words. */
const farName = (d: DayBox): string => (d.key === NO_DATE ? "time is empty" : (defaultDate(d) ?? "far from the rest"));

/** A day of stray rows: nothing is usual there, so it has a row count and no multiple. */
const strayVal = (n: number) => ({ n, med: NaN, v: null });

/** The box to fly to for a day: its month, or its tile with some room around it. */
const around = (d: DayBox): Box =>
  d.month ? { x: d.month.x - D, y: d.month.top - HEAD, w: MW + 2 * D, h: MH + HEAD + D } : { x: d.b.x - d.b.w / 2, y: d.b.y - d.b.h / 2, w: d.b.w * 2, h: d.b.h * 2 };

/** A cell the view shows: a day, a table inside a day ("All tables"), an hour, or a finer cell. */
interface Node {
  kind: "day" | "table" | "hour" | "fine";
  d: DayBox;
  /** the table whose rows the cell counts (absent: a whole day of "All tables") */
  t?: string;
  b: Box; // world
  s: Box; // screen
  hour?: number;
  slot?: number;
  step?: number;
  /** its children are drawn inside it */
  open?: boolean;
}

interface Props {
  catalog: Catalog;
  /** focus: one table fills each day; null: every table nested in each day */
  table: string | null;
  day: string | null;
  /** with every table shown: the table picked inside the selected day */
  pick: string | null;
}

export function DailyCounts({ catalog: cat, table: tableUrl, day, pick: pickUrl, win, seg, split, against, span, onSpan }: Props & SharedProps) {
  // The table split by a column, or kept to a segment: each part is a lane, drawn as a table of its own, under a key
  // of its own (laneKey). The page works on lanes; only where it asks the server, writes the URL or names a cell does
  // a lane become its table and segment again. A split table in focus fills every day with its parts, as "All tables"
  // does with tables.
  const segTable = tableUrl ?? pickUrl;
  const splits = useSplits(segTable);
  const splitCol = split ? (splits.find((c) => c.column === split) ?? null) : null;
  const segKey = seg ? fmtSeg(seg) : "";
  const lanes = useMemo<Lane[]>(() => (segTable && (splitCol || seg) ? lanesOf(segTable, splitCol, seg) : []), [segTable, splitCol, segKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const laneBy = useMemo(() => new Map(lanes.map((l) => [l.key, l])), [lanes]);
  const splitFocus = !!tableUrl && lanes.length > 1;
  /** the table a lane counts the rows of */
  const baseOf = (t: string) => laneBy.get(t)?.table ?? t;
  /** a lane's name in a cell, a list or a tip */
  const labelOf = (t: string) => {
    const l = laneBy.get(t);
    return l ? (splitFocus ? l.label : laneName(l)) : t;
  };
  const whereOf = (t: string) => {
    const l = laneBy.get(t);
    return l ? laneWhere(cat.tables.find((x) => x.name === l.table), l.seg) : undefined;
  };
  const selLane = segTable && lanes.length ? (laneOf(lanes, seg)?.key ?? null) : segTable;
  const table = tableUrl && !splitFocus ? selLane : null;
  const pick = splitFocus || pickUrl ? selLane : null;
  /** the tables the page draws: the split or kept table replaced by its lanes */
  const catalog = useMemo(() => {
    const info = cat.tables.find((t) => t.name === segTable);
    if (!lanes.length || !info) return cat;
    const own = lanes.map((l) => ({ ...info, name: l.key }));
    return { ...cat, tables: splitFocus ? own : cat.tables.flatMap((t) => (t.name === segTable ? own : [t])) };
  }, [cat, lanes, splitFocus, segTable]);
  /** A link of this page: lanes become their table and segment; a split table in focus stays in focus. */
  const go = (o: Parameters<typeof countsHash>[0]): string => {
    const lt = o.table ? laneBy.get(o.table) : undefined;
    const lp = o.pick ? laneBy.get(o.pick) : undefined;
    const l = lp ?? lt;
    const sg = o.seg !== undefined ? o.seg : l ? l.seg : undefined;
    if (splitFocus) return countsHash({ ...o, table: tableUrl, pick: null, seg: sg });
    return countsHash({ ...o, table: lt ? lt.table : o.table, pick: lp ? lp.table : o.pick, seg: sg });
  };
  const [plan0, setPlan] = useState<CalendarPlan | null>(null);
  /** the calendar's plan, with each lane's levels those of its table */
  const plan = useMemo(
    () => (plan0 && lanes.length ? { ...plan0, tables: { ...plan0.tables, ...Object.fromEntries(lanes.map((l) => [l.key, plan0.tables[l.table]])) } } : plan0),
    [plan0, lanes],
  );
  const [allDays, setDays] = useState<Record<string, TableDays>>({});
  const asked = useRef(new Set<string>()); // the lanes whose days are loaded or loading
  const againstKey = fmtRef(against) ?? "";
  /** the days of the lanes drawn, against the reference */
  const days = useMemo(
    () => Object.fromEntries(catalog.tables.filter((t) => allDays[t.name]).map((t) => [t.name, { ...allDays[t.name], c: rebase(allDays[t.name].c, against, allDays[t.name].keys, 1) }])),
    [allDays, catalog, againstKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const hours = useRef(new Map<string, TableHours | "loading">());
  const fine = useRef(new Map<string, FineCells | "loading">());
  const [tick, setTick] = useState(0); // data in the refs above arrived: draw again
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null); // the hovered cell's outline, so that hovering does not redraw everything
  const { list: proposals } = useProposals();
  const marks = useRef<Mark[]>([]); // the GitHub marks drawn, for clicks
  const [card, setCard] = useState<Card | null>(null); // a clicked mark's proposals, read before leaving for GitHub
  const [cam, setCam] = useState<Camera | null>(null);
  const [hover, setHover] = useState<{ n: Node; x: number; y: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [settings, setSettings] = useState(false);
  /** Ctrl+drag: the cell it started on and the one under the pointer */
  const [sweep, setSweep] = useState<{ from: Node; to: Node } | null>(null);
  const [panelMin, setPanelMin] = useState(false);
  /** the grain drawn inside every day from the first view: the table's finest; the zoom decides when its cells show */
  const stepFor = (t: string): number | null => {
    const steps = plan?.tables[t]?.steps ?? [];
    return steps[steps.length - 1] ?? null;
  };
  /** how many times usual makes a spike: of a day, and of an hour */
  const [dayMultiple, setDayMultiple] = useMultiple(DAY_MULTIPLE_KEY, DAY_MULTIPLE);
  const [hourMultiple, setHourMultiple] = useMultiple(HOUR_MULTIPLE_KEY, HOUR_MULTIPLE);
  /** per table its count events for that multiple, in order and by day (runs of one kind never overlap) */
  const events = useMemo(
    () =>
      new Map(
        Object.entries(days).map(([t, td]) => {
          const list = rowEvents(td.c, dayMultiple);
          const byDay = new Map<string, CountEvent>();
          for (const e of list) for (let i = e.i0; i <= e.i1; i++) byDay.set(td.keys[i], e);
          return [t, { list, byDay }] as const;
        }),
      ),
    [days, dayMultiple],
  );
  const grains = useRef(new Map<string, Grain | "loading">()); // by "table|step|reference"
  const rawGrains = useRef(new Map<string, Promise<GrainCells>>()); // by "table|step": the cells, whatever the reference
  const making = useRef<Promise<void>>(Promise.resolve());
  const grainOf = (t: string): Grain | null => {
    const step = stepFor(t);
    const g = step ? grains.current.get(`${t}|${step}|${againstKey}`) : undefined;
    return g && g !== "loading" ? g : null;
  };
  /** "All tables": a table too small for its finer cells is drawn at its hours */
  const atHours = (gr: Grain, w: number) => !table && gr.step < 60 && w / (4 * gr.c) < CELL_MIN;
  /** "All tables": how far the hours of a table's cell of this width are in, 0…1 */
  const hoursIn = (w: number) => ramp(w, HOURS_FROM, HOURS_TO);
  const tz = plan?.tz ?? "UTC";
  const tables = useMemo(() => [...catalog.tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [catalog]);
  // "All tables": rows per database inside a day, tables in catalog order, every row as wide as the day. A table
  // without a row in the whole calendar (a reference table, or one with suspicious dates only) has no place there.
  const grid = useMemo(() => {
    const has = (t: string) => {
      const td = days[t];
      return !td || !plan || !!td.c.tracks[ROWS_TRACK]?.n.some((n, i) => n > 0 && td.c.ends[i] > plan.start && td.c.starts[i] < plan.end);
    };
    const placed = tables.filter((t) => has(t.name));
    const dbs = [...new Set(placed.map((t) => t.database ?? "default"))];
    // long rows wrap, so that the cells are not slices
    const most = Math.ceil(Math.sqrt(placed.length));
    const rows = dbs.flatMap((db) => {
      const own = placed.filter((t) => (t.database ?? "default") === db).map((t) => t.name);
      const lines = Math.ceil(own.length / most);
      const per = Math.ceil(own.length / lines);
      return Array.from({ length: lines }, (_, i) => own.slice(i * per, (i + 1) * per));
    });
    return { rows, rest: tables.filter((t) => !placed.includes(t)).map((t) => t.name) };
  }, [tables, days, plan]);

  useEffect(() => {
    asked.current = new Set();
    setDays({});
    api.calendar().then(setPlan).catch((e) => setErr(String(e.message ?? e)));
  }, [cat]);
  useEffect(() => {
    const want = catalog.tables.filter((t) => !asked.current.has(t.name));
    if (!want.length) return;
    for (const t of want) asked.current.add(t.name);
    Promise.all(
      want.map((t) =>
        api.counts(baseOf(t.name), "day", whereOf(t.name)).then((c) => {
          const idx = new Map<string, number>();
          const keys = c.starts.map((s) => dayOf(s, c.tz));
          keys.forEach((k, i) => idx.set(k, i));
          const strays = new Map(c.strays.map((x) => [dayOf(x.start, c.tz), x.n]));
          if (c.undated) strays.set(NO_DATE, c.undated);
          return [t.name, { c, idx, keys, strays }] as const;
        }),
      ),
    )
      .then((r) => setDays((d) => ({ ...d, ...Object.fromEntries(r) })))
      .catch((e) => setErr(String(e.message ?? e)));
  }, [catalog]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!plan || !Object.keys(days).length) return;
    for (const t of catalog.tables) {
      const step = stepFor(t.name);
      const key = `${t.name}|${step}|${againstKey}`;
      if (!step || grains.current.has(key) || !days[t.name]) continue;
      grains.current.set(key, "loading");
      const raw = `${t.name}|${step}`;
      if (!rawGrains.current.has(raw)) rawGrains.current.set(raw, api.countsGrain(baseOf(t.name), step, whereOf(t.name)));
      const td = days[t.name];
      const ag = against;
      rawGrains.current
        .get(raw)!
        .then((g) => {
          // one picture at a time, with room for the browser in between: they tend to arrive together
          const made = making.current.then(() => new Promise<void>((done) => setTimeout(done))).then(() => void grains.current.set(key, makeGrain(g, td, ag)));
          making.current = made.catch(() => {});
          return made;
        })
        .catch(() => (grains.current.delete(key), rawGrains.current.delete(raw)))
        .finally(() => setTick((x) => x + 1));
    }
  }, [plan, catalog, days]); // eslint-disable-line react-hooks/exhaustive-deps

  const L = useMemo(() => (plan0 ? layout(plan0, size.w && size.h ? size.w / size.h : 2) : null), [plan0, size.w > 0 && size.h > 0 ? Math.round((size.w / size.h) * 4) : 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const dayByKey = useMemo(() => new Map((L?.days ?? []).map((d) => [d.key, d])), [L]);

  // first view: the whole span; a link to a day flies there. The calendar can't be dragged out of
  // view: zoomed out it stays centred, zoomed in its edges stop at the canvas's edges.
  const PAD = 16;
  // the floating panel covers the left of the canvas: the calendar fits into the rest
  const padL = !panelMin && size.w > 900 ? 372 : 0;
  const bound = (c: Camera): Camera => (L && size.w ? clampCam(c, L.bounds, { x: PAD + padL, y: PAD + RULE_T, w: size.w - 2 * PAD - padL - RULE_R, h: size.h - 2 * PAD - RULE_T }, size.w, size.h) : c);
  /** the whole span, in the part of the canvas the panel and the rulers leave free */
  const whole = (): Camera => {
    const c = fit(L!.bounds, size.w - padL - RULE_R, size.h - RULE_T);
    return { ...c, cx: c.cx - (padL - RULE_R) / 2 / c.s, cy: c.cy - RULE_T / 2 / c.s };
  };
  /** the view was moved by hand: a span asked for by a link no longer applies */
  const touched = useRef(false);
  const spanFor = useRef<typeof L>(null); // the layout the span was fitted in: a new one (the canvas's shape changed) is fitted again
  useEffect(() => {
    if (!L || !size.w) return;
    // a header link asks for the time that was in view on the page before: the days it covers, if any are in the calendar
    const inSpan = span && !touched.current ? L.days.filter((d) => d.month && !d.folded && d.start < span[1] - 3_600_000 && d.end > span[0] + 3_600_000) : [];
    if (inSpan.length && spanFor.current !== L) {
      spanFor.current = L;
      const x0 = Math.min(...inSpan.map((d) => d.b.x));
      const y0 = Math.min(...inSpan.map((d) => d.b.y));
      const x1 = Math.max(...inSpan.map((d) => d.b.x + d.b.w));
      const y1 = Math.max(...inSpan.map((d) => d.b.y + d.b.h));
      const c = fit({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, size.w - padL, size.h, 0.92);
      // the flight to the selection below still comes when its day is too small to read in the span
      setCam(bound({ ...c, s: Math.max(c.s, whole().s), cx: c.cx - padL / 2 / c.s }));
      return;
    }
    if (!cam) setCam(whole());
  }, [L, size, cam]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setCam((c) => (c ? bound(c) : c)), [L, size.w, size.h, padL]); // eslint-disable-line react-hooks/exhaustive-deps
  const flown = useRef<string | null>(null);
  const flight = useRef<(() => void) | null>(null);
  useEffect(() => () => flight.current?.(), []);
  const daySection = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!L || !cam || !size.w) return;
    const k = day ? `d:${day}` : null;
    if (!k || flown.current === k) return;
    const d = dayByKey.get(day ?? "");
    if (!d) return; // not laid out yet: try again once it is
    flown.current = k;
    // the day's section sits below the page's notes: bring it into view
    requestAnimationFrame(() => daySection.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    if ((d.month ? cam.s * D > 40 : cam.s * d.b.w > TILE_READ) && Math.abs((d.b.x - cam.cx) * cam.s) < size.w / 2 && Math.abs((d.b.y - cam.cy) * cam.s) < size.h / 2) return; // already in view
    // not the effect's cleanup: the camera changes every frame of the flight, which re-runs this effect
    flight.current?.();
    touched.current = true; // the span asked for by a link gave way to the selection
    flight.current = fly(cam, bound(fit(around(d), size.w, size.h, 0.8)), setCam, 550);
  }, [L, cam, size, day, table, tz, dayByKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- values
  const dayVal = (t: string, k: string): { n: number; med: number; v: number | null } | null => {
    const td = days[t];
    const i = td?.idx.get(k);
    if (td === undefined) return null;
    if (i === undefined) return td.strays.has(k) ? strayVal(td.strays.get(k)!) : null;
    const r = td.c.tracks[ROWS_TRACK];
    return { n: r.n[i], med: r.median[i], v: r.value[i] };
  };
  /** rows of the table that day are far outside its span: a suspicious date, not a busy day */
  const isStray = (t: string, k: string) => !!days[t]?.strays.has(k) && !days[t].idx.has(k);
  const worst = (k: string): { t: string; v: number } | null => {
    let best: { t: string; v: number } | null = null;
    for (const t of tables) {
      const x = dayVal(t.name, k);
      if (x?.v == null) continue;
      if (!best || Math.abs(x.v) > Math.abs(best.v)) best = { t: t.name, v: x.v };
    }
    return best;
  };
  const stepsOf = (t: string) => plan?.tables[t]?.steps ?? [];
  /** the finest step of a table whose cells are still ≥ 9 px in an hour cell this wide */
  const fineStep = (t: string, hourPx: number) => {
    let s: number | null = null;
    for (const x of stepsOf(t)) if (x < 60 && hourPx / FINE_GRID[x][0] >= 9) s = x;
    return s;
  };
  const fineKey = (t: string, k: string, s: number) => `${t}|${k}|${s}`;
  /** a table's hours against the reference, worked out once per reference */
  const rebasedHours = useMemo(() => new WeakMap<TableHours, TableHours>(), [againstKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const hourData = (t: string): TableHours | null => {
    const h = hours.current.get(t);
    if (!h || h === "loading") return null;
    let r = rebasedHours.get(h);
    if (!r) rebasedHours.set(h, (r = { ...h, c: rebase(h.c, against, h.keys, 24) }));
    return r;
  };
  /** the cell's value: rows ÷ usual (log10), null = no rows where none are expected, undefined = no data */
  const value = (n: Node): { n: number; med: number; v: number | null } | null | undefined => {
    const gr = n.t && (n.kind === "hour" || n.kind === "fine") ? grainOf(n.t) : null;
    if (gr) {
      const di = grainDay(gr, n.d.key);
      if (di < 0) return undefined;
      const per = 60 / gr.step;
      const at = di * gr.slots + n.hour! * per;
      let k = 0;
      if (n.kind === "fine") k = gr.g.n[at + n.slot!];
      else for (let j = 0; j < per; j++) k += gr.g.n[at + j];
      return { n: k, med: NaN, v: null };
    }
    if (n.kind === "day" && !n.t) {
      const w = worst(n.d.key);
      return w ? { n: NaN, med: NaN, v: w.v } : null;
    }
    const t = n.t!;
    if (n.kind === "day" || n.kind === "table") return dayVal(t, n.d.key);
    if (n.kind === "hour") {
      const th = hourData(t);
      const i = th?.idx.get(`${n.d.key} ${pad2(n.hour!)}`);
      if (!th || i === undefined) return undefined;
      const r = th.c.tracks[ROWS_TRACK];
      return { n: r.n[i], med: r.median[i], v: r.value[i] };
    }
    const fc = fine.current.get(fineKey(t, n.d.key, n.step!));
    if (!fc || fc === "loading") return undefined;
    const i = n.hour! * (60 / n.step!) + n.slot!;
    return { n: fc.n[i], med: fc.median[i], v: fc.value[i] };
  };

  // ---------------------------------------------------------------- ranks
  // Each table's cells are ranked against that table's cells of the same level: days among its days, hours among
  // its hours, finer cells (as rows per hour) among its hours.
  const dayRank = useMemo(() => new Map(Object.entries(days).map(([t, td]) => [t, ranker(td.c.tracks[ROWS_TRACK]?.n ?? [])])), [days]);
  // What colours a table's day: its rank, pulled to the middle of the ramp where the day is hardly off the median.
  const dayTone = useMemo(() => new Map(Object.entries(days).map(([t, td]) => [t, calmRanker(td.c.tracks[ROWS_TRACK]?.n ?? [], dayRank.get(t)!)])), [days, dayRank]);
  const hourRanks = useRef(new WeakMap<TableHours, (x: number) => number>());
  const hourRank = (th: TableHours) => {
    let r = hourRanks.current.get(th);
    if (!r) hourRanks.current.set(th, (r = ranker(th.c.tracks[ROWS_TRACK]?.n ?? [])));
    return r;
  };
  const hourTones = useRef(new WeakMap<TableHours, (x: number) => number>());
  const hourTone = (th: TableHours) => {
    let r = hourTones.current.get(th);
    if (!r) hourTones.current.set(th, (r = calmRanker(th.c.tracks[ROWS_TRACK]?.n ?? [], hourRank(th))));
    return r;
  };
  /** the cell's rank, 0…1; undefined: no data (yet), or a whole day of "All tables" */
  const rankOf = (n: Node): number | undefined => {
    if (!n.t) return undefined;
    const x = value(n);
    if (!x || isStray(n.t!, n.d.key)) return undefined;
    if (n.kind === "day" || n.kind === "table") return dayRank.get(n.t!)?.(x.n);
    const gr = grainOf(n.t!);
    if (gr) return n.kind === "fine" || gr.step === 60 ? gr.rank(x.n) : undefined; // an hour of finer cells is drawn as its picture
    const th = hourData(n.t!);
    if (!th) return undefined;
    return hourRank(th)(n.kind === "fine" ? x.n * (60 / n.step!) : x.n);
  };
  /** the cell's place on the ramp, 0…1: its rank, calm where a table's cell is near the median of its level */
  const toneOf = (n: Node): number | undefined => {
    const u = rankOf(n);
    if (u === undefined || !n.t) return u;
    if (n.kind === "day" || n.kind === "table") return dayTone.get(n.t)!(value(n)!.n);
    const gr = grainOf(n.t);
    if (gr) return gr.tone(value(n)!.n);
    return hourTone(hourData(n.t)!)(value(n)!.n * (n.kind === "fine" ? 60 / n.step! : 1));
  };

  // ---------------------------------------------------------------- far from usual
  /** What is odd about each table's day: its count event. Stray rows are not: their date is. */
  const oddDays = useMemo(() => {
    const m = new Map<string, Odd>(); // "table|day"
    const put = (k: string, o: Odd) => m.set(k, stronger(m.get(k), o)!);
    for (const [t, td] of Object.entries(days)) {
      const r = td.c.tracks[ROWS_TRACK];
      for (const [k, e] of events.get(t)!.byDay) put(`${t}|${k}`, { kind: e.kind, strength: strengthOf(r.n[td.idx.get(k)!], r.median[td.idx.get(k)!]) });
    }
    return m;
  }, [days, events]);
  /** the day rule's word on a table's whole day: what colours a cell */
  const dayIsOdd = (t: string, k: string): Odd | null => (events.get(t)?.byDay.has(k) ? (oddDays.get(`${t}|${k}`) ?? null) : null);
  /** what is odd about the cell itself */
  const oddAt = (n: Node): Odd | null => {
    if (!n.t) return null;
    if (n.kind === "day" || n.kind === "table") return dayIsOdd(n.t, n.d.key);
    const gr = grainOf(n.t);
    if (gr) {
      const di = grainDay(gr, n.d.key);
      if (di < 0) return null;
      const at = di * gr.slots + (n.hour! * 60) / gr.step;
      if (n.kind === "hour" && gr.step < 60) return gr.odd.hours.get(di * 24 + n.hour!) ?? null;
      const c = gr.odd.cells[at + (n.slot ?? 0)];
      return c ? { kind: c === 2 ? "gap" : "spike", strength: 0 } : null;
    }
    const x = value(n);
    if (!x || !Number.isFinite(x.med)) return null;
    if (n.kind === "hour") return oddOf(x.n, x.med, { ...HOUR_RULE, multiple: hourMultiple });
    const per = 60 / n.step!;
    return oddOf(x.n, x.med, { ...HOUR_RULE, multiple: hourMultiple, min_rows: HOUR_RULE.min_rows / per });
  };
  /** the strongest odd hour of a table's day */
  const oddHours = (t: string, k: string): Odd | null => {
    const gr = grainOf(t);
    const di = gr ? grainDay(gr, k) : -1;
    let best: Odd | null = null;
    if (gr && di >= 0) for (let h = 0; h < 24; h++) best = stronger(best, gr.odd.hours.get(di * 24 + h));
    return best;
  };
  /** The rim of a box: something odd is inside it. Rims nest: the day, the table in it, the hour in that. */
  const rimOf = (n: Node): Odd | null => {
    if (!n.d.inData || (n.kind !== "day" && n.kind !== "table")) return null;
    const k = n.d.key;
    if (!n.t) return tables.reduce<Odd | null>((a, t) => stronger(a, oddDays.get(`${t.name}|${k}`)), null);
    return stronger(oddDays.get(`${n.t}|${k}`), n.s.w >= RIM_HOURS ? oddHours(n.t, k) : null);
  };
  /** The rims of a table's odd hours, inside its own; an hour whose cells are all odd is a block of their colour already. */
  const hourRims = (n: Node): [Box, Odd][] => {
    const gr = n.t ? grainOf(n.t) : null;
    const di = gr ? grainDay(gr, n.d.key) : -1;
    if (!gr || di < 0 || gr.step === 60 || atHours(gr, n.s.w) || n.s.w / 4 < RIM_HOUR) return [];
    const per = 60 / gr.step;
    const out: [Box, Odd][] = [];
    for (let h = 0; h < 24; h++) {
      const o = gr.odd.hours.get(di * 24 + h);
      const at = (di * 24 + h) * per;
      if (o && gr.odd.cells.subarray(at, at + per).includes(0)) out.push([hourBox(n.s, h), o]);
    }
    return out;
  };
  /** rows usual in a cell of the grain, for the tooltip */
  const usualOf = (n: Node): number | null => {
    const gr = n.t && (n.kind === "hour" || n.kind === "fine") ? grainOf(n.t) : null;
    const di = gr ? grainDay(gr, n.d.key) : -1;
    if (!gr || di < 0 || !gr.complete[di]) return null;
    const per = 60 / gr.step;
    if (n.kind === "fine") return gr.usual(gr.g.n, gr.slots, gr.complete, di, n.hour! * per + n.slot!);
    return gr.usual(gr.odd.hourly, 24, gr.complete, di, n.hour!);
  };

  // ---------------------------------------------------------------- the nesting
  const toScreen = (b: Box): Box => (cam && size.w ? { x: (b.x - cam.cx) * cam.s + size.w / 2, y: (b.y - cam.cy) * cam.s + size.h / 2, w: b.w * cam.s, h: b.h * cam.s } : b);
  const onScreen = (s: Box) => s.x + s.w >= 0 && s.y + s.h >= 0 && s.x <= size.w && s.y <= size.h;
  /** A day's box as drawn: zoomed out it grows into the gap around it. */
  const dayBox = (d: DayBox): Box => {
    if (!d.month || !cam) return d.b;
    const e = (G - dayGapPx(G * cam.s) / cam.s) / 2;
    return { x: d.b.x - e, y: d.b.y - e, w: d.b.w + 2 * e, h: d.b.h + 2 * e };
  };
  /** The rows of tables inside a day: the grid, and on the day of its suspicious rows a table that has no place in it. */
  const rowsOf = (d: DayBox): string[][] => {
    const extra = grid.rest.filter((t) => isStray(t, d.key));
    return extra.length ? [...grid.rows, extra] : grid.rows;
  };
  /** The tables' places inside a day's box, where 1 world unit is k px. */
  const tableBoxes = (d: DayBox, b: Box, k: number): [string, Box][] => {
    const rows = rowsOf(d);
    const px = b.w * k;
    const open = ramp(px, 40, 160);
    const p = b.w * TABLE_PAD * open;
    const g = Math.max(b.w * TABLE_GAP * open, Math.min(TABLE_HAIR / k, b.w * TABLE_GAP));
    const h = (b.h - 2 * p - (rows.length - 1) * g) / rows.length;
    return rows.flatMap((row, r) => {
      const w = (b.w - 2 * p - (row.length - 1) * g) / row.length;
      return row.map((t, c): [string, Box] => [t, { x: b.x + p + c * (w + g), y: b.y + p + r * (h + g), w, h }]);
    });
  };
  /**
   * The cells in view, parents before children: day → (every table, when shown) → hour → finer cells. Each
   * level appears only when its cells are big enough on screen, and a table only goes as deep as its own data
   * (the plan's steps). `need` collects data that is not loaded yet.
   */
  const walk = (need?: { hours: Set<string>; fine: [string, string, number][] }): Node[] => {
    const out: Node[] = [];
    if (!L || !cam) return out;
    const inner = (t: string, d: DayBox, b: Box, parent: Node) => {
      if (isStray(t, d.key)) return;
      const s = toScreen(b);
      const gr = grainOf(t);
      if (gr) {
        // the finest grain: hours become cells of their own once they are big enough, finer cells after them
        if (s.w / 4 < GRAIN_HOUR || grainDay(gr, d.key) < 0) return;
        parent.open = true;
        for (let h = 0; h < 24; h++) {
          const hb = hourBox(b, h, cam.s);
          const hs = toScreen(hb);
          if (!onScreen(hs)) continue;
          const hn: Node = { kind: "hour", d, t, b: hb, s: hs, hour: h };
          out.push(hn);
          if (gr.step === 60 || hs.w / gr.c < GRAIN_FINE) continue;
          hn.open = true;
          for (let j = 0; j < 60 / gr.step; j++) {
            const fb = { x: hb.x + (j % gr.c) * (hb.w / gr.c), y: hb.y + Math.floor(j / gr.c) * (hb.h / gr.r), w: hb.w / gr.c, h: hb.h / gr.r };
            const fs = toScreen(fb);
            if (onScreen(fs)) out.push({ kind: "fine", d, t, b: fb, s: fs, hour: h, slot: j, step: gr.step });
          }
        }
        return;
      }
      if (s.w < HOUR_MIN || !stepsOf(t).includes(60)) return;
      const th = hourData(t);
      if (!th) {
        need?.hours.add(t);
        return;
      }
      parent.open = true;
      for (let h = 0; h < 24; h++) {
        const hb = hourBox(b, h, cam.s);
        const hs = toScreen(hb);
        if (!onScreen(hs)) continue;
        const hn: Node = { kind: "hour", d, t, b: hb, s: hs, hour: h };
        out.push(hn);
        const step = hs.w >= FINE_MIN ? fineStep(t, hs.w) : null;
        if (!step) continue;
        const fc = fine.current.get(fineKey(t, d.key, step));
        if (!fc) need?.fine.push([t, d.key, step]);
        if (!fc || fc === "loading") continue;
        hn.open = true;
        for (let j = 0; j < 60 / step; j++) {
          const fb = fineBox(hb, j, step);
          out.push({ kind: "fine", d, t, b: fb, s: toScreen(fb), hour: h, slot: j, step });
        }
      }
    };
    for (const d of L.days) {
      if (d.folded) continue;
      const b = dayBox(d);
      const s = toScreen(b);
      if (!onScreen(s)) continue;
      const dn: Node = { kind: "day", d, t: table ?? undefined, b, s };
      out.push(dn);
      if (!d.inData || !d.month) continue;
      if (table) inner(table, d, b, dn);
      else
        for (const [t, tb] of tableBoxes(d, b, cam.s)) {
          const ts = toScreen(tb);
          if (!onScreen(ts)) continue;
          const tn: Node = { kind: "table", d, t, b: tb, s: ts };
          out.push(tn);
          inner(t, d, tb, tn);
        }
    }
    return out;
  };

  // The cells in view are walked again only when one of these changes; the picture is drawn again for a new
  // view, or when what marks its cells changes. Neither for the hovered cell.
  const view = useMemo(() => {
    const need = { hours: new Set<string>(), fine: [] as [string, string, number][] };
    return { nodes: walk(need), need };
  }, [L, cam, size, plan, days, tables, table, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  // the labels' web font may arrive after the first picture
  useEffect(() => {
    const on = () => setTick((x) => x + 1);
    document.fonts.addEventListener("loadingdone", on);
    return () => document.fonts.removeEventListener("loadingdone", on);
  }, []);

  // ---------------------------------------------------------------- draw
  /** The short name of a cell, written inside it once it has room. */
  const cellName = (n: Node, long: boolean): string => {
    const [y, m, d] = parseDay(n.d.key);
    if (n.kind === "day") return long ? `${WEEKDAYS[weekday(y, m, d)]} ${d} ${MONTHS[m]}` : String(d);
    if (n.kind === "table") return labelOf(n.t!);
    if (n.kind === "hour") return `${pad2(n.hour!)}:00`;
    return `${long ? pad2(n.hour!) : ""}:${pad2(n.slot! * n.step!)}`;
  };
  /** A suspicious date's tile: the date, what it is known as, and whose rows have it. */
  const tileText = (d: DayBox): TileText => {
    const has = tables.filter((t) => (!table || t.name === table) && isStray(t.name, d.key)).map((t) => ({ t: t.name, n: days[t.name].strays.get(d.key)! }));
    has.sort((a, b) => b.n - a.n);
    const rows = has.slice(0, 2).map((x) => `${labelOf(x.t)} ${fmtNum(x.n)}`).join(" · ") + (has.length > 2 ? ` · +${has.length - 2}` : "");
    return { head: d.key === NO_DATE ? "No date" : d.key, name: farName(d), rows: rows || (table && days[table] ? `no ${table} rows` : ""), off: !has.length };
  };
  /** Draws the cells; returns the box of the table picked in the selected day, where it is drawn on its own. */
  const drawMap = (ctx: CanvasRenderingContext2D, nodes: Node[]): Box | null => {
    if (!L || !cam) return null;
    // [text, x, y, px, opacity]
    const labels: [string, number, number, number, number][] = [];
    const names: [Node, string, number][] = []; // a table's cell, its colour ("": a picture), opacity
    let picked: Box | null = null;
    const rims: [Box, Odd, boolean, number][] = []; // box, what is odd, inset, opacity; // drawn last: they reach into the gaps between the boxes
    const fitText = (text: string, w: number, px: number) => Math.min(px, (w * 0.86) / (0.56 * Math.max(1, text.length)));
    const captions: Caption[] = [];
    /** names an opened block in the free band of `room` px above it, or not at all */
    const caption = (text: string, s: Box, room: number, lift = 2) => {
      const px = Math.min(13, room - lift - 1);
      if (px >= 9) captions.push({ text, s, bottom: s.y - lift, px });
      return px >= 9;
    };
    /** names a day or table in the gap above it */
    const captionCell = (n: Node) =>
      n.kind === "day" ? caption(cellName(n, true), n.s, G * cam.s, cornerGap(n.s.w) + 2) : n.kind === "table" && caption(labelOf(n.t!), n.s, n.d.b.w * TABLE_GAP * cam.s);
    const isOpen = (n: Node) => !!n.open || (n.kind === "day" && !n.t);
    /** names a month or year above its first cell; once that is above the view, at the top of the view */
    const heading = (text: string, rest: string, pinnedRest: string, s: Box, room: number, lift: number, most: number) => {
      const px = Math.min(most, (room - lift) * 0.8);
      if (px < 9) return false;
      const top = PAD + RULE_T; // pinned under the top ruler
      const pinned = s.y - lift - px < top;
      captions.push({ text, rest: pinned ? pinnedRest : rest, s, bottom: pinned ? Math.min(top + px, s.y + s.h - 6) : s.y - lift, px, pinned, left: PAD + padL });
      return true;
    };
    const dayPx = cam.s * D;
    const dayW = dayPx + G * cam.s - dayGapPx(G * cam.s); // as drawn
    const lift = Math.max(4, cornerGap(dayPx) + 3) + (dayPx * (G / D) >= 14 ? G * cam.s : 0); // clear of the selection's corners and of the days' captions
    let monthsNamed = false;
    L.months.forEach((m, i) => {
      const s = toScreen({ x: m.x, y: m.top, w: MW, h: MH });
      if (!onScreen({ ...s, y: s.y - HEAD * cam.s, h: s.h + HEAD * cam.s })) return;
      const year = !L.years.length && (i === 0 || m.m === 0) ? String(m.y) : "";
      // the text may reach a little into the gap above its band
      monthsNamed = heading(MONTHS[m.m], year, String(m.y), s, (HEAD + MGAP / 3) * cam.s, lift, 15) || monthsNamed;
    });
    for (const y of L.years) {
      const s = toScreen({ x: y.x, y: y.top + YHEAD, w: 4 * MW + 3 * MGAP, h: 3 * (MH + HEAD) + 2 * MGAP });
      const room = (YHEAD + YGAP / 3) * cam.s;
      // one name at the top of the view is enough: the months carry the year there
      if (onScreen({ ...s, y: s.y - room, h: s.h + room }) && !(monthsNamed && s.y - 24 < PAD + RULE_T)) heading(String(y.y), "", "", s, room, 4, 20);
    }
    /** a cell in one colour */
    const flat = (n: Node): string => {
      const u = toneOf(n);
      const o = oddAt(n);
      return o ? (o.kind === "gap" ? HOLE : SPIKE) : u === undefined ? MAP_NONE : ember(u);
    };
    /** the cells drawn as holes, by run: the cells of one table's day at one level, on its grid of hours (4 × 6) or finer cells */
    const holes = new Map<string, Map<string, Box>>();
    const hole = (n: Node, s: Box) => {
      let key = `${n.t}|${n.d.key}|${n.kind}`;
      let col = 0;
      let row = 0;
      if (n.kind === "hour" || n.kind === "fine") {
        const [c, r] = n.kind === "fine" ? FINE_GRID[n.step!] : [1, 1];
        col = (n.hour! % 4) * c + (n.slot ?? 0) % c;
        row = Math.floor(n.hour! / 4) * r + Math.floor((n.slot ?? 0) / c);
      } else key += `|${n.s.x}|${n.s.y}`;
      if (!holes.has(key)) holes.set(key, new Map());
      holes.get(key)!.set(`${col},${row}`, s);
    };
    /** an hour drawn as its block of the picture, with every cell of it a gap */
    const hourIsHole = (n: Node, gr: Grain) => {
      const di = grainDay(gr, n.d.key);
      const per = 60 / gr.step;
      const at = (di * 24 + n.hour!) * per;
      return di >= 0 && gr.odd.cells.subarray(at, at + per).every((c) => c === 2);
    };
    /** a table's day in one colour, its odd hours marked where they will be once its hours are drawn */
    const drawFlat = (n: Node, gr: Grain, fill: string) => {
      const s = n.s;
      ctx.fillStyle = fill;
      ctx.fillRect(s.x, s.y, s.w, s.h);
      const di = grainDay(gr, n.d.key);
      if (dayIsOdd(n.t!, n.d.key)) return;
      for (let h = 0; h < 24; h++) {
        const o = oddHour(gr, di * 24 + h);
        if (!o) continue;
        const w = Math.max(2, s.w / 4);
        const hh = Math.max(2, s.h / 6);
        ctx.fillStyle = o === 2 ? HOLE : SPIKE;
        ctx.fillRect(Math.min(s.x + ((h % 4) * s.w) / 4, s.x + s.w - w), Math.min(s.y + (Math.floor(h / 4) * s.h) / 6, s.y + s.h - hh), w, hh);
      }
    };
    // "All tables": a small day is pointed at and outlined as a whole, and its tables have no rims yet
    const small = !table && dayW < DAY_CELL;
    for (const n of nodes) {
      const s = n.s;
      if (!n.d.month) {
        drawTile(ctx, s, tileText(n.d));
        continue;
      }
      if (n.kind === "day" && !n.d.inData) {
        ctx.fillStyle = MAP_OUT;
        ctx.fillRect(s.x, s.y, s.w, s.h);
        continue;
      }
      const shown = n.t && !table ? ramp(dayW, DAY_CELL, DAY_FULL) : 1; // the rims inside a day come in as it grows
      const open = isOpen(n);
      if (open) {
        // its children carry the colour; only a dark ground marks the block
        ctx.fillStyle = "#0d0f15";
        ctx.fillRect(s.x, s.y, s.w, s.h);
        if (!captionCell(n) && n.kind === "table" && !oddAt(n)) names.push([n, "", 1]); // no room above it yet: over its hours
      } else {
        const gr = n.t ? grainOf(n.t) : null;
        const pic = gr && (n.kind === "day" || n.kind === "table" || (n.kind === "hour" && gr.step < 60)) ? grainPic(gr, n.d.key) : null;
        let fill: string;
        if (n.t && isStray(n.t, n.d.key)) {
          hatch(ctx, s);
          fill = "";
        } else if (n.kind === "table" && pic && gr && hoursIn(s.w) === 0) {
          fill = flat(n);
          drawFlat(n, gr, fill);
        } else if ((n.kind === "table" && gr && atHours(gr, s.w) && drawHours(ctx, gr.hourly, n.d.key, s))) {
          fill = "";
        } else if (pic && gr) {
          // the day's picture (or the hour's block of it): smooth when shrunk, crisp cells when enlarged
          ctx.fillStyle = "#0d0f15";
          ctx.fillRect(s.x, s.y, s.w, s.h);
          ctx.imageSmoothingEnabled = n.kind === "hour" ? s.w < gr.c : s.w < picSize(gr).w;
          ctx.imageSmoothingQuality = "low";
          if (n.kind === "hour") {
            const h = n.hour!;
            ctx.drawImage(gr.atlas, pic.x + (h % 4) * gr.c, pic.y + Math.floor(h / 4) * gr.r, gr.c, gr.r, s.x, s.y, s.w, s.h);
          } else {
            ctx.drawImage(gr.atlas, pic.x, pic.y, pic.w, pic.h, s.x, s.y, s.w, s.h);
            hourGaps(ctx, s);
          }
          fill = "";
        } else {
          fill = flat(n);
          ctx.fillStyle = fill;
          ctx.fillRect(s.x, s.y, s.w, s.h);
        }
        if ((fill === HOLE || (n.kind === "hour" && pic && gr && hourIsHole(n, gr)))) hole(n, s);
        if (n.kind === "table" && pic && gr && !fill && !isStray(n.t!, n.d.key) && hoursIn(s.w) < 1) {
          // its hours on their way in, under the one colour
          const over = flat(n);
          ctx.globalAlpha = 1 - hoursIn(s.w);
          drawFlat(n, gr, over);
          ctx.globalAlpha = 1;
          if (hoursIn(s.w) < 0.5) fill = over; // for its name
        }
        if (n.kind === "table") {
          // every table's name in its corner, small: the colour comes first
          // not over a spike or a hole: its rim and the tooltip name it, and the mark comes first
          if (!(pic && captionCell(n)) && !oddAt(n)) names.push([n, fill, ramp(s.w, 28, 36)]);
        }
        // a name goes across a plain cell, but not across a picture that has room above it
        else if (s.w >= 46 && s.h >= 22 && !(pic && captionCell(n))) {
          const text = cellName(n, false);
          const px = fitText(text, s.w, Math.max(11, Math.min(26, s.w * 0.16, s.h * 0.4)));
          if (px >= 9 && shown > 0.5) labels.push([text, s.x + s.w / 2, s.y + s.h / 2, px, 2 * shown - 1]);
        }
      }
      const rim = rimOf(n);
      if (rim) {
        rims.push([s, rim, n.kind === "table", shown]);
        for (const [b, o] of hourRims(n)) rims.push([b, o, false, shown]);
      }
      if (n.kind === "table" && !small && pick === n.t && day === n.d.key) picked = s;
    }
    // A day with a spike by the day rule (in "All tables": in any of its tables) is white as a whole while it is too
    // small to read inside, and gives way to its tables or its picture as it grows (a spike table stays white).
    const whole = 1 - ramp(dayW, DAY_CELL, DAY_FULL);
    if (whole > 0) {
      ctx.globalAlpha = whole;
      ctx.fillStyle = SPIKE;
      for (const n of nodes) {
        if (n.kind !== "day" || !n.d.inData || !n.d.month || (n.t ?? null) !== table || (n.t && isStray(n.t, n.d.key))) continue;
        const ts = n.t ? [n.t] : tables.map((t) => t.name);
        if (ts.some((t) => dayIsOdd(t, n.d.key)?.kind === "spike")) ctx.fillRect(n.s.x, n.s.y, n.s.w, n.s.h);
      }
    }
    ctx.globalAlpha = 1;
    drawHoles(ctx, holes);
    const dpr = window.devicePixelRatio || 1; // shadows are in device px
    for (const [s, o, inset, shown] of rims) {
      // a halo, wider the further from usual, around a fine line that stays findable on a day of a few px
      const strength = Math.min(STRENGTH_MAX, o.strength);
      const far = 0.5 + 0.5 * strength;
      // once the box is large enough to show its cells, the cells mark what is odd: the rim steps back to a hint
      const quiet = ramp(s.w, 48, 140);
      const lw = Math.max(1, Math.min(2.5, s.w * 0.04) * (1 - 0.5 * quiet));
      const gap = o.kind === "gap";
      if (inset) {
        // a dark line between the rim and its cell: a busy cell is cream or white itself and would merge with it
        const k = Math.max(1, Math.min(3, s.w * 0.06));
        ctx.globalAlpha = shown;
        ctx.shadowBlur = 0;
        ctx.strokeStyle = MAP_BG;
        ctx.lineWidth = k;
        ctx.strokeRect(s.x + k / 2, s.y + k / 2, s.w - k, s.h - k);
      }
      ctx.globalAlpha = shown * Math.min(1, 0.5 + 0.5 * o.strength) * (1 - 0.55 * quiet);
      ctx.strokeStyle = gap ? GAP : SPIKE;
      ctx.shadowColor = gap ? GAP_GLOW : SPIKE_GLOW;
      // small boxes inside others: a small glow, unless they are far from usual: 10× ≥ 6 px, 100× ≥ 12, 1000× ≥ 18
      ctx.shadowBlur = Math.max(Math.max(3, Math.min(26, s.w * 0.25)) * far, GLOW_PER_TENFOLD * strength) * dpr;
      ctx.lineWidth = lw;
      // twice: one pass of the shadow alone is too faint on black
      // outwards only: inside, the glow would tint the very cells it points at
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, size.w, size.h);
      ctx.rect(s.x, s.y, s.w, s.h);
      ctx.clip("evenodd");
      for (let i = 0; i < 2; i++) ctx.strokeRect(s.x - lw / 2, s.y - lw / 2, s.w + lw, s.h + lw);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
    ctx.shadowColor = "transparent";
    // a day over 100× by the day rule also gets a thin red circle around it, at any zoom: past the top of the glow
    ctx.strokeStyle = FAR_RING;
    ctx.lineWidth = 1.25;
    for (const n of nodes) {
      if (n.kind !== "day" || !n.d.inData || !n.d.month || (n.t ?? null) !== table) continue;
      const ts = n.t ? [n.t] : tables.map((t) => t.name);
      if (!ts.some((t) => { const o = dayIsOdd(t, n.d.key); return o?.kind === "spike" && o.strength >= FAR_RING_FROM; })) continue;
      const s = n.s;
      ctx.beginPath();
      ctx.arc(s.x + s.w / 2, s.y + s.h / 2, Math.hypot(s.w, s.h) / 2 + Math.max(4, s.w * 0.08), 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0,0,0,0.55)";
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    for (const [text, x, y, px, shown] of labels) {
      ctx.globalAlpha = shown;
      ctx.font = `700 ${px}px ${DISPLAY}`;
      ctx.strokeText(text, x, y);
      ctx.fillText(text, x, y);
    }
    // every day holds its tables in the same places: names go in every day only once they fit whole, small against
    // their cell; before that only in the selected day, and in the hovered one (drawn with the hover)
    for (const [n, fill, shown] of names) drawName(ctx, n.s, labelOf(n.t!), value(n)?.n, fill, shown, n.d.key === day);
    ctx.globalAlpha = 1;
    // what is pinned lies over the cells; a caption it would half cover is left out
    const pins = captions.filter((c) => c.pinned);
    const covered = (c: Caption) => pins.some((p) => c.bottom > p.bottom - p.px - 6 && c.bottom - c.px < p.bottom + 6 && c.s.x < p.s.x + p.s.w && c.s.x + c.s.w > p.s.x && c.s.x < Math.max(p.s.x, p.left ?? 0) + p.px * 6);
    for (const c of captions) if (!c.pinned && !covered(c)) drawCaption(ctx, c);
    for (const c of pins) drawCaption(ctx, c);
    return picked;
  };

  // ---------------------------------------------------------------- ground and rulers
  /**
   * What the calendar lies on: a dot grid at the days' pitch that moves with the view (coarser as it zooms out),
   * and a plate under the calendar, so that it rests on a surface rather than floating.
   */
  const drawGround = (ctx: CanvasRenderingContext2D) => {
    if (!L || !cam) return;
    let step = D + G; // world units: one day, doubled until the dots are far enough apart
    while (step * cam.s < 18) step *= 2;
    const px = step * cam.s;
    const o = toScreen({ x: L.bounds.x, y: L.bounds.y, w: 0, h: 0 });
    const x0 = o.x - Math.ceil(o.x / px) * px;
    const y0 = o.y - Math.ceil(o.y / px) * px;
    ctx.fillStyle = "rgba(255,255,255,0.075)";
    for (let x = x0; x < size.w; x += px) for (let y = y0; y < size.h; y += px) ctx.fillRect(Math.round(x) - 0.75, Math.round(y) - 0.75, 1.5, 1.5);
    const b = L.bounds;
    const s = toScreen({ x: b.x - PLATE, y: b.y - PLATE, w: b.w + 2 * PLATE, h: b.h + 2 * PLATE });
    const r = Math.min(18, 2.5 * cam.s);
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.7)";
    ctx.shadowBlur = 36;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = MAP_PLATE;
    ctx.beginPath();
    ctx.roundRect(s.x, s.y, s.w, s.h, r);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "rgba(255,255,255,0.07)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1, r);
    ctx.stroke();
  };
  /**
   * Rulers pinned to the canvas's edges that move with the view: along the top, a bracket over each column of months
   * and, once days can hold them, the weekdays over their columns; down the right, a bracket beside each row of months
   * with its year. The top one runs under the panel too, so that the calendar's edge is the canvas's.
   */
  const drawRulers = (ctx: CanvasRenderingContext2D) => {
    if (!L || !cam || !L.months.length) return;
    const right = size.w - RULE_R; // where the right ruler starts
    const band = "rgba(9,10,15,0.94)";
    const line = "rgba(255,255,255,0.10)";
    const tick = "rgba(255,255,255,0.22)";
    const text = "#8d93a3";
    ctx.save();
    // top
    ctx.fillStyle = band;
    ctx.fillRect(0, 0, size.w, RULE_T);
    ctx.fillStyle = line;
    ctx.fillRect(0, RULE_T - 1, size.w, 1);
    ctx.beginPath();
    ctx.rect(0, 0, right, RULE_T);
    ctx.clip();
    const pitch = (D + G) * cam.s;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const x of [...new Set(L.months.map((m) => m.x))]) {
      const s = toScreen({ x, y: 0, w: MW, h: 0 });
      if (s.x > right || s.x + s.w < 0) continue;
      ctx.fillStyle = tick;
      ctx.fillRect(Math.round(s.x), RULE_T - 7, 1, 6);
      ctx.fillRect(Math.round(s.x + s.w) - 1, RULE_T - 7, 1, 6);
      ctx.fillRect(s.x, RULE_T - 2, s.w, 1);
      if (pitch >= 14) {
        const short = pitch < 30;
        ctx.font = `600 ${Math.min(11, pitch * 0.55)}px "Red Hat Text", system-ui, sans-serif`;
        for (let c = 0; c < 7; c++) {
          const cx = s.x + c * pitch + (D * cam.s) / 2;
          if (cx < 0 || cx > right) continue;
          ctx.fillStyle = c >= 5 ? "#6b7080" : text;
          ctx.fillText(short ? WEEKDAYS[c][0] : WEEKDAYS[c], cx, RULE_T / 2 - 1);
          if (c) {
            ctx.fillStyle = tick;
            ctx.fillRect(Math.round(s.x + c * pitch - (G * cam.s) / 2), RULE_T - 4, 1, 3);
          }
        }
      }
    }
    ctx.restore();
    // right
    ctx.save();
    ctx.fillStyle = band;
    ctx.fillRect(right, 0, RULE_R, size.h);
    ctx.fillStyle = line;
    ctx.fillRect(right, 0, 1, size.h);
    ctx.beginPath();
    ctx.rect(right, RULE_T, RULE_R, size.h - RULE_T);
    ctx.clip();
    const rows = new Map<number, number[]>(); // a row of months (its top) → the years in it
    for (const m of L.months) rows.set(m.top, [...(rows.get(m.top) ?? []), m.y]);
    ctx.font = `600 11px "Red Hat Text", system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    for (const [top, ys] of rows) {
      const s = toScreen({ x: 0, y: top, w: 0, h: MH });
      if (s.y > size.h || s.y + s.h < RULE_T) continue;
      const x = right + 2;
      ctx.fillStyle = tick;
      ctx.fillRect(x, Math.round(s.y), 6, 1);
      ctx.fillRect(x, Math.round(s.y + s.h) - 1, 6, 1);
      ctx.fillRect(x, s.y, 1, s.h);
      const lo = Math.min(...ys);
      const hi = Math.max(...ys);
      const label = lo === hi ? String(lo) : `${lo}–${String(hi).slice(2)}`;
      const w = ctx.measureText(label).width;
      if (s.h < w + 8) continue;
      // in the part of the row that is in view, so it stays readable zoomed in
      const a = Math.max(s.y, RULE_T) + w / 2 + 4;
      const b = Math.min(s.y + s.h, size.h) - w / 2 - 4;
      if (a > b) continue;
      ctx.save();
      ctx.translate(right + RULE_R / 2 + 2, (a + b) / 2);
      ctx.rotate(Math.PI / 2);
      ctx.textAlign = "center";
      ctx.fillStyle = text;
      ctx.fillText(label, 0, 0);
      ctx.restore();
    }
    ctx.restore();
    // the corner where they meet
    ctx.fillStyle = band;
    ctx.fillRect(right, 0, RULE_R, RULE_T);
  };

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !L || !cam || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    ctx.fillStyle = MAP_BG;
    ctx.fillRect(0, 0, size.w, size.h);
    drawGround(ctx);
    ctx.textBaseline = "middle";
    // the line between the suspicious dates and the calendar
    for (const br of L.breaks) {
      const a = toScreen({ x: br.x0, y: br.y, w: br.x1 - br.x0, h: 0 });
      if (a.y < -20 || a.y > size.h + 20) continue;
      ctx.strokeStyle = `rgba(${STRAY},0.45)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(a.x + a.w, a.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const m of L.more) {
      const s = toScreen(m.b);
      if (onScreen(s)) drawTile(ctx, s, { head: `+${m.n} more`, name: "suspicious dates", rows: "listed in the panel", off: true });
    }
    const { nodes, need } = view;
    // the grains drawn below, with their spikes marked for the slider's multiple
    for (const t of table ? [table] : tables.map((x) => x.name)) {
      const gr = grainOf(t);
      if (gr) markGrain(gr, hourMultiple);
    }
    const picked = drawMap(ctx, nodes);
    // the selection has one mark, on the deepest thing selected: an hour or finer cell, else the table picked in the
    // day, else the day; a span has none, everything outside it steps back instead
    const sel = day ? dayByKey.get(day) : undefined;
    if (sel) {
      const t = table ?? pick;
      const cell = win && t ? nodes.find((n) => (n.kind === "hour" || n.kind === "fine") && n.t === t && n.d === sel && sameWin(nodeWin(n), win)) : undefined;
      if (win && !t) boxDays(ctx, nodes, win);
      else if (cell && cell.s.w >= 4) selBox(ctx, cell.s);
      else if (win && t && !cell) {
        if (!sweep) {
          dimOutside(ctx, nodes, win, t, 0.62);
          boxWin(ctx, nodes, win, t);
        }
      } else if (picked) selBox(ctx, picked);
      else selBox(ctx, toScreen(dayBox(sel)));
    }
    drawRulers(ctx);
    // fetch what the view needs (a few at a time)
    for (const t of need.hours) {
      if (hours.current.has(t)) continue;
      hours.current.set(t, "loading");
      api
        .counts(baseOf(t), "hour", whereOf(t))
        .then((c) => {
          const idx = new Map<string, number>();
          const keys = hourKeys(c.starts, c.tz);
          keys.forEach((k, i) => idx.set(k, i));
          hours.current.set(t, { c, idx, keys });
        })
        .catch(() => hours.current.delete(t))
        .finally(() => setTick((x) => x + 1));
    }
    for (const [t, k, s] of need.fine.filter(([t, k, s]) => !fine.current.has(fineKey(t, k, s))).slice(0, 6)) {
      fine.current.set(fineKey(t, k, s), "loading");
      api
        .countsFine(baseOf(t), k, s, whereOf(t))
        .then((fc) => fine.current.set(fineKey(t, k, s), fc))
        .catch(() => fine.current.delete(fineKey(t, k, s)))
        .finally(() => setTick((x) => x + 1));
    }
  }, [view, day, pick, win, sweep, dayByKey, dayTone, events, oddDays, hourMultiple]); // eslint-disable-line react-hooks/exhaustive-deps
  // the time in view, for the header links: the days in view
  useEffect(() => {
    const c = over.current;
    const ctx = c && size.w ? prepare(c, size.w, size.h) : null;
    if (!ctx) return;
    ctx.clearRect(0, 0, size.w, size.h);
    const sw = sweep ? sweepOf(sweep) : null;
    if (sw && sw.t) {
      dimOutside(ctx, view.nodes, sw.win, sw.t, 0.62);
      boxWin(ctx, view.nodes, sw.win, sw.t);
    } else if (sw) boxDays(ctx, view.nodes, sw.win);
    marks.current = placeMarks(view.nodes).map(({ s, ps }) => markOn(ctx, s, ps));
    if (!hover) return;
    if (!table && hover.n.d.key !== day)
      for (const n of view.nodes)
        if (n.kind === "table" && n.d.key === hover.n.d.key && !oddAt(n) && !nameFits(ctx, n.s, labelOf(n.t!))) drawName(ctx, n.s, labelOf(n.t!), undefined, "", ramp(n.s.w, 28, 36), true);
    const s = toScreen(hover.n.b);
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(s.x - 0.5, s.y - 0.5, s.w + 1, s.h + 1);
  }, [hover, cam, size, sweep, view, day, table, proposals]); // eslint-disable-line react-hooks/exhaustive-deps
  /**
   * Where the proposals filed on GitHub go: for each one and each day it covers, the deepest cell of its table
   * drawn big enough to hold a mark (an hour when it covers less than the day, else the table's cell in the day,
   * else the day). Proposals in one place share a mark.
   */
  const placeMarks = (nodes: Node[]): { s: Box; ps: ProposalInfo[] }[] => {
    const live = proposals.filter((p) => shownProposal(p) && p.table && winOf(p));
    if (!live.length) return [];
    const depth = { day: 0, table: 1, hour: 2, fine: 3 } as const;
    const at = new Map<Node, ProposalInfo[]>();
    for (const p of live) {
      const w = winOf(p)!;
      const best = new Map<string, Node>(); // by day
      for (const n of nodes) {
        if (n.kind === "fine" || n.s.w < 9) continue;
        if (n.t ? baseOf(n.t) !== p.table : !(n.kind === "day" && !table)) continue;
        const [a, b] = nodeRange(n);
        if (!overlaps(w, a, b)) continue;
        if (n.kind === "hour" && w[0] <= n.d.start && w[1] >= n.d.end) continue; // a whole day: its cell, not 24 hours
        const cur = best.get(n.d.key);
        if (n.kind === "hour") best.set(`${n.d.key} ${n.hour}`, n);
        else if (!cur || depth[n.kind] > depth[cur.kind]) best.set(n.d.key, n);
      }
      // an hour marked on a day: its table's cell needs none
      for (const [k, n] of best) if (n.kind !== "hour" && [...best.keys()].some((x) => x.startsWith(k + " "))) best.delete(k);
      for (const n of best.values()) at.set(n, [...(at.get(n) ?? []), p]);
    }
    return [...at].map(([n, ps]) => ({ s: n.s, ps }));
  };
  /** A mark in the top right corner of a cell, as big as the cell allows. */
  const markOn = (ctx: CanvasRenderingContext2D, s: Box, ps: ProposalInfo[]): Mark => {
    const size = Math.max(11, Math.min(20, Math.min(s.w, s.h) * 0.45));
    const pad = Math.min(4, s.w * 0.05);
    const inside = s.w >= size * 2 && s.h >= size * 1.6;
    return inside ? drawMark(ctx, s.x + s.w - pad - size / 2, s.y + pad + size / 2, size, ps) : drawMark(ctx, s.x + s.w, s.y, size, ps);
  };
  /** The time of any cell: a day's (or a table's in it), an hour's, a finer cell's. */
  const nodeRange = (n: Node): Win => (n.kind === "hour" || n.kind === "fine" ? nodeWin(n) : [n.d.start, n.d.end]);
  /** What a Ctrl+drag selects: from the earlier cell's start to the later one's end, of the table it started on. */
  const sweepOf = (w: { from: Node; to: Node }): { win: Win; t: string | null; one: boolean } | null => {
    // from a whole day (its edge, or a day too small to show its tables), or from one table's cell to another
    // table's: every table, whole days
    const all = !table && ((w.from.kind === "day" && !w.from.t) || (!!w.from.t && !!w.to.t && w.from.t !== w.to.t));
    const t = all ? null : (w.from.t ?? table ?? pick);
    if (!all && !t) return null;
    const a = all ? ([w.from.d.start, w.from.d.end] as Win) : nodeRange(w.from);
    const b = all ? ([w.to.d.start, w.to.d.end] as Win) : nodeRange(w.to);
    return { win: [Math.min(a[0], b[0]), Math.max(a[1], b[1])], t, one: w.from === w.to || sameWin(a, b) };
  };
  /**
   * Show a window by stepping back from everything outside it: other days, other tables, and the hours and finer
   * cells of its own table outside it. Its cells keep their colours. A cell is dimmed once, not again inside its parent.
   */
  const dimOutside = (ctx: CanvasRenderingContext2D, nodes: Node[], w: Win, t: string, alpha: number) => {
    const meets = (r: Win) => r[0] < w[1] - 1000 && r[1] > w[0] + 1000;
    const dayOut = (n: Node) => !n.d.month || !meets([n.d.start, n.d.end]);
    const tableOut = (n: Node) => n.t !== t || dayOut(n);
    ctx.fillStyle = `rgba(7,8,12,${alpha})`;
    for (const n of nodes) {
      if (!onScreen(n.s)) continue;
      let out: boolean;
      if (n.kind === "day" && !n.t) out = dayOut(n);
      else if (n.kind === "day" || n.kind === "table") out = tableOut(n) && !(n.kind === "table" && dayOut(n));
      else if (tableOut(n)) out = false; // its table or day is dimmed already
      else if (n.kind === "hour") out = !meets(nodeWin(n));
      else out = meets(hourOfFine(n)) && !meets(nodeWin(n));
      if (out) ctx.fillRect(n.s.x, n.s.y, n.s.w, n.s.h);
    }
  };
  /** A span of every table: a white box around each of its days, the other days stepping back. */
  const boxDays = (ctx: CanvasRenderingContext2D, nodes: Node[], w: Win) => {
    const inside = (d: DayBox) => !!d.month && d.start >= w[0] - 1000 && d.end <= w[1] + 1000;
    ctx.fillStyle = "rgba(7,8,12,0.62)";
    const shown = new Set<DayBox>();
    for (const n of nodes) {
      if (n.kind !== "day" || shown.has(n.d)) continue;
      shown.add(n.d);
      if (!inside(n.d)) ctx.fillRect(n.s.x, n.s.y, n.s.w, n.s.h);
    }
    for (const d of shown) if (inside(d)) selBox(ctx, toScreen(dayBox(d)));
  };
  /** A white box around each cell of a window: whole days (or their table cell), else its hours and finer cells. */
  const boxWin = (ctx: CanvasRenderingContext2D, nodes: Node[], w: Win, t: string) => {
    const inside = (r: Win) => r[0] >= w[0] - 1000 && r[1] <= w[1] + 1000;
    for (const n of nodes) {
      const small = n.kind === "day" && !n.t && n.s.w < DAY_CELL;
      if ((n.t !== t && !small) || !onScreen(n.s)) continue;
      const r = nodeRange(n);
      if (!inside(r)) continue;
      const day = n.kind === "day" || n.kind === "table";
      if (!day && inside([n.d.start, n.d.end])) continue; // boxed with its day
      if (n.kind === "fine" && inside(hourOfFine(n))) continue; // boxed with its hour
      selBox(ctx, n.s);
    }
  };
  const hourOfFine = (n: Node): Win => {
    const [y, m, dd] = parseDay(n.d.key);
    const h = localToUtc(y, m, dd, n.hour!, 0, tz);
    return [h, h + 3_600_000];
  };

  // ---------------------------------------------------------------- interaction
  /** The deepest cell under the pointer. */
  const hitAt = (px: number, py: number): Node | null => {
    let hit: Node | null = null;
    for (const n of view.nodes) if (px >= n.s.x && py >= n.s.y && px < n.s.x + n.s.w && py < n.s.y + n.s.h && !(hit?.kind === "day" && !hit.t && hit.s.w < DAY_CELL)) hit = n; // the tables of a small day are too small to point at
    return hit && (hit.kind !== "day" || hit.d.inData) ? hit : null;
  };

  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!cam) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+drag: a span from this cell to the one it ends on, not a pan
      const r = (e.currentTarget as Element).getBoundingClientRect();
      const n = hitAt(e.clientX - r.left, e.clientY - r.top);
      drag.current = null;
      setHover(null);
      return setSweep(n && n.d.month ? { from: n, to: n } : null);
    }
    drag.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    if (sweep) {
      const n = hitAt(e.clientX - r.left, e.clientY - r.top);
      // cells of the calendar only: a suspicious date's tile is no part of a span
      if (n && n.d.month && n !== sweep.to) setSweep({ ...sweep, to: n });
      return;
    }
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        touched.current = true;
        setCam(bound({ ...g.cam, cx: g.cam.cx - dx / g.cam.s, cy: g.cam.cy - dy / g.cam.s }));
        setHover(null);
        return;
      }
    }
    const n = hitAt(e.clientX - r.left, e.clientY - r.top);
    setHover(n ? { n, x: e.clientX - r.left, y: e.clientY - r.top } : null);
    const m = hitMark(marks.current, e.clientX - r.left, e.clientY - r.top);
    const c = e.currentTarget as HTMLCanvasElement;
    c.style.cursor = m ? "pointer" : "";
    c.title = m ? markTitle(m) : "";
  };
  const onUp = (e: React.PointerEvent) => {
    if (sweep) {
      const sw = sweepOf(sweep);
      setSweep(null);
      if (!sw) return;
      const n = sweep.from;
      // Ctrl+click on one cell extends the selection of the same table (or of every table) to it
      const cur = sw.one && selWin && (table ?? pick ?? null) === sw.t && (sw.t || win) ? selWin : null;
      const w: Win = cur ? [Math.min(cur[0], sw.win[0]), Math.max(cur[1], sw.win[1])] : sw.win;
      // one cell is a click; more is a window, read from the day it starts on
      const whole = !cur && sw.one && (n.kind === "day" || n.kind === "table") && !!sw.t;
      return navigate(go({ table, day: dayOf(w[0], tz), pick: table ? null : sw.t, win: whole ? null : w }), true);
    }
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const m = hitMark(marks.current, e.clientX - r.left, e.clientY - r.top);
    if (m) return setCard({ m, x: e.clientX, y: e.clientY });
    const n = hitAt(e.clientX - r.left, e.clientY - r.top);
    if (!n) return navigate(go({ table }), true);
    // an hour or a finer cell is selected as its window, inside its day
    const w = n.kind === "hour" || n.kind === "fine" ? nodeWin(n) : null;
    navigate(go({ table, day: n.d.key, pick: table ? null : (n.t ?? onlyStray(n.d)), win: w }), true);
  };
  /** The time of an hour or a finer cell. */
  const nodeWin = (n: Node): Win => {
    const [y, m, dd] = parseDay(n.d.key);
    const h = localToUtc(y, m, dd, n.hour!, 0, tz);
    return n.kind === "fine" ? [h + n.slot! * n.step! * 60_000, h + (n.slot! + 1) * n.step! * 60_000] : [h, h + 3_600_000];
  };
  /** the table of a suspicious date, when it is the only one with rows there */
  const onlyStray = (d: DayBox): string | null => {
    const has = d.month ? [] : tables.filter((t) => isStray(t.name, d.key));
    return has.length === 1 ? has[0].name : null;
  };
  const onDouble = (e: React.MouseEvent) => {
    if (!cam || !L) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const n = hitAt(e.clientX - r.left, e.clientY - r.top);
    if (!n) return;
    // dive one level: to the month, then the day, then the table, then the hour
    const d = n.d;
    const ds = toScreen(d.b);
    const box =
      !d.month || ds.w < 40
        ? around(d)
        : n.kind === "day"
          ? { x: d.b.x - D * 0.1, y: d.b.y - D * 0.15, w: D * 1.2, h: D * 1.3 }
          : n.kind === "table"
            ? n.b
            : n.kind === "hour" || n.kind === "fine"
              ? toWorldHour(n)
              : n.b;
    fly(cam, bound(fit(box, size.w, size.h, 0.85)), setCam, 550);
  };
  /** The hour cell a finer cell sits in (or the hour itself). */
  const toWorldHour = (n: Node): Box => view.nodes.find((m) => m.kind === "hour" && m.d === n.d && m.t === n.t && m.hour === n.hour)?.b ?? n.b;
  const onWheel = (to: (c: Camera) => Camera) => {
    touched.current = true;
    setHover(null); // another cell is under the pointer now
    setCam((c) => (c && L ? bound(to(c)) : c));
  };
  useWheel(
    cv,
    (f, px, py) => onWheel((c) => zoomAt(c, px, py, f, size.w, size.h, whole().s, 20000)),
    (dx, dy) => onWheel((c) => ({ ...c, cx: c.cx + dx / c.s, cy: c.cy + dy / c.s })),
  );

  // zoom keys (+ − 0 and the arrows) and the zoom-out button
  const camRef = useRef(cam);
  camRef.current = cam;
  const flyTo = (to: Camera) => {
    touched.current = true;
    return camRef.current && fly(camRef.current, bound(to), setCam, 550);
  };
  const zoomBy = (f: number) => {
    const c = camRef.current;
    if (c && L) flyTo({ ...c, s: Math.max(whole().s, Math.min(20000, c.s * f)) });
  };
  const home = () => L && flyTo(whole());
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "SELECT" || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || proposal || settings) return;
      const c = camRef.current;
      if (!c) return;
      if (e.key === "+" || e.key === "=") zoomBy(1.6);
      else if (e.key === "-") zoomBy(1 / 1.6);
      else if (e.key === "0") home();
      else {
        const a = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key];
        if (!a) return;
        e.preventDefault();
        setCam(bound({ ...c, cx: c.cx + (a[0] * size.w * 0.2) / c.s, cy: c.cy + (a[1] * size.h * 0.2) / c.s }));
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- panel
  const selDay = day ? dayByKey.get(day) : undefined;
  /** the selection's window: the hour or finer cell picked, or the window a link carried, else the day */
  const selWin: Win | null = selDay && selDay.key !== NO_DATE ? (win ?? [selDay.start, selDay.end]) : null;
  const selTable = table ?? pick;
  /** the calendar's days a window touches (all of each) */
  const spanDays = (w: Win) => (L?.days ?? []).filter((d) => d.month && d.start < w[1] - 1000 && d.end > w[0] + 1000);
  /** a span of every table: no table picked, more than its first day */
  const allSpan = !selTable && !!win && !!selDay;
  /** each table's rows in that span against its usual (the sum of its days' medians), farthest from usual first */
  const spanRows = useMemo(() => {
    if (!allSpan || !L) return [];
    const ds = spanDays(win!);
    return tables
      .map((t) => {
        let n = 0;
        let med = 0;
        for (const d of ds) {
          const x = dayVal(t.name, d.key);
          if (!x) continue;
          n += x.n;
          if (Number.isFinite(x.med)) med += x.med;
        }
        return { t: t.name, n, med };
      })
      .filter((r) => r.n > 0 || r.med > 0)
      .sort(bySpanNoise);
  }, [allSpan, win?.[0], win?.[1], L, days, tables]); // eslint-disable-line react-hooks/exhaustive-deps
  const selInfo = selTable ? cat.tables.find((x) => x.name === baseOf(selTable)) : undefined;
  const propose = (lane: string) => {
    if (!selDay) return;
    const t = baseOf(lane);
    const sg = laneBy.get(lane)?.seg ?? null; // a lane's segment
    const ti = cat.tables.find((x) => x.name === t)!;
    const x = dayVal(lane, selDay.key);
    const stray = isStray(lane, selDay.key);
    const known = defaultDate(selDay);
    if (selDay.key === NO_DATE) {
      setProposal({
        table: t,
        predicate: { table: t, where: [{ column: ti.x, op: "is_null" }, ...(sg ? [segClause(ti, sg)] : [])] },
        title: `${t}${sg ? ` (${segText(sg)})` : ""}: ${fmtNum(x?.n ?? 0)} rows without ${ti.x}`,
        columns: [ti.x],
        snapshot: { source: "daily-counts", day: null, tz, rows: x?.n ?? 0, usual: null, multiple: null },
      });
      return;
    }
    // the selection's own table: its window (an hour, a finer cell) and segment
    const w = selWin;
    if (w && lane === (table ?? pick) && (win || sg)) {
      setProposal({
        table: t,
        predicate: selPredicate(ti, w, sg),
        title: `${t}${sg ? ` (${segText(sg)})` : ""} on ${fmtWin(w, tz)}`,
        columns: [],
        snapshot: { source: "daily-counts", day: selDay.key, tz, window: w, segment: sg },
      });
      return;
    }
    const named = sg ? `${t} (${segText(sg)})` : t;
    setProposal({
      table: t,
      predicate: { table: t, time: { column: ti.x, start: isoNoZ(selDay.start), end: isoNoZ(selDay.end) }, ...(sg ? { where: [segClause(ti, sg)] } : {}) },
      title: x && stray ? `${named}: ${fmtNum(x.n)} rows dated ${selDay.key}${known ? ` (${known})` : ""}` : x && x.v != null ? `${named}: ${fmtNum(x.n)} rows on ${fmtDay(selDay.key)} (usually ~${fmtNum(x.med)})` : `${named} on ${fmtDay(selDay.key)}`,
      columns: [],
      snapshot: { source: "daily-counts", day: selDay.key, tz, rows: x?.n ?? null, usual: stray ? null : (x?.med ?? null), multiple: x && !stray ? x.n / Math.max(x.med, 1) : null },
      // a stray date (a placeholder such as 1970-01-01) comes back with every load: a rule for it stands
      ...(stray ? { scope: "standing" as const } : {}),
    });
  };

  /** the days in view, and their first and last instant */
  const seen = useMemo(() => {
    const keys = new Set<string>();
    let a = Infinity;
    let b = -Infinity;
    for (const n of view.nodes) {
      if (n.kind !== "day") continue;
      keys.add(n.d.key);
      if (n.d.month && n.d.inData) {
        a = Math.min(a, n.d.start);
        b = Math.max(b, n.d.end);
      }
    }
    return { keys, span: b > a ? ([a, b] as Win) : null };
  }, [view]);
  // the time in view, for the header links
  useEffect(() => onSpan(seen.span), [seen, onSpan]);
  /**
   * Odd in view: what this page finds odd by its own rules, strongest first. Runs of days by the day rule; hours by
   * the hour rule where their day is not odd as a whole; suspicious dates (rows far outside their table's span) last.
   */
  const oddList = useMemo(() => {
    const out: EventItem[] = [];
    const by = (a: EventItem, b: EventItem) => b.strength - a.strength;
    const ts = Object.keys(days).filter((t) => !table || t === table);
    for (const t of ts) {
      const td = days[t];
      for (const e of events.get(t)!.list) {
        if (!td.keys.slice(e.i0, e.i1 + 1).some((k) => seen.keys.has(k))) continue;
        out.push({ key: `${t}|${e.start}`, t, day: td.keys[e.i0], days: e.cells, kind: e.kind, what: e.kind === "gap" ? `no rows, usually ~${fmtNum(e.median)}` : `${fmtMult(e.multiple)} usual`, strength: strengthOf(e.n / e.cells, e.median / e.cells) });
      }
      const gr = grainOf(t);
      if (!gr) continue;
      markGrain(gr, hourMultiple);
      const runs = new Map<number, { h0: number; h1: number; kind: Odd["kind"]; strength: number; n: number }[]>();
      for (const [at, o] of [...gr.odd.hours].sort((x, y) => x[0] - y[0])) {
        const di = Math.floor(at / 24);
        const h = at % 24;
        const rs = runs.get(di) ?? [];
        const last = rs[rs.length - 1];
        if (last && last.kind === o.kind && last.h1 === h - 1) {
          last.h1 = h;
          last.strength = Math.max(last.strength, o.strength);
          last.n += gr.odd.hourly[at];
        } else rs.push({ h0: h, h1: h, kind: o.kind, strength: o.strength, n: gr.odd.hourly[at] });
        runs.set(di, rs);
      }
      for (const [di, rs] of runs) {
        const k = new Date((gr.first + di) * 864e5).toISOString().slice(0, 10);
        if (!seen.keys.has(k) || events.get(t)!.byDay.has(k)) continue;
        const [y, m, d] = parseDay(k);
        for (const r of rs) {
          const w: Win = [localToUtc(y, m, d, r.h0, 0, tz), localToUtc(y, m, d, r.h1 + 1, 0, tz)];
          const hrs = `${pad2(r.h0)}:00–${pad2(r.h1 + 1)}:00`;
          out.push({ key: `${t}|${k}|${r.h0}`, t, day: k, days: 1, win: w, kind: r.kind, what: r.kind === "gap" ? `${hrs} empty` : `${hrs}: ${fmtNum(r.n)} rows, ${fmtMult(10 ** r.strength)} usual`, strength: r.strength });
        }
      }
    }
    out.sort(by);
    const strays: (EventItem & { n: number })[] = [];
    for (const t of ts)
      for (const [k, n] of days[t].strays) {
        const d = dayByKey.get(k);
        if (!days[t].idx.has(k) && d && seen.keys.has(k)) strays.push({ key: `${t}|${k}`, t, day: k, days: 1, kind: "stray", what: `${fmtNum(n)} rows, ${farName(d)}`, strength: 0, n });
      }
    return [...out, ...strays.sort((a, b) => b.n - a.n)];
  }, [days, events, table, seen, tick, hourMultiple, againstKey, dayByKey, tz]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Select an odd item's day (or hours) and fly through the nesting to its table's cell. */
  const goTo = (e: EventItem) => {
    const d = dayByKey.get(e.day);
    if (!d || !size.w) return;
    flown.current = `d:${e.day}`; // instead of the flight to the month
    navigate(go({ table, day: e.day, pick: table ? null : e.t, win: e.win ?? null }), true);
    const place = d.month && !table ? tableBoxes(d, d.b, Infinity).find(([t]) => t === e.t)?.[1] : undefined;
    const c = fit(!d.month ? around(d) : (place ?? d.b), size.w - padL, size.h, 0.7);
    flyTo({ ...c, cx: c.cx - padL / 2 / c.s });
  };

  if (err) return <div className="empty">Couldn't load the calendar: {err}</div>;

  // where the centre of the view is, and what the coloured cells are
  let crumb = "";
  let cellsAre = "";
  if (cam && L && plan && size.w) {
    const { nodes } = view;
    const fines = nodes.filter((n) => n.kind === "fine");
    const shown = (table ? [table] : tables.map((t) => t.name)).map(grainOf).filter((g): g is Grain => !!g);
    if (shown.length && !table && !nodes.some((n) => n.kind === "table" && hoursIn(n.s.w) > 0)) cellsAre = "tables";
    else if (shown.length) {
      // the finest grain that is drawn; a table without one in view counts with its hours
      const inView = nodes.flatMap((n) => {
        const g = n.kind === "table" ? grainOf(n.t!) : null;
        return g ? [atHours(g, n.s.w) ? 60 : g.step] : [];
      });
      const step = table || !inView.length ? Math.min(...shown.map((g) => g.step)) : Math.min(...inView);
      cellsAre = step === 60 ? "hours" : `${step}-minute cells`;
    } else cellsAre = fines.length ? `${Math.min(...fines.map((n) => n.step!))}-minute cells` : nodes.some((n) => n.kind === "hour") ? "hours" : nodes.some((n) => n.kind === "table") ? "tables" : "days";
    const c = hitAt(size.w / 2, size.h / 2);
    if (c && !c.d.month) crumb = `Outside the calendar › ${c.d.key === NO_DATE ? "No date" : c.d.key}`;
    else if (c) {
      const [y, m, d] = parseDay(c.d.key);
      const parts = [`${MONTHS[m]} ${y}`];
      if (cam.s * D >= 30) parts.push(`${WEEKDAYS[weekday(y, m, d)]} ${d}`);
      if (c.t && !table) parts.push(c.t);
      if (c.kind === "hour" || c.kind === "fine") parts.push(`${pad2(c.hour!)}:00`);
      if (c.kind === "fine") parts.push(`:${pad2(c.slot! * c.step!)}`);
      crumb = parts.join(" › ");
    } else {
      const [y0, m0] = parseDay(dayOf(plan.start, tz));
      const [y1, m1] = parseDay(dayOf(plan.end, tz));
      crumb = `${MONTHS[m0]} ${y0} – ${MONTHS[m1]} ${y1}`;
    }
  }
  const rankFor = (n: Node): { u: number; of: string } | undefined => {
    const u = rankOf(n);
    if (u === undefined) return undefined;
    const gr = n.t ? grainOf(n.t) : null;
    const tn = labelOf(n.t!);
    const of = n.kind === "hour" ? `${tn}'s hours` : n.kind === "fine" ? (gr ? `${tn}'s ${n.step}-minute cells` : `${tn}'s hours (as rows per hour)`) : `${tn}'s days`;
    return { u, of };
  };

  return (
    <>
      <div className="view-bar">
        <label className="view-ctl small">
          <span className="muted small">Table</span>
          <select value={tableUrl ?? ""} onChange={(e) => navigate(countsHash({ table: e.target.value || null, day }), true)}>
            <option value="">All tables, nested in each day</option>
            {[...cat.tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((t) => (
              <option key={t.name} value={t.name}>
                {t.database}.{t.schema}.{t.name}
              </option>
            ))}
          </select>
        </label>
        {segTable ? (
          <SegmentControl
            table={segTable}
            splits={splits}
            split={split}
            seg={seg}
            canSplit
            onChange={(sp, sg) => navigate(countsHash({ table: tableUrl, pick: tableUrl ? null : pickUrl, day, win, seg: sg, split: sp }), true)}
          />
        ) : null}
        {!segTable ? <span className="muted small">Select a table to split it or keep to a segment.</span> : null}
        {plan ? (
          <RefPicker against={against} tz={tz} selWin={selWin} onChange={(r) => navigate(go({ table, day, pick, win, against: r }), true)} />
        ) : null}
        <button type="button" className="zoom-out" onClick={home} disabled={!cam || !L || cam.s <= whole().s * 1.001} title="Zoom out to the whole span (0)" aria-label="Zoom out to the whole span">
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="6" fill="none" stroke="currentColor" strokeWidth="2.4" />
            <path d="M5.5 8.5h6M13 13l5 5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="page-canvas map">
        <div className="canvas-wrap" ref={setWrap}>
          <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)} onDoubleClick={onDouble} />
          {card ? <MarkCard card={card} tz={tz} onClose={() => setCard(null)} /> : null}
          <canvas ref={over} className="over" />
          {!plan || !Object.keys(days).length ? <LoadingNote>Counting rows per day…</LoadingNote> : null}
          {hover ? <Tip n={hover.n} x={hover.x} y={hover.y} w={size.w} tables={tables.map((t) => t.name)} name={labelOf} dayVal={dayVal} value={value} rank={rankFor(hover.n)} usual={usualOf(hover.n)} /> : null}
          {crumb ? (
            <div className="map-crumb">
              {crumb}
              <small>cells are {cellsAre}</small>
            </div>
          ) : null}
        </div>
        <aside className={`side map-panel${panelMin ? " min" : ""}`}>
          <div className="map-head">
            <h1>Daily Counts</h1>
            <div className="map-head-actions">
              <button type="button" className={dayMultiple !== DAY_MULTIPLE || hourMultiple !== HOUR_MULTIPLE ? "map-gear changed" : "map-gear"} onClick={() => setSettings(true)} title={dayMultiple !== DAY_MULTIPLE || hourMultiple !== HOUR_MULTIPLE ? `Settings: spikes over ${dayMultiple}× a day, ${hourMultiple}× an hour` : "Settings"} aria-label="Settings">
                ⚙
              </button>
              <button type="button" onClick={() => setPanelMin(!panelMin)}>
                {panelMin ? "Show" : "Hide"}
              </button>
            </div>
          </div>
          {Object.keys(days).length ? <EventList title="Odd in view" empty={`None: no day in view is over ${dayMultiple}× or empty, no hour over ${hourMultiple}×, and no date is far outside its table's span.`} items={oddList} spike={SPIKE} day={day} win={win} pick={table ?? pick} name={labelOf} onPick={goTo} /> : null}
          <div className="map-lab">Colour</div>
          <div className="legend-bar" style={{ background: `linear-gradient(90deg, ${EMBER.join(", ")})` }} />
          <div className="map-ends">
            <span>fewest rows</span>
            <span>most</span>
          </div>
          <div className="map-keys">
            <span>
              <i style={{ background: SPIKE }} /> spike
            </span>
            <span>
              <i className="hole" /> gap
            </span>
            <span>
              <i className="rim" /> contains spike
            </span>
            {oddList.some((e) => e.kind === "stray") ? (
              <span>
                <i className="stray" /> suspicious date
              </span>
            ) : null}
          </div>
          <p className="muted small">Each cell is ranked among the cells of its level: a table's days among its days, its hours among its hours. Ordinary cells stay dark; only spikes and gaps are bright. A day holds one cell per table, always in the same place.</p>
          <div className="map-lab">Controls</div>
          <dl className="map-ctl">
            <dt>Scroll, drag, <kbd>←</kbd><kbd>→</kbd><kbd>↑</kbd><kbd>↓</kbd></dt>
            <dd>pan</dd>
            <dt>Ctrl+scroll, pinch, <kbd>+</kbd><kbd>−</kbd></dt>
            <dd>zoom</dd>
            <dt><kbd>0</kbd></dt>
            <dd>whole span</dd>
            <dt>Double-click</dt>
            <dd>dive one level</dd>
            <dt>Click</dt>
            <dd>read a day, table or hour; on empty space, clear</dd>
            <dt>Ctrl+click</dt>
            <dd>extend the selection to a cell</dd>
            <dt>Ctrl+drag</dt>
            <dd>select a span</dd>
            <dt>Click a GitHub mark</dt>
            <dd>its proposals</dd>
          </dl>
          {selDay ? (
            <section className="side-sel" ref={daySection}>
              <h3>{allSpan ? fmtWin(win!, tz) : fmtDay(selDay.key)}</h3>
              {table || pick ? (
                <>
                  {!table ? <h4>{labelOf(pick!)}</h4> : null}
                  <DayTable t={(table ?? pick)!} k={selDay.key} known={defaultDate(selDay)} dayVal={dayVal} days={days[(table ?? pick)!]} event={events.get((table ?? pick)!)?.byDay.get(selDay.key)} onPropose={() => propose((table ?? pick)!)} />
                </>
              ) : null}
              {allSpan ? (
                <SpanTables rows={spanRows} name={labelOf} href={(t) => go({ day: selDay.key, pick: t, win })} />
              ) : table ? null : (
                <table className="grid small">
                  <thead>
                    <tr>
                      <th>table</th>
                      <th className="num">rows</th>
                      <th className="num">usual</th>
                      <th className="num">×</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {tables.map((t) => {
                      const x = dayVal(t.name, selDay.key);
                      return (
                        <tr key={t.name} className={pick === t.name ? "picked" : ""}>
                          <td>
                            <a href={go({ day: selDay.key, pick: t.name })} title="Pick this table's day">
                              {labelOf(t.name)}
                            </a>{" "}
                            <a className="muted" href={go({ table: t.name, day: selDay.key })} title={`Show only ${labelOf(t.name)}, every day filled with it`}>
                              ⤢
                            </a>
                          </td>
                          <td className="num">{x ? fmtNum(x.n) : "–"}</td>
                          <td className="num">{x && Number.isFinite(x.med) ? fmtNum(x.med) : "–"}</td>
                          <td className="num">
                            {x && x.v != null ? (
                              <span className="mult" style={{ background: countCss(x.v) }}>
                                {fmtMult(x.n / Math.max(x.med, 1))}
                              </span>
                            ) : (
                              "–"
                            )}
                          </td>
                          <td>
                            <button className="small" onClick={() => propose(t.name)} title={`Propose an anomaly on ${labelOf(t.name)} for this day`}>
                              Propose…
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <ProposalList
                list={proposals.filter((p) => {
                  const w = winOf(p);
                  const t = table ?? pick;
                  const [a, b] = selWin ?? [selDay.start, selDay.end];
                  return !!w && overlaps(w, a, b) && (!t || p.table === baseOf(t));
                })}
              />
              {selInfo && selWin && win && !table ? (
                <a className="small" href={countsHash({ day, win: [Math.min(...spanDays(win).map((d) => d.start)), Math.max(...spanDays(win).map((d) => d.end))] })} title="The same days, every table">
                  Every table in this span
                </a>
              ) : null}
              {selInfo && selWin ? (
                <SelectionPanel table={selInfo} win={selWin} tz={tz} seg={seg} against={against} onSeg={(sg) => navigate(go({ table, day, pick, win, seg: sg, split: split && sg && sg.column !== split ? null : undefined }), true)} />
              ) : null}
            </section>
          ) : null}
        </aside>
        {settings ? (
          <SettingsDialog onClose={() => setSettings(false)}>
            <MultipleSlider label="Days" value={dayMultiple} initial={DAY_MULTIPLE} onChange={setDayMultiple} />
            <MultipleSlider label="Hours" value={hourMultiple} initial={HOUR_MULTIPLE} onChange={setHourMultiple} />
          </SettingsDialog>
        ) : null}
        {proposal ? (
          <ProposeDialog
            p={proposal}
            table={catalog.tables.find((t) => t.name === proposal.table)!}
            onCancel={() => setProposal(null)}
            onDone={() => setProposal(null)}
          />
        ) : null}
      </div>
    </>
  );
}

const STRAY = "176,184,204"; // a neutral grey: suspicious dates are on no colour scale

/** The ground of a suspicious date: grey hatching in a dashed outline, so it reads as off the scale without colour. */
function hatch(ctx: CanvasRenderingContext2D, s: Box, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#12141b";
  ctx.fillRect(s.x, s.y, s.w, s.h);
  ctx.beginPath();
  ctx.rect(s.x, s.y, s.w, s.h);
  ctx.clip();
  ctx.strokeStyle = `rgba(${STRAY},0.22)`;
  ctx.lineWidth = 1.5;
  const step = Math.max(4, Math.min(12, s.w * 0.06));
  ctx.beginPath();
  for (let x = s.x - s.h; x < s.x + s.w; x += step) {
    ctx.moveTo(x, s.y + s.h);
    ctx.lineTo(x + s.h, s.y);
  }
  ctx.stroke();
  if (s.w >= 12) {
    ctx.strokeStyle = `rgba(${STRAY},0.8)`;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1);
  }
  ctx.restore();
}

/** A table's name in the top left corner of its cell, and its rows below once there is room. `fill`: the cell's colour, "" for a picture. */
const namePx = (s: Box) => Math.max(9, Math.min(14, s.w * 0.1));
const namePad = (s: Box) => Math.max(3, Math.min(8, s.w * 0.06));
/** a table's name fits its cell whole, and small against it (a fifth of its height at most) */
function nameFits(ctx: CanvasRenderingContext2D, s: Box, name: string): boolean {
  const px = namePx(s);
  if (px > s.h * 0.2) return false;
  ctx.font = `500 ${px}px ${DISPLAY}`;
  return ctx.measureText(name).width <= s.w - 2 * namePad(s);
}
/** A table's name in the corner of its cell, quiet: the spikes and gaps are the brightest things on the map. Only
 * where it fits whole, unless `always` (the selected or hovered day), where it may be cut short. */
function drawName(ctx: CanvasRenderingContext2D, s: Box, name: string, rows: number | undefined, fill: string, alpha: number, always: boolean) {
  if (s.w < 30 || s.h < 16) return;
  if (!always && !nameFits(ctx, s, name)) return;
  const px = namePx(s);
  const pad = namePad(s);
  const dark = !!fill && isLight(fill);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const line = (text: string, y: number, ink: number) => {
    ctx.fillStyle = dark ? `rgba(20,8,20,${ink})` : `rgba(255,255,255,${ink})`;
    ctx.fillText(text, s.x + pad, y);
  };
  ctx.font = `500 ${px}px ${DISPLAY}`;
  line(cutText(ctx, name, s.w - 2 * pad), s.y + pad, 0.6);
  if (rows !== undefined && s.w >= 90 && s.h >= 2 * pad + 2.4 * px) line(cutText(ctx, `${fmtNum(rows)} rows`, s.w - 2 * pad), s.y + pad + px * 1.3, 0.42);
  ctx.restore();
}
/** whether dark text reads better on the colour (#rrggbb or rgb()) */
function isLight(css: string): boolean {
  const [r, g, b] = css.startsWith("#") ? [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16)) : (css.match(/[\d.]+/g) ?? []).map(Number);
  return 0.299 * r + 0.587 * g + 0.114 * b > 135;
}

interface TileText {
  head: string;
  name: string;
  rows: string;
  /** nothing to read on it: drawn fainter */
  off: boolean;
}

/** A suspicious date outside the calendar. */
function drawTile(ctx: CanvasRenderingContext2D, s: Box, { head, name, rows, off }: TileText) {
  const alpha = off ? 0.5 : 1;
  hatch(ctx, s, alpha);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#12141b";
  const line = (text: string, y: number, share: number, weight: number, colour: string) => {
    let px = Math.min(s.h * share, 40);
    ctx.font = `${weight} ${px}px ${DISPLAY}`;
    const w = ctx.measureText(text).width;
    if (w > s.w * 0.9) px *= (s.w * 0.9) / w;
    if (px < 7) return;
    ctx.font = `${weight} ${px}px ${DISPLAY}`;
    ctx.lineWidth = Math.max(4, px * 0.4); // clears the hatching behind the text
    ctx.strokeText(text, s.x + s.w / 2, s.y + s.h * y);
    ctx.fillStyle = colour;
    ctx.fillText(text, s.x + s.w / 2, s.y + s.h * y);
  };
  line(head, 0.25, 0.25, 800, "#fff");
  line(name, 0.53, 0.19, 600, `rgb(${STRAY})`);
  line(rows, 0.78, 0.19, 600, "#fff");
  ctx.restore();
}

interface Caption {
  text: string;
  /** after it, dimmer: a month's year */
  rest?: string;
  /** the block it names */
  s: Box;
  bottom: number;
  px: number;
  /** held at the top of the view, over the cells */
  pinned?: boolean;
  /** where the free part of the view starts: the text stays right of it while its block reaches there */
  left?: number;
}

/** A block's name, flush with its left edge. */
function drawCaption(ctx: CanvasRenderingContext2D, { text, rest, s, bottom, px, pinned, left }: Caption) {
  ctx.save();
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const bold = `700 ${px}px ${DISPLAY}`;
  const plain = `400 ${px}px "Red Hat Text", system-ui, sans-serif`;
  ctx.font = bold;
  const w1 = ctx.measureText(text).width;
  ctx.font = plain;
  const gap = px * 0.35;
  const w = w1 + (rest ? gap + ctx.measureText(rest).width : 0);
  const x = Math.max(s.x, Math.min(left ?? s.x, s.x + s.w - w));
  const y = bottom - px * 0.1;
  if (w <= s.w) {
    if (pinned) {
      ctx.fillStyle = "rgba(7,8,12,0.88)"; // MAP_BG
      ctx.beginPath();
      ctx.roundRect(x - 6, bottom - px - 4, w + 12, px + 9, 4);
      ctx.fill();
    }
    ctx.font = bold;
    ctx.fillStyle = "#e6e8ee";
    ctx.fillText(text, x, y);
    if (rest) {
      ctx.font = plain;
      ctx.fillStyle = "#8d93a3";
      ctx.fillText(rest, x + w1 + gap, y);
    }
  }
  ctx.restore();
}

/**
 * Gaps as holes: each run of empty cells is one hole, the lines between its cells (and between its hours) filled in,
 * with a dashed cold-blue edge around the run only and a cold light just inside it, stronger on the far walls (bottom
 * and right) so that it sits below the cells around it. Runs are keyed "col,row" on their table's day grid.
 */
function drawHoles(ctx: CanvasRenderingContext2D, holes: Map<string, Map<string, Box>>) {
  // x1, y1, x2, y2, the inward normal (dx, dy), the cell's size
  const edges: [number, number, number, number, number, number, number][] = [];
  ctx.fillStyle = HOLE;
  for (const run of holes.values()) {
    for (const [k, s] of run) {
      const [c, r] = k.split(",").map(Number);
      const at = (dc: number, dr: number) => run.get(`${c + dc},${r + dr}`);
      const R = at(1, 0);
      const D = at(0, 1);
      const x2 = R ? R.x : s.x + s.w;
      const y2 = D ? D.y : s.y + s.h;
      // bridge the lines to the right and below, and the crossing when the run fills it
      ctx.fillRect(s.x, s.y, x2 - s.x, s.h);
      ctx.fillRect(s.x, s.y, s.w, y2 - s.y);
      if (R && D && at(1, 1)) ctx.fillRect(s.x, s.y, x2 - s.x, y2 - s.y);
      const size = Math.min(s.w, s.h);
      if (!at(0, -1)) edges.push([s.x, s.y, x2, s.y, 0, 1, size]);
      if (!at(-1, 0)) edges.push([s.x, s.y, s.x, y2, 1, 0, size]);
      if (!D) edges.push([s.x, s.y + s.h, x2, s.y + s.h, 0, -1, size]);
      if (!R) edges.push([s.x + s.w, s.y, s.x + s.w, y2, -1, 0, size]);
    }
  }
  if (!edges.length) return;
  ctx.save();
  // a cold light along the inside of its edges, stronger on the far walls (bottom, right): dark cells of the ramp
  // are nearly as dark as a hole, but only a hole holds this blue
  for (const [x1, y1, x2, y2, dx, dy, size] of edges) {
    const d = Math.max(2, Math.min(22, size * 0.22));
    const a = dx < 0 || dy < 0 ? 0.34 : 0.2;
    const g = ctx.createLinearGradient(x1, y1, x1 + dx * d, y1 + dy * d);
    g.addColorStop(0, `rgba(92, 200, 255, ${a})`); // GAP
    g.addColorStop(1, "rgba(92, 200, 255, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(Math.min(x1, x2, x1 + dx * d), Math.min(y1, y2, y1 + dy * d), Math.abs(x2 - x1) + Math.abs(dx * d), Math.abs(y2 - y1) + Math.abs(dy * d));
  }
  // the edge: dashed where a cell has room for dashes, its phase set by the position so that a run's dashes line up
  ctx.lineCap = "butt";
  ctx.strokeStyle = GAP;
  for (const [x1, y1, x2, y2, , , size] of edges) {
    const dash = Math.max(2, Math.min(5, size * 0.14));
    ctx.lineWidth = size < 10 ? 1 : 1.5;
    ctx.setLineDash(size < 8 ? [] : [dash, dash * 0.8]);
    ctx.lineDashOffset = y1 === y2 ? x1 : y1;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  ctx.restore();
}

/** px between a box of width `w` and the corner marks around it */
const cornerGap = (w: number) => Math.max(3, Math.min(7, w * 0.04));

/** The selection: a white box around a cell, as on the other pages. */
function selBox(ctx: CanvasRenderingContext2D, s: Box) {
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(s.x - 1, s.y - 1, s.w + 2, s.h + 2);
}

function DayTable({ t, k, known, dayVal, days, event, onPropose }: { t: string; k: string; known: string | null; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; days?: TableDays; event?: CountEvent; onPropose: () => void }) {
  const x = dayVal(t, k);
  const i = days?.idx.get(k);
  // columns whose non-null count moved apart from the rows (a null burst, a field going missing)
  const cols =
    days && i !== undefined
      ? Object.entries(days.c.tracks)
          .filter(([name]) => name !== ROWS_TRACK)
          .map(([name, tr]) => ({ name, n: tr.n[i], med: tr.median[i], v: tr.value[i] }))
          .filter((c) => c.v != null && x?.v != null && Math.abs(c.v - (x.v ?? 0)) > 0.15)
      : [];
  const stray = days?.strays.has(k) && i === undefined;
  return (
    <>
      {stray && k === NO_DATE ? (
        <p className="small">
          <b>Rows without a date.</b> Their time column is empty, so they are on no day: the other pages, which work by time, leave them out.
        </p>
      ) : stray ? (
        <p className="small">
          <b>Suspicious date{known ? `: ${known}` : ""}.</b> {days!.c.starts.length ? `Far outside the rest of the table's data (${dayOf(days!.c.starts[0], days!.c.tz)} – ${dayOf(days!.c.ends[days!.c.ends.length - 1] - 1, days!.c.tz)})` : "The table has no other days with rows"}: {known ? "systems often write this date when the real one is missing." : "a placeholder for a missing date, or real rows that are much older or newer."}
        </p>
      ) : null}
      {x ? (
        <p>
          <b>{fmtNum(x.n)}</b> rows{stray ? "" : `, usually ~${fmtNum(x.med)}`}
          {x.v != null ? (
            <>
              {" "}
              ·{" "}
              <span className="mult" style={{ background: countCss(x.v) }}>
                {fmtMult(x.n / Math.max(x.med, 1))}
              </span>
            </>
          ) : null}
        </p>
      ) : (
        <p className="muted">No complete day of data here.</p>
      )}
      {event ? (
        <p className="small">
          Count rule: <b style={{ color: event.kind === "gap" ? GAP : SPIKE_GLOW }}>{event.kind}</b> ({fmtMult(event.multiple)}, {event.cells} day{event.cells > 1 ? "s" : ""})
        </p>
      ) : null}
      {cols.length ? (
        <p className="small muted">
          Columns that differ from the rows:{" "}
          {cols.map((c) => (
            <span key={c.name}>
              <b>{c.name}</b> {fmtNum(c.n)} values (usually ~{fmtNum(c.med)}){" "}
            </span>
          ))}
        </p>
      ) : null}
      <button className="primary" onClick={onPropose}>
        Propose anomaly…
      </button>
    </>
  );
}

/** Sets how many times usual makes a spike. The thumb has a position of its own, ahead of the canvas. */
/** The page's settings, in a small modal: Esc, the backdrop or Done close it. */
function SettingsDialog({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal map-settings" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <h2>Settings</h2>
        <section className="usual">
          <h4>Spike when over usual by</h4>
          {children}
        </section>
        <p className="muted small">Kept in this browser. Empty cells are gaps at any setting.</p>
        <div className="modal-actions">
          <button className="primary" onClick={onClose} autoFocus>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function MultipleSlider({ label, value, initial, onChange }: { label: string; value: number; initial: number; onChange: (m: number) => void }) {
  const [at, setAt] = useState(value);
  const set = (m: number) => {
    setAt(m);
    onChange(m);
  };
  return (
    <div className="usual-row">
      <label>
        <span>{label}</span>
        <input type="range" min={0} max={MULTIPLES.length - 1} step={1} value={MULTIPLES.indexOf(at)} aria-valuetext={`over ${at} times usual`} onChange={(e) => set(MULTIPLES[Number(e.target.value)])} />
      </label>
      <button type="button" disabled={at === initial} title={at === initial ? "The default" : `Back to ${initial}×`} aria-label={`${label}: over ${at} times usual. Back to ${initial} times`} onClick={() => set(initial)}>
        over {at}×
      </button>
    </div>
  );
}

interface EventItem {
  key: string;
  t: string;
  day: string; // the first one
  days: number;
  kind: "spike" | "gap" | "stray";
  what: string;
  strength: number;
  /** hours: their window */
  win?: Win;
}

function EventList({ title, empty, items, spike, day, win, pick, name, onPick }: { title: string; empty?: string; items: EventItem[]; spike: string; day: string | null; win: Win | null; pick: string | null; name: (t: string) => string; onPick: (e: EventItem) => void }) {
  const [all, setAll] = useState(false);
  const FEW = 4;
  return (
    <section className="map-events">
      <h4>{title}</h4>
      {items.length ? null : <p className="muted small">{empty}</p>}
      {(all ? items : items.slice(0, FEW)).map((e) => (
        <button key={e.key} type="button" data-odd={JSON.stringify({ t: e.t, day: e.day, days: e.days, win: e.win ?? null, kind: e.kind })} aria-pressed={e.day === day && e.t === pick && (!e.win || sameWin(e.win, win))} onClick={() => onPick(e)} title={e.what}>
          {e.kind === "stray" ? <i className="stray" /> : <i style={{ borderColor: e.kind === "gap" ? GAP : spike }} />}
          <span>
            <b>{name(e.t)}</b> · {fmtDay(e.day)}
            {e.days > 1 ? `, ${e.days} days` : ""}
            <small>{e.what}</small>
          </span>
        </button>
      ))}
      {items.length > FEW ? (
        <button type="button" className="more" onClick={() => setAll(!all)}>
          {all ? "Fewer" : `All ${items.length}`}
        </button>
      ) : null}
    </section>
  );
}


function Tip({ n, x, y, w, tables, name, dayVal, value, rank, usual }: { n: Node; x: number; y: number; w: number; tables: string[]; name: (t: string) => string; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; value: (n: Node) => { n: number; med: number; v: number | null } | null | undefined; rank?: { u: number; of: string }; usual: number | null }) {
  let head = fmtDay(n.d.key);
  if (n.kind === "hour") head += ` ${pad2(n.hour!)}:00`;
  if (n.kind === "fine") head += ` ${pad2(n.hour!)}:${pad2(n.slot! * n.step!)} (+${n.step} min)`;
  let rows: [string, number, number, number | null][];
  if (n.t) {
    const v = value(n);
    rows = v ? [[n.t, v.n, usual ?? v.med, v.v]] : [];
  } else
    rows = tables.flatMap((t) => {
      const v = dayVal(t, n.d.key);
      return v ? [[t, v.n, v.med, v.v] as [string, number, number, number | null]] : [];
    });
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 290), top: y + 14 }}>
      <b>{head}</b>
      {rank ? (
        <div className="muted">
          busier than {Math.round(rank.u * 100)} % of {rank.of}
        </div>
      ) : null}
      {rows.map(([t, k, med, v]) => (
        <div key={t} className="tip-row">
          <span>{name(t)}</span>
          <span>
            {fmtNum(k)} rows{Number.isFinite(med) ? ` · usual ~${fmtNum(med)}` : ""}{" "}
            {v != null ? (
              <span className="mult" style={{ background: countCss(v) }}>
                {fmtMult(k / Math.max(med, 1))}
              </span>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

/** A span of every table: each table's rows against its usual; a name opens that table for the same span. */
