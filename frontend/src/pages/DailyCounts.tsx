// Daily Counts: rows per cell of a zoomable, nested calendar, coloured by how far each cell is from usual
// (the same weekday, and hour, in the weeks around it). The levels come from the data: years or months at the
// top, then days, then, for a table busy enough, hours and finer cells (15, 5 or 1 minute).
// Click a day to read it, see the scan findings and count events on it, and propose an anomaly.

import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import { api, ROWS_TRACK, type Anomaly, type CalendarPlan, type Catalog, type CountEvent, type Counts, type FineCells, type GrainCells, type ScanState } from "../api";
import { countCss, legendGradient, legendPos } from "../shared/countScale";
import { fmtSeverity, STATUS_COLORS, toMarks, type Mark } from "../shared/findings";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { clampCam, fit, fly, prepare, useSize, zoomAt, type Box, type Camera } from "../shared/canvas";
import { countsHash, dayOf, findingHash, fitsCounts, navigate } from "../links";
import { fmtNum, isoNoZ } from "../format";
import { ranker } from "../shared/rank";
import { DAY_MULTIPLE, HOUR_MULTIPLE, HOUR_RULE, MULTIPLES, oddCells, oddOf, rowEvents, strengthOf, stronger, usualAt, type Odd, type OddCells } from "./countEvents";
import { daysIn, dayKey, fmtDay, fmtMult, hourKey, hourKeys, localToUtc, MONTHS, pad2, parseDay, weekday, WEEKDAYS } from "./time";
import "@fontsource/red-hat-display/700.css";
import "@fontsource/red-hat-display/800.css";
import "@fontsource/red-hat-text/400.css";
import "@fontsource/red-hat-text/600.css";
import "./countsMap.css";

// ------------------------------------------------------------------ layout (world units)
const D = 10; // day cell
const G = 1.2; // gap between days
const MW = 7 * D + 6 * G;
const MH = 6 * D + 5 * G;
const HEAD = 9; // month label band
const MGAP = 14;
const YHEAD = 18;
const YGAP = 30;
const HOUR_MIN = 96; // px a day (or a table's cell in a day) needs before it shows hours
const FINE_MIN = 64; // px an hour cell needs before it shows finer cells
const NEST_MIN = 8; // px a day needs before "All tables" nests one cell per table in it (tables show from the first view)
const NUM_MIN = 60; // px a nested day needs for its number above the tables
const BREAK = 18; // world units between stray months (placeholder timestamps) and the rest, with a line across
const TABLE_LABEL = 34; // px a table's cell needs for its name
const FINE_GRID: Record<number, [number, number]> = { 15: [2, 2], 5: [4, 3], 1: [10, 6] };

const BG = "#0f1114";
const EMPTY = "#1b1f24"; // a cell with no rows where none are expected
const OUT = "#14161a"; // a day outside the data
const OPEN = "#121418"; // behind the children of a cell that is opened up

// ------------------------------------------------------------------ the map look
// The whole canvas is the picture: every cell coloured by its rank among the cells of its level (so the whole
// ramp is used and rhythm shows everywhere), one level coloured at a time, large faint labels for the level
// above. Cells far from usual leave the ramp: SPIKE or GAP, at the deepest level drawn, and the boxes around
// them (day, table, hour) each have a rim in that colour. Scan findings in their status colour only on request.
const MAP_BG = "#07080c";
const MAP_NONE = "#191b25"; // a cell with no data
const MAP_OUT = "#0e1016"; // a day outside the data
const MAP_NEST = 70; // px a day needs before "All tables" splits it into its tables (smaller: one blended colour)
const DISPLAY = `"Red Hat Display", system-ui, sans-serif`;
export const EMBER = ["#0a0614", "#2b0f4c", "#6b1d6e", "#b3325f", "#e8613a", "#f9a23f", "#fde7a0"];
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
// Far from usual, in the ramp's own terms: a spike is hotter than its top (white-hot, with an ember glow), a gap
// is gone cold (ash blue, the one cool colour on the map).
const SPIKE = "#ffffff";
const SPIKE_GLOW = "#ff8a3c";
const GAP = "#9cc9e6";
const GAP_GLOW = "#4f9fd6";
/** a colour as the 32-bit word of its pixel in an image */
const pixel = (rgb: number[]) => new Uint32Array(Uint8ClampedArray.of(...rgb, 255).buffer)[0];
const EMBER_PIXEL = EMBER_RGB.map(pixel);
const emberPixel = (u: number) => EMBER_PIXEL[Math.max(0, Math.min(255, Math.floor(u * 256)))];
const ODD_PIXEL = [0, ...[SPIKE, GAP].map((c) => pixel([1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))))]; // by OddCells.cells
const DIM = 0.4; // how far days with nothing odd step back while the calendar is zoomed out
const RIM_HOUR = 5; // px an hour needs before it has a rim of its own inside its table's
const RIM_HOURS = 60; // px a table's day needs before odd hours alone give it a rim (smaller: only its own colour)
const GRAIN_NEST = 16; // px a day needs before "All tables" splits it into its tables, when the finest grain shows
const GRAIN_HOUR = 40; // px an hour needs before it becomes a cell of its own (smaller: part of its day's picture)
const GRAIN_FINE = 10; // px a finer cell needs before it becomes a cell of its own (smaller: part of its hour's picture)

/**
 * The finest grain of a table, for the map look: rows per cell of every day of its span, ranked among all of
 * them. A day is drawn as one small picture, a pixel per cell: its 24 hours as 4 × 6 blocks with a pixel of gap
 * around each, every hour a block of its finer cells (an hour-only table: a 4 × 4 block of one colour).
 */
interface Grain {
  g: GrainCells;
  step: number;
  c: number; // cells across an hour block
  r: number; // and down
  slots: number; // cells a day
  first: number; // UTC ms of the first day (calendar arithmetic, not an instant)
  rank: (x: number) => number;
  /** every day's picture, in one image (a canvas per day and table is thousands of them) */
  atlas: HTMLCanvasElement;
  across: number; // pictures in a row of it
  complete: Uint8Array; // per day: 1 when it is one of the table's complete days
  /** its gaps are in the pictures from the start, its spikes once `markGrain` has set the multiple */
  odd: OddCells;
}
const dayNum = (k: string) => {
  const [y, m, d] = parseDay(k);
  return Date.UTC(y, m, d) / 864e5;
};
function makeGrain(g: GrainCells, td: TableDays): Grain {
  const [c, r] = g.step === 60 ? [4, 4] : FINE_GRID[g.step];
  const rank = ranker(g.n);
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
  const odd = oddCells(g.n, g.step, complete, dayGap, exists);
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
    if (p === undefined) colours.set(n, (p = emberPixel(rank(n))));
    return p;
  };
  const per = 60 / g.step; // cells an hour
  for (let d = 0, k = 0; d < g.days; d++) {
    const at = Math.floor(d / across) * h * atlas.width + (d % across) * w;
    for (let hr = 0; hr < 24; hr++) {
      const o = at + (1 + Math.floor(hr / 4) * (r + 1)) * atlas.width + 1 + (hr % 4) * (c + 1);
      for (let j = 0; j < per; j++, k++) {
        const p = odd.cells[k] ? ODD_PIXEL[odd.cells[k]] : colour(g.n[k]);
        if (per === 1) {
          for (let y = 0; y < r; y++) px.fill(p, o + y * atlas.width, o + y * atlas.width + c);
        } else px[o + Math.floor(j / c) * atlas.width + (j % c)] = p;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return { g, step: g.step, c, r, slots: (24 * 60) / g.step, first, rank, atlas, across, complete, odd };
}
/** Marks the grain's spikes for a multiple, and paints only the hours that changed into its pictures. */
function markGrain(gr: Grain, multiple: number) {
  if (gr.odd.multiple === multiple) return;
  const changed = gr.odd.mark(multiple);
  if (!changed.length) return;
  const ctx = gr.atlas.getContext("2d")!;
  const block = ctx.createImageData(gr.c, gr.r);
  const px = new Uint32Array(block.data.buffer);
  const { w, h } = picSize(gr);
  const per = 60 / gr.step;
  for (const at of changed) {
    for (let j = 0; j < per; j++) {
      const k = at * per + j;
      const p = gr.odd.cells[k] ? ODD_PIXEL[gr.odd.cells[k]] : emberPixel(gr.rank(gr.g.n[k]));
      if (per === 1) px.fill(p);
      else px[j] = p; // cells run across the block, row by row, as its pixels do
    }
    const d = Math.floor(at / 24);
    const hr = at % 24;
    ctx.putImageData(block, (d % gr.across) * w + 1 + (hr % 4) * (gr.c + 1), Math.floor(d / gr.across) * h + 1 + Math.floor(hr / 4) * (gr.r + 1));
  }
}
/** index of the day in the grain, or -1 */
const grainDay = (gr: Grain, k: string) => {
  const i = dayNum(k) - gr.first;
  return i >= 0 && i < gr.g.days ? i : -1;
};
const picSize = (gr: { c: number; r: number }) => ({ w: 4 * gr.c + 5, h: 6 * gr.r + 7 });
/** hour h inside a day's box, on the picture's pixel grid */
function grainHourBox(gr: Grain, b: Box, h: number): Box {
  const { w, h: hh } = picSize(gr);
  const ux = b.w / w;
  const uy = b.h / hh;
  return { x: b.x + ux * (1 + (h % 4) * (gr.c + 1)), y: b.y + uy * (1 + Math.floor(h / 4) * (gr.r + 1)), w: gr.c * ux, h: gr.r * uy };
}
/** where the day's picture sits in the atlas */
function grainPic(gr: Grain, k: string): { x: number; y: number; w: number; h: number } | null {
  const i = grainDay(gr, k);
  if (i < 0) return null;
  const { w, h } = picSize(gr);
  return { x: (i % gr.across) * w, y: Math.floor(i / gr.across) * h, w, h };
}

type Look = "classic" | "map";
type GrainLevel = "finest" | "coarser" | "days";
const GRAIN_KEY = "silverhand.counts.grain";
const LOOK_KEY = "silverhand.counts.look";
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
  /** a month of stray days only, pulled in next to the rest */
  stray?: boolean;
}

/** The line between stray months and the rest of the data. */
interface Break {
  y: number;
  x0: number;
  x1: number;
}

interface DayBox {
  key: string;
  month: MonthBox;
  b: Box; // world
  start: number; // UTC ms
  end: number;
  inData: boolean;
}

/**
 * Months laid out to fill the view. Days with rows far outside their table's span (placeholder timestamps such as
 * 1970-01-01 or 1900-01-01) get their own months, in a row just above (or below) the rest, behind a dashed line: the calendar stays as tight as the data, and the strays are in sight from the first view.
 */
function layout(plan: CalendarPlan, aspect: number): { months: MonthBox[]; days: DayBox[]; years: { y: number; x: number; top: number }[]; breaks: Break[]; bounds: Box } {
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
  // stray months: a row before the rest and a row after it
  const strayDays = new Set((plan.strays ?? []).map((c) => dayOf(c.start, plan.tz)));
  const mainKeys = new Set(list.map(([y, m]) => `${y}-${pad2(m + 1)}`));
  const strayMonths = [...new Set([...strayDays].map((k) => k.slice(0, 7)))].filter((k) => !mainKeys.has(k)).sort();
  const breaks: Break[] = [];
  const x0 = Math.min(...months.map((m) => m.x));
  const x1 = Math.max(...months.map((m) => m.x)) + MW;
  const topEdge = Math.min(...months.map((m) => m.top)) - HEAD - (plan.top === "year" ? YHEAD : 0);
  const bottomEdge = Math.max(...months.map((m) => m.top)) + MH;
  const row = (keys: string[], top: number) =>
    keys.forEach((k, i) => months.push({ y: Number(k.slice(0, 4)), m: Number(k.slice(5, 7)) - 1, x: x0 + i * (MW + MGAP), top, stray: true }));
  const before = strayMonths.filter((k) => k < firstKey.slice(0, 7));
  const after = strayMonths.filter((k) => k > lastKey.slice(0, 7));
  if (before.length) {
    const top = topEdge - BREAK - MH;
    row(before, top);
    breaks.push({ y: topEdge - BREAK / 2, x0, x1: Math.max(x1, x0 + before.length * (MW + MGAP) - MGAP) });
  }
  if (after.length) {
    row(after, bottomEdge + BREAK + HEAD);
    breaks.push({ y: bottomEdge + BREAK / 2, x0, x1: Math.max(x1, x0 + after.length * (MW + MGAP) - MGAP) });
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
        inData: mb.stray ? strayDays.has(key) : key >= firstKey && key <= lastKey,
      });
    }
  }
  const xs = months.map((m) => m.x);
  const tops = months.map((m) => m.top);
  const bounds = { x: Math.min(...xs), y: Math.min(...tops) - HEAD - (plan.top === "year" ? YHEAD : 0), w: Math.max(...xs) + MW - Math.min(...xs), h: Math.max(...tops) + MH - Math.min(...tops) + HEAD + (plan.top === "year" ? YHEAD : 0) };
  return { months, days, years, breaks, bounds };
}

/** Hour h of a day cell (4 columns × 6 rows), in the same units as the day's box. */
function hourBox(b: Box, h: number): Box {
  const p = b.w * 0.04;
  const g = b.w * 0.03;
  const w = (b.w - 2 * p - 3 * g) / 4;
  const hh = (b.h - 2 * p - 5 * g) / 6;
  return { x: b.x + p + (h % 4) * (w + g), y: b.y + p + Math.floor(h / 4) * (hh + g), w, h: hh };
}

function fineBox(b: Box, j: number, step: number, gap = 0.012): Box {
  const [c, r] = FINE_GRID[step];
  const g = b.w * gap;
  const w = (b.w - (c - 1) * g) / c;
  const h = (b.h - (r - 1) * g) / r;
  return { x: b.x + (j % c) * (w + g), y: b.y + Math.floor(j / c) * (h + g), w, h };
}

// ------------------------------------------------------------------ data per table
interface TableDays {
  c: Counts;
  idx: Map<string, number>; // day key → index
  keys: string[]; // index → day key
  strays: Map<string, number>; // day key → rows outside the table's span (placeholder timestamps)
}

interface TableHours {
  c: Counts;
  idx: Map<string, number>; // "YYYY-MM-DD HH" → index
  strays: Map<string, number>; // "YYYY-MM-DD HH" → rows outside the table's span
}

/** A cell of stray rows: nothing is usual there, so any row is as far off as the scale goes. */
const strayVal = (n: number) => ({ n, med: 0, v: Math.min(2, Math.log10(Math.max(n, 1))) });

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
  scan: ScanState | null;
  anomalies: Anomaly[];
  /** focus: one table fills each day; null: every table nested in each day */
  table: string | null;
  day: string | null;
  /** with every table shown: the table picked inside the selected day */
  pick: string | null;
  findingId: string | null;
  onCreated: () => void;
  onLink: (ids: string[], anomalyId: string) => Promise<void>;
}

export function DailyCounts({ catalog, scan, anomalies, table, day, pick, findingId, onCreated, onLink }: Props) {
  const [plan, setPlan] = useState<CalendarPlan | null>(null);
  const [days, setDays] = useState<Record<string, TableDays>>({});
  const hours = useRef(new Map<string, TableHours | "loading">());
  const fine = useRef(new Map<string, FineCells | "loading">());
  const [tick, setTick] = useState(0); // data in the refs above arrived: draw again
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null); // the hovered cell's outline, so that hovering does not redraw everything
  const [cam, setCam] = useState<Camera | null>(null);
  const [hover, setHover] = useState<{ n: Node; x: number; y: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [look, setLookState] = useState<Look>(() => (localStorage.getItem(LOOK_KEY) === "map" ? "map" : "classic"));
  const setLook = (l: Look) => {
    localStorage.setItem(LOOK_KEY, l);
    setLookState(l);
    setCam(null); // refit to the new canvas
  };
  const map = look === "map";
  /** map look: colour by rank among the level's cells ("rows") or by rows ÷ usual, as the classic look does */
  const [paint, setPaint] = useState<"rows" | "usual">("rows");
  const [showFindings, setShowFindings] = useState(false);
  const [panelMin, setPanelMin] = useState(false);
  const rankColour = map && paint === "rows";
  /**
   * map look, rows colour: the grain drawn inside every day from the first view, per table: its finest cells,
   * one level coarser (the default: orders 15 min instead of 5, an hour-only table its days), or days for all
   */
  const [grainLevel, setGrainLevelState] = useState<GrainLevel>(() => {
    const g = localStorage.getItem(GRAIN_KEY);
    return g === "finest" || g === "days" ? g : "coarser";
  });
  const setGrainLevel = (g: GrainLevel) => {
    localStorage.setItem(GRAIN_KEY, g);
    setGrainLevelState(g);
  };
  const stepFor = (t: string): number | null => {
    const steps = plan?.tables[t]?.steps ?? [];
    const i = grainLevel === "days" ? -1 : steps.length - 1 - (grainLevel === "coarser" ? 1 : 0);
    return i >= 0 ? steps[i] : null;
  };
  /** how many times usual makes a spike: of a day, and (map look, rows colour) of an hour */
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
  const grains = useRef(new Map<string, Grain | "loading">()); // by "table|step"
  const making = useRef<Promise<void>>(Promise.resolve());
  const grainOf = (t: string): Grain | null => {
    const step = rankColour ? stepFor(t) : null;
    const g = step ? grains.current.get(`${t}|${step}`) : undefined;
    return g && g !== "loading" ? g : null;
  };
  const nestPx = map ? (rankColour ? GRAIN_NEST : MAP_NEST) : NEST_MIN;
  const tz = plan?.tz ?? "UTC";
  const tables = useMemo(() => [...catalog.tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [catalog]);
  // "All tables": one row per database inside a day, tables in catalog order
  const grid = useMemo(() => {
    const dbs = [...new Set(tables.map((t) => t.database ?? "default"))];
    const pos = new Map<string, [number, number]>();
    dbs.forEach((db, r) => tables.filter((t) => (t.database ?? "default") === db).forEach((t, c) => pos.set(t.name, [r, c])));
    return { pos, rows: dbs.length, cols: Math.max(1, ...dbs.map((db) => tables.filter((t) => (t.database ?? "default") === db).length)) };
  }, [tables]);

  useEffect(() => {
    api.calendar().then(setPlan).catch((e) => setErr(String(e.message ?? e)));
    Promise.all(
      catalog.tables.map((t) =>
        api.counts(t.name, "day").then((c) => {
          const idx = new Map<string, number>();
          const keys = c.starts.map((s) => dayOf(s, c.tz));
          keys.forEach((k, i) => idx.set(k, i));
          const strays = new Map(c.strays.map((x) => [dayOf(x.start, c.tz), x.n]));
          return [t.name, { c, idx, keys, strays }] as const;
        }),
      ),
    )
      .then((r) => setDays(Object.fromEntries(r)))
      .catch((e) => setErr(String(e.message ?? e)));
  }, [catalog]);

  useEffect(() => {
    if (!rankColour || !plan || !Object.keys(days).length) return;
    for (const t of catalog.tables) {
      const step = stepFor(t.name);
      const key = `${t.name}|${step}`;
      if (!step || grains.current.has(key)) continue;
      grains.current.set(key, "loading");
      api
        .countsGrain(t.name, step)
        .then((g) => {
          // one picture at a time, with room for the browser in between: they tend to arrive together
          const made = making.current.then(() => new Promise<void>((done) => setTimeout(done))).then(() => void grains.current.set(key, makeGrain(g, days[t.name])));
          making.current = made.catch(() => {});
          return made;
        })
        .catch(() => grains.current.delete(key))
        .finally(() => setTick((x) => x + 1));
    }
  }, [rankColour, plan, catalog, grainLevel, days]); // eslint-disable-line react-hooks/exhaustive-deps

  const L = useMemo(() => (plan ? layout(plan, size.w && size.h ? size.w / size.h : 2) : null), [plan, size.w > 0 && size.h > 0 ? Math.round((size.w / size.h) * 4) : 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const dayByKey = useMemo(() => new Map((L?.days ?? []).map((d) => [d.key, d])), [L]);

  // findings that fit this page (row counts: spikes, gaps), per day
  const marks = useMemo(() => toMarks((scan?.findings ?? []).filter(fitsCounts), anomalies), [scan, anomalies]);
  const marksByDay = useMemo(() => {
    const m = new Map<string, Mark[]>();
    for (const mk of marks)
      for (const d of L?.days ?? []) if (d.start < mk.f.end && d.end > mk.f.start) m.set(d.key, [...(m.get(d.key) ?? []), mk]);
    return m;
  }, [marks, L]);

  // first view: the whole span; a link to a day or finding flies there. The calendar can't be dragged out of
  // view: zoomed out it stays centred, zoomed in its edges stop at the canvas's edges.
  const PAD = 16;
  // the map look's floating panel covers the left of the canvas: the calendar fits into the rest
  const padL = map && !panelMin && size.w > 900 ? 372 : 0;
  const bound = (c: Camera): Camera => (L && size.w ? clampCam(c, L.bounds, { x: PAD + padL, y: PAD, w: size.w - 2 * PAD - padL, h: size.h - 2 * PAD }, size.w, size.h) : c);
  /** the whole span, in the part of the canvas the panel leaves free */
  const whole = (): Camera => {
    const c = fit(L!.bounds, size.w - padL, size.h);
    return { ...c, cx: c.cx - padL / 2 / c.s };
  };
  useEffect(() => {
    if (L && size.w && !cam) setCam(whole());
  }, [L, size, cam]);
  useEffect(() => setCam((c) => (c ? bound(c) : c)), [L, size.w, size.h, padL]); // eslint-disable-line react-hooks/exhaustive-deps
  const flown = useRef<string | null>(null);
  const target = findingId ? (marks.find((m) => m.f.id === findingId)?.f ?? null) : null;
  useEffect(() => {
    if (!L || !cam || !size.w) return;
    const k = target ? `f:${target.id}` : day ? `d:${day}` : null;
    if (!k || flown.current === k) return;
    flown.current = k;
    if (target && dayOf(target.start, tz) !== day) {
      // keep the focus as it is; with every table shown, pick the finding's table inside the day
      navigate(countsHash({ table, day: dayOf(target.start, tz), pick: table ? null : target.table, finding: target.id }), true);
      return;
    }
    const d = dayByKey.get(day ?? "");
    if (!d) return;
    const vis = cam.s * D;
    if (vis > 40 && Math.abs((d.b.x - cam.cx) * cam.s) < size.w / 2 && Math.abs((d.b.y - cam.cy) * cam.s) < size.h / 2) return; // already in view
    const box = { x: d.month.x - D, y: d.month.top - HEAD, w: MW + 2 * D, h: MH + HEAD + D };
    return fly(cam, bound(fit(box, size.w, size.h, 0.8)), setCam, map ? 550 : undefined);
  }, [L, cam, size, day, target, table, tz, dayByKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- values
  const dayVal = (t: string, k: string): { n: number; med: number; v: number | null } | null => {
    const td = days[t];
    const i = td?.idx.get(k);
    if (td === undefined) return null;
    if (i === undefined) return td.strays.has(k) ? strayVal(td.strays.get(k)!) : null;
    const r = td.c.tracks[ROWS_TRACK];
    return { n: r.n[i], med: r.median[i], v: r.value[i] };
  };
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
  const hourData = (t: string): TableHours | null => {
    const h = hours.current.get(t);
    return h && h !== "loading" ? h : null;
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
      const hk = `${n.d.key} ${pad2(n.hour!)}`;
      const i = th?.idx.get(hk);
      if (th && i === undefined && th.strays.has(hk)) return strayVal(th.strays.get(hk)!);
      if (!th || i === undefined) return undefined;
      const r = th.c.tracks[ROWS_TRACK];
      return { n: r.n[i], med: r.median[i], v: r.value[i] };
    }
    const fc = fine.current.get(fineKey(t, n.d.key, n.step!));
    if (!fc || fc === "loading") return undefined;
    const i = n.hour! * (60 / n.step!) + n.slot!;
    return { n: fc.n[i], med: fc.median[i], v: fc.value[i] };
  };

  // ---------------------------------------------------------------- ranks (map look)
  // Each table's cells are ranked against that table's cells of the same level: days among its days, hours among
  // its hours, finer cells (as rows per hour) among its hours. A day of "All tables" is the mean of its tables'
  // ranks, re-ranked among the days, so the blend spreads over the whole ramp too.
  const dayRank = useMemo(() => new Map(Object.entries(days).map(([t, td]) => [t, ranker(td.c.tracks[ROWS_TRACK]?.n ?? [])])), [days]);
  const hourRanks = useRef(new WeakMap<TableHours, (x: number) => number>());
  const hourRank = (th: TableHours) => {
    let r = hourRanks.current.get(th);
    if (!r) hourRanks.current.set(th, (r = ranker(th.c.tracks[ROWS_TRACK]?.n ?? [])));
    return r;
  };
  const blend = useMemo(() => {
    const raw = new Map<string, number>();
    for (const d of L?.days ?? []) {
      if (!d.inData) continue;
      let s = 0;
      let k = 0;
      for (const t of tables) {
        const x = dayVal(t.name, d.key);
        const r = dayRank.get(t.name);
        if (x && r) {
          s += r(x.n);
          k++;
        }
      }
      if (k) raw.set(d.key, s / k);
    }
    const r = ranker([...raw.values()]);
    return new Map([...raw].map(([k, v]) => [k, r(v)]));
  }, [L, days, dayRank, tables]); // eslint-disable-line react-hooks/exhaustive-deps
  /** the cell's rank, 0…1; undefined: no data (yet) */
  const rankOf = (n: Node): number | undefined => {
    if (n.kind === "day" && !n.t) return blend.get(n.d.key);
    const x = value(n);
    if (!x) return undefined;
    if (n.kind === "day" || n.kind === "table") return dayRank.get(n.t!)?.(x.n);
    const gr = grainOf(n.t!);
    if (gr) return n.kind === "fine" || gr.step === 60 ? gr.rank(x.n) : undefined; // an hour of finer cells is drawn as its picture
    const th = hourData(n.t!);
    if (!th) return undefined;
    return hourRank(th)(n.kind === "fine" ? x.n * (60 / n.step!) : x.n);
  };

  // ---------------------------------------------------------------- far from usual (map look)
  /** What is odd about each table's day: its count event, else a scan finding on its rows, else stray rows. */
  const oddDays = useMemo(() => {
    const m = new Map<string, Odd>(); // "table|day"
    const put = (k: string, o: Odd) => m.set(k, stronger(m.get(k), o)!);
    for (const [t, td] of Object.entries(days)) {
      const r = td.c.tracks[ROWS_TRACK];
      for (const [k, e] of events.get(t)!.byDay) put(`${t}|${k}`, { kind: e.kind, strength: strengthOf(r.n[td.idx.get(k)!], r.median[td.idx.get(k)!]) });
      for (const [k, n] of td.strays) if (!td.idx.has(k)) put(`${t}|${k}`, { kind: "spike", strength: strengthOf(n, 0) });
    }
    for (const [k, ms] of marksByDay) {
      const d = dayByKey.get(k);
      for (const { f, status } of ms) {
        if (!d || status === "dismissed" || status === "rejected") continue;
        // not a day the finding only just reaches into
        if (Math.min(f.end, d.end) - Math.max(f.start, d.start) < Math.min(f.end - f.start, d.end - d.start) / 4) continue;
        if (!m.has(`${f.table}|${k}`)) m.set(`${f.table}|${k}`, { kind: f.direction === "down" ? "gap" : "spike", strength: 0.3 });
      }
    }
    return m;
  }, [days, events, marksByDay, dayByKey]);
  /** the day rule's word on a table's whole day: what colours a cell, where a finding on part of its rows only gives a rim */
  const dayIsOdd = (t: string, k: string): Odd | null => (events.get(t)?.byDay.has(k) || (days[t]?.strays.has(k) && !days[t].idx.has(k)) ? (oddDays.get(`${t}|${k}`) ?? null) : null);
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
    if (!gr || di < 0 || gr.step === 60 || (n.s.w * gr.c) / picSize(gr).w < RIM_HOUR) return [];
    const per = 60 / gr.step;
    const out: [Box, Odd][] = [];
    for (let h = 0; h < 24; h++) {
      const o = gr.odd.hours.get(di * 24 + h);
      const at = (di * 24 + h) * per;
      if (o && gr.odd.cells.subarray(at, at + per).includes(0)) out.push([grainHourBox(gr, n.s, h), o]);
    }
    return out;
  };
  /** rows usual in a cell of the grain, for the tooltip */
  const usualOf = (n: Node): number | null => {
    const gr = n.t && (n.kind === "hour" || n.kind === "fine") ? grainOf(n.t) : null;
    const di = gr ? grainDay(gr, n.d.key) : -1;
    if (!gr || di < 0 || !gr.complete[di]) return null;
    const per = 60 / gr.step;
    if (n.kind === "fine") return usualAt(gr.g.n, gr.slots, gr.complete, di, n.hour! * per + n.slot!);
    return usualAt(gr.odd.hourly, 24, gr.complete, di, n.hour!);
  };

  // ---------------------------------------------------------------- the nesting
  const toScreen = (b: Box): Box => (cam && size.w ? { x: (b.x - cam.cx) * cam.s + size.w / 2, y: (b.y - cam.cy) * cam.s + size.h / 2, w: b.w * cam.s, h: b.h * cam.s } : b);
  const onScreen = (s: Box) => s.x + s.w >= 0 && s.y + s.h >= 0 && s.x <= size.w && s.y <= size.h;
  /** A table's place inside a day: a row per database, equal cells, a band on top for the day's number. */
  const tableBox = (b: Box, t: string): Box => {
    const [r, c] = grid.pos.get(t) ?? [0, 0];
    const p = b.w * 0.05;
    const top = map ? p : b.h * 0.16; // the map look labels the day across it, faintly, instead of in a band
    const g = b.w * 0.025;
    const w = (b.w - 2 * p - (grid.cols - 1) * g) / grid.cols;
    const h = (b.h - top - p - (grid.rows - 1) * g) / grid.rows;
    return { x: b.x + p + c * (w + g), y: b.y + top + r * (h + g), w, h };
  };
  /** Room for a table cell's name on top once it is wide enough to read. */
  const labelled = (s: Box) => s.w >= TABLE_LABEL;
  const body = (b: Box, s: Box): Box => {
    if (map || !labelled(s)) return b;
    const band = Math.min(b.h * 0.18, 20 / (cam?.s ?? 1));
    return { x: b.x, y: b.y + band, w: b.w, h: b.h - band };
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
      const s = toScreen(b);
      const gr = grainOf(t);
      if (gr) {
        // the finest grain: hours become cells of their own once they are big enough, finer cells after them
        if ((s.w * gr.c) / picSize(gr).w < GRAIN_HOUR || grainDay(gr, d.key) < 0) return;
        parent.open = true;
        for (let h = 0; h < 24; h++) {
          const hb = grainHourBox(gr, b, h);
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
        const hb = hourBox(b, h);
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
          const fb = fineBox(hb, j, step, map ? 0 : undefined);
          out.push({ kind: "fine", d, t, b: fb, s: toScreen(fb), hour: h, slot: j, step });
        }
      }
    };
    for (const d of L.days) {
      const s = toScreen(d.b);
      if (!onScreen(s)) continue;
      const dn: Node = { kind: "day", d, t: table ?? undefined, b: d.b, s };
      out.push(dn);
      if (!d.inData) continue;
      if (table) inner(table, d, d.b, dn);
      else if (s.w >= nestPx)
        for (const t of tables) {
          const tb = tableBox(d.b, t.name);
          const ts = toScreen(tb);
          if (!onScreen(ts)) continue;
          const tn: Node = { kind: "table", d, t: t.name, b: tb, s: ts };
          out.push(tn);
          inner(t.name, d, body(tb, ts), tn);
        }
    }
    return out;
  };

  // The cells in view are walked again only when one of these changes; the picture is drawn again for a new
  // view, or when what marks its cells changes. Neither for the hovered cell.
  const view = useMemo(() => {
    const need = { hours: new Set<string>(), fine: [] as [string, string, number][] };
    return { nodes: walk(need), need };
  }, [L, cam, size, plan, days, tables, table, look, paint, grainLevel, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  // the labels' web font may arrive after the first picture
  useEffect(() => {
    const on = () => setTick((x) => x + 1);
    document.fonts.addEventListener("loadingdone", on);
    return () => document.fonts.removeEventListener("loadingdone", on);
  }, []);

  // ---------------------------------------------------------------- draw (map look)
  /** The short name of a cell, written inside it once it has room. */
  const cellName = (n: Node, long: boolean): string => {
    const [y, m, d] = parseDay(n.d.key);
    if (n.kind === "day") return long ? `${WEEKDAYS[weekday(y, m, d)]} ${d} ${MONTHS[m]}` : String(d);
    if (n.kind === "table") return n.t!;
    if (n.kind === "hour") return `${pad2(n.hour!)}:00`;
    return `${long ? pad2(n.hour!) : ""}:${pad2(n.slot! * n.step!)}`;
  };
  const drawMap = (ctx: CanvasRenderingContext2D, nodes: Node[], outline: (s: Box, ms: Mark[]) => void, marksOf: (n: Node) => Mark[]) => {
    if (!L || !cam) return;
    // [text, x, y, px, alpha, colour]
    const labels: [string, number, number, number, number, string][] = [];
    const dimmed: Box[] = [];
    let picked: Box | null = null;
    // strongest with the whole calendar in view, gone once a day is big enough to read
    const dim = rankColour ? DIM * Math.max(0, Math.min(1, (160 - cam.s * D) / 100)) : 0;
    const rims: [Box, Odd, boolean?][] = []; // drawn last: they reach into the gaps between the boxes
    const fitText = (text: string, w: number, px: number) => Math.min(px, (w * 0.86) / (0.56 * Math.max(1, text.length)));
    /** a label for the level above the coloured cells: large, faint, across the whole block */
    const faint = (text: string, s: Box, colour = "255,255,255") => {
      const px = fitText(text, s.w, Math.min(s.h * 0.32, 150));
      if (px >= 22) labels.push([text, s.x + s.w / 2, s.y + s.h / 2, px, 0.26, colour]);
    };
    // only the deepest opened level gets a faint label (the level right above the coloured cells)
    const depth = (n: Node) => (n.kind === "day" ? 0 : n.kind === "table" ? 1 : n.kind === "hour" ? 2 : 3);
    const isOpen = (n: Node) => !!n.open || (n.kind === "day" && !n.t && n.s.w >= nestPx);
    const deepest = Math.max(-1, ...nodes.filter(isOpen).map(depth));
    const dayPx = cam.s * D;
    const daysAreCells = dayPx < (table && !rankColour ? HOUR_MIN : MAP_NEST);
    // months (and years) while the days are the cells
    if (daysAreCells)
      for (const m of L.months) {
        const s = toScreen({ x: m.x, y: m.top, w: MW, h: MH });
        if (!onScreen(s)) continue;
        if (s.w >= 60) faint(`${MONTHS[m.m]}${s.w > 240 || m.stray ? ` ${m.y}` : ""}`, s, m.stray ? "255,183,77" : undefined);
      }
    if (L.years.length && dayPx * 7 < 60)
      for (const y of L.years) {
        const s = toScreen({ x: y.x, y: y.top, w: 4 * MW + 3 * MGAP, h: YHEAD + 3 * (MH + HEAD) + 2 * MGAP });
        if (onScreen(s)) faint(String(y.y), s);
      }
    for (const n of nodes) {
      const s = n.s;
      if (n.kind === "day" && !n.d.inData) {
        ctx.fillStyle = MAP_OUT;
        ctx.fillRect(s.x, s.y, s.w, s.h);
        continue;
      }
      const nested = n.kind === "day" && !n.t && s.w >= nestPx;
      const open = isOpen(n);
      if (open) {
        // its children carry the colour; only a dark ground marks the block
        ctx.fillStyle = "#0d0f15";
        ctx.fillRect(s.x, s.y, s.w, s.h);
        if (depth(n) === deepest) faint(cellName(n, true), s);
      } else {
        const gr = n.t ? grainOf(n.t) : null;
        const pic = gr && (n.kind === "day" || n.kind === "table" || (n.kind === "hour" && gr.step < 60)) ? grainPic(gr, n.d.key) : null;
        let fill: string;
        if (pic && gr) {
          // the day's picture (or the hour's block of it): smooth when shrunk, crisp cells when enlarged
          ctx.fillStyle = "#0d0f15";
          ctx.fillRect(s.x, s.y, s.w, s.h);
          ctx.imageSmoothingEnabled = n.kind === "hour" ? s.w < gr.c : s.w < picSize(gr).w;
          ctx.imageSmoothingQuality = "low";
          if (n.kind === "hour") {
            const h = n.hour!;
            ctx.drawImage(gr.atlas, pic.x + 1 + (h % 4) * (gr.c + 1), pic.y + 1 + Math.floor(h / 4) * (gr.r + 1), gr.c, gr.r, s.x, s.y, s.w, s.h);
          } else ctx.drawImage(gr.atlas, pic.x, pic.y, pic.w, pic.h, s.x, s.y, s.w, s.h);
          fill = "";
        } else if (rankColour) {
          const u = rankOf(n);
          const o = oddAt(n);
          fill = o ? (o.kind === "gap" ? GAP : SPIKE) : u === undefined ? MAP_NONE : ember(u);
        } else {
          const x = value(n);
          fill = x === undefined || x === null || x.v == null ? MAP_NONE : countCss(x.v);
        }
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fillRect(s.x, s.y, s.w, s.h);
        }
        if (s.w >= 46 && s.h >= 22) {
          const text = cellName(n, false);
          const px = fitText(text, s.w, Math.max(11, Math.min(26, s.w * 0.16, s.h * 0.4)));
          if (px >= 9) labels.push([text, s.x + s.w / 2, s.y + s.h / 2, px, 0.92, "255,255,255"]);
        }
      }
      const rim = rimOf(n);
      if (rim) {
        rims.push([s, rim, n.kind === "table"]);
        rims.push(...hourRims(n));
      }
      if (dim > 0 && n.kind === "day" && !(n.t ? [n.t] : tables.map((t) => t.name)).some((t) => oddDays.has(`${t}|${n.d.key}`))) dimmed.push(s);
      if (showFindings) {
        if (n.kind === "day" && !nested) {
          outline(s, marksOf(n));
        } else if (n.kind === "table") {
          outline(s, marksOf(n));
        } else if (n.kind === "hour") {
          const th = hourData(n.t!);
          const i = th?.idx.get(`${n.d.key} ${pad2(n.hour!)}`);
          if (th && i !== undefined) outline(s, marksOf(n).filter((m) => m.f.start < th.c.ends[i] && m.f.end > th.c.starts[i]));
        }
      }
      if (n.kind === "table" && pick === n.t && day === n.d.key) picked = s;
    }
    ctx.fillStyle = `rgba(7,8,12,${dim})`; // MAP_BG
    for (const s of dimmed) ctx.fillRect(s.x, s.y, s.w, s.h);
    const dpr = window.devicePixelRatio || 1; // shadows are in device px
    for (const [s, o, inset] of rims) {
      // a halo, wider the further from usual, around a fine line that stays findable on a day of a few px
      const far = 0.5 + 0.5 * Math.min(2, o.strength);
      const lw = Math.max(1, Math.min(2.5, s.w * 0.04));
      const gap = o.kind === "gap";
      if (inset) {
        // a dark line between the rim and its cell: a busy cell is cream or white itself and would merge with it
        const k = Math.max(1, Math.min(3, s.w * 0.06));
        ctx.globalAlpha = 1;
        ctx.shadowBlur = 0;
        ctx.strokeStyle = MAP_BG;
        ctx.lineWidth = k;
        ctx.strokeRect(s.x + k / 2, s.y + k / 2, s.w - k, s.h - k);
      }
      ctx.globalAlpha = Math.min(1, 0.5 + 0.5 * o.strength); // a finding on part of the rows: fainter than a count event
      ctx.strokeStyle = gap ? GAP : rankColour ? SPIKE : countCss(1.2);
      ctx.shadowColor = gap ? GAP_GLOW : SPIKE_GLOW;
      ctx.shadowBlur = Math.max(3, Math.min(26, s.w * 0.25)) * far * dpr; // small boxes inside others: a small glow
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
    if (picked) corners(ctx, picked);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const [text, x, y, px, a, colour] of labels) {
      ctx.font = `${a < 0.5 ? 800 : 700} ${px}px ${DISPLAY}`;
      if (a > 0.5) {
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(0,0,0,0.55)";
        ctx.strokeText(text, x, y);
      }
      ctx.fillStyle = `rgba(${colour},${a})`;
      ctx.fillText(text, x, y);
    }
  };

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !L || !cam || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    ctx.fillStyle = map ? MAP_BG : BG;
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.textBaseline = "middle";
    // years and months (the map look labels them across their blocks instead)
    if (!map) for (const y of L.years) {
      const s = toScreen({ x: y.x, y: y.top, w: 4 * MW + 3 * MGAP, h: YHEAD });
      if (!onScreen(s)) continue;
      ctx.fillStyle = "#e8eaee";
      ctx.font = `700 ${Math.min(40, Math.max(10, s.h * 0.8))}px system-ui, sans-serif`;
      ctx.textAlign = "left";
      ctx.fillText(String(y.y), s.x, s.y + s.h / 2);
    }
    if (!map) for (const m of L.months) {
      const s = toScreen({ x: m.x, y: m.top - HEAD, w: MW, h: HEAD });
      if (!onScreen(s) || s.w < 30) continue;
      ctx.font = `600 ${Math.min(28, Math.max(9, s.h * 0.62))}px system-ui, sans-serif`;
      ctx.textAlign = "left";
      ctx.fillStyle = m.stray ? "#ffb74d" : "#aab0ba";
      ctx.fillText(`${MONTHS[m.m]}${L.years.length && !m.stray ? "" : ` ${m.y}`}`, s.x, s.y + s.h * 0.45);
    }
    // the line between stray months and the rest
    for (const br of L.breaks) {
      const a = toScreen({ x: br.x0, y: br.y, w: br.x1 - br.x0, h: 0 });
      if (a.y < -20 || a.y > size.h + 20) continue;
      ctx.strokeStyle = "rgba(255,183,77,0.55)";
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(a.x + a.w, a.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const { nodes, need } = view;
    // the grains drawn below, with their spikes marked for the slider's multiple
    for (const t of table ? [table] : tables.map((x) => x.name)) {
      const gr = grainOf(t);
      if (gr) markGrain(gr, hourMultiple);
    }
    // per (table, day): the findings on it, to outline the day or table cell and the hours they cover
    const marksOf = (n: Node) => (marksByDay.get(n.d.key) ?? []).filter((m) => !n.t || m.f.table === n.t);
    const outline = (s: Box, ms: Mark[]) => {
      if (!ms.length) return;
      const top = ms.reduce((a, b) => (b.f.severity > a.f.severity ? b : a));
      ctx.strokeStyle = STATUS_COLORS[top.status];
      ctx.lineWidth = Math.max(1.5, Math.min(4, s.w * 0.06));
      ctx.strokeRect(s.x + ctx.lineWidth / 2, s.y + ctx.lineWidth / 2, s.w - ctx.lineWidth, s.h - ctx.lineWidth);
    };
    const eventDot = (s: Box, on: CountEvent | CountEvent[] | undefined) => {
      const evs = on ? [on].flat() : [];
      if (!evs.length || s.w <= 6) return;
      ctx.fillStyle = evs.some((e) => e.kind === "gap") ? "#00e5ff" : "#ff9800";
      const r = Math.max(1.5, Math.min(5, s.w * 0.08));
      ctx.beginPath();
      ctx.arc(s.x + s.w - r * 1.6, s.y + r * 1.6, r, 0, Math.PI * 2);
      ctx.fill();
    };
    if (map) drawMap(ctx, nodes, outline, marksOf);
    else for (const n of nodes) {
      const s = n.s;
      if (n.kind === "day" && !n.d.inData) {
        ctx.fillStyle = OUT;
        ctx.fillRect(s.x, s.y, s.w, s.h);
        continue;
      }
      const x = value(n);
      ctx.fillStyle = x === undefined || x === null ? (n.kind === "day" && !n.t ? EMPTY : OUT) : x.v == null ? EMPTY : countCss(x.v);
      ctx.fillRect(s.x, s.y, s.w, s.h);
      if (n.open) {
        // its children carry the colour; keep a thin rim of its own so the parent still reads
        const r = Math.max(2, Math.min(6, s.w * 0.02));
        ctx.fillStyle = OPEN;
        ctx.fillRect(s.x + r, s.y + r, s.w - 2 * r, s.h - 2 * r);
      }
      const nested = n.kind === "day" && !n.t && s.w >= NEST_MIN;
      if (n.kind === "day") {
        if (nested) {
          // the tables carry their own outlines and dots; the day keeps a dim frame and its number
          ctx.fillStyle = "rgba(0,0,0,0.45)";
          ctx.fillRect(s.x, s.y, s.w, s.h);
        } else {
          eventDot(s, (n.t ? [n.t] : tables.map((t) => t.name)).flatMap((t) => events.get(t)?.byDay.get(n.d.key) ?? []));
          outline(s, marksOf(n));
        }
        if (nested ? s.w >= NUM_MIN : s.w > 22 && s.w < HOUR_MIN) {
          ctx.fillStyle = "rgba(255,255,255,0.6)";
          ctx.font = `${Math.min(13, s.w * (nested ? 0.07 : 0.28))}px system-ui, sans-serif`;
          ctx.textAlign = "left";
          ctx.fillText(nested && s.w > 160 ? fmtDay(n.d.key) : String(Number(n.d.key.slice(8))), s.x + s.w * 0.05, s.y + s.h * (nested ? 0.08 : 0.2));
        } else if (s.w >= HOUR_MIN) {
          ctx.fillStyle = "rgba(255,255,255,0.7)";
          ctx.font = `600 ${Math.min(14, s.w * 0.05)}px system-ui, sans-serif`;
          ctx.textAlign = "left";
          ctx.fillText(fmtDay(n.d.key), s.x, s.y - 8);
        }
      } else if (n.kind === "table") {
        eventDot(s, events.get(n.t!)?.byDay.get(n.d.key));
        outline(s, marksOf(n));
        if (labelled(s)) {
          const big = s.w >= 110 && x;
          ctx.fillStyle = x?.v != null && Math.abs(x.v) > 0.6 ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.75)";
          ctx.font = `${Math.min(13, Math.max(8, s.w * 0.11))}px system-ui, sans-serif`;
          ctx.textAlign = "left";
          const room = Math.floor((s.w - 8) / (Math.min(13, Math.max(8, s.w * 0.11)) * 0.55));
          const name = n.t!.length > room ? n.t!.slice(0, Math.max(3, room - 1)) + "…" : n.t!;
          ctx.fillText(big ? `${name} · ${fmtNum(x!.n)} · ${fmtMult(x!.n / Math.max(x!.med, 1))}`.slice(0, room + 3) : name, s.x + 4, s.y + Math.min(s.h * 0.09, 10) + 2);
        }
        if (pick === n.t && day === n.d.key) {
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 1.5;
          ctx.strokeRect(s.x - 1.5, s.y - 1.5, s.w + 3, s.h + 3);
        }
      } else if (n.kind === "hour") {
        const th = hourData(n.t!)!;
        const i = th.idx.get(`${n.d.key} ${pad2(n.hour!)}`);
        if (i !== undefined) {
          const a = th.c.starts[i];
          const e = th.c.ends[i];
          outline(s, marksOf(n).filter((m) => m.f.start < e && m.f.end > a));
        }
        if (s.w > 26 && !(s.w >= FINE_MIN && fineStep(n.t!, s.w))) label(ctx, pad2(n.hour!), s, x?.v);
      } else if (s.w > 34) label(ctx, `:${pad2(n.slot! * n.step!)}`, s, x?.v);
    }
    // the selected day
    const sel = day ? dayByKey.get(day) : undefined;
    if (sel) {
      const s = toScreen(sel.b);
      if (map) corners(ctx, s);
      else {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.strokeRect(s.x - 2, s.y - 2, s.w + 4, s.h + 4);
      }
    }
    // fetch what the view needs (a few at a time)
    for (const t of need.hours) {
      if (hours.current.has(t)) continue;
      hours.current.set(t, "loading");
      api
        .counts(t, "hour")
        .then((c) => {
          const idx = new Map<string, number>();
          hourKeys(c.starts, c.tz).forEach((k, i) => idx.set(k, i));
          hours.current.set(t, { c, idx, strays: new Map(c.strays.map((x) => [hourKey(x.start, c.tz), x.n])) });
        })
        .catch(() => hours.current.delete(t))
        .finally(() => setTick((x) => x + 1));
    }
    for (const [t, k, s] of need.fine.filter(([t, k, s]) => !fine.current.has(fineKey(t, k, s))).slice(0, 6)) {
      fine.current.set(fineKey(t, k, s), "loading");
      api
        .countsFine(t, k, s)
        .then((fc) => fine.current.set(fineKey(t, k, s), fc))
        .catch(() => fine.current.delete(fineKey(t, k, s)))
        .finally(() => setTick((x) => x + 1));
    }
  }, [view, day, pick, showFindings, marksByDay, dayByKey, dayRank, blend, events, oddDays, hourMultiple]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const c = over.current;
    const ctx = c && size.w ? prepare(c, size.w, size.h) : null;
    if (!ctx) return;
    ctx.clearRect(0, 0, size.w, size.h);
    if (!hover) return;
    const s = toScreen(hover.n.b);
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(s.x - 0.5, s.y - 0.5, s.w + 1, s.h + 1);
  }, [hover, cam, size]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- interaction
  /** The deepest cell under the pointer. */
  const hitAt = (px: number, py: number): Node | null => {
    let hit: Node | null = null;
    for (const n of view.nodes) if (px >= n.s.x && py >= n.s.y && px < n.s.x + n.s.w && py < n.s.y + n.s.h) hit = n;
    return hit && (hit.kind !== "day" || hit.d.inData) ? hit : null;
  };

  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!cam) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        setCam(bound({ ...g.cam, cx: g.cam.cx - dx / g.cam.s, cy: g.cam.cy - dy / g.cam.s }));
        setHover(null);
        return;
      }
    }
    const n = hitAt(e.clientX - r.left, e.clientY - r.top);
    setHover(n ? { n, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const n = hitAt(e.clientX - r.left, e.clientY - r.top);
    if (!n) return navigate(countsHash({ table }), true);
    navigate(countsHash({ table, day: n.d.key, pick: table ? null : (n.t ?? null) }), true);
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
      ds.w < 40
        ? { x: d.month.x - D, y: d.month.top - HEAD, w: MW + 2 * D, h: MH + HEAD + D }
        : n.kind === "day"
          ? { x: d.b.x - D * 0.1, y: d.b.y - D * 0.15, w: D * 1.2, h: D * 1.3 }
          : n.kind === "table"
            ? n.b
            : n.kind === "hour" || n.kind === "fine"
              ? toWorldHour(n)
              : n.b;
    fly(cam, bound(fit(box, size.w, size.h, 0.85)), setCam, map ? 550 : undefined);
  };
  /** The hour cell a finer cell sits in (or the hour itself). */
  const toWorldHour = (n: Node): Box => view.nodes.find((m) => m.kind === "hour" && m.d === n.d && m.t === n.t && m.hour === n.hour)?.b ?? n.b;
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      setCam((cm) => (cm && L ? bound(zoomAt(cm, e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * k * 0.0016), size.w, size.h, whole().s, 20000)) : cm));
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [L, size, padL]); // eslint-disable-line react-hooks/exhaustive-deps

  // map look: zoom buttons and keys (+ − 0 and the arrows)
  const camRef = useRef(cam);
  camRef.current = cam;
  const flyTo = (to: Camera) => camRef.current && fly(camRef.current, bound(to), setCam, 550);
  const zoomBy = (f: number) => {
    const c = camRef.current;
    if (c && L) flyTo({ ...c, s: Math.max(whole().s, Math.min(20000, c.s * f)) });
  };
  const home = () => L && flyTo(whole());
  useEffect(() => {
    if (!map) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "SELECT" || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || proposal) return;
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
  const dayMarks = selDay ? (marksByDay.get(selDay.key) ?? []).filter((m) => !table || m.f.table === table).sort((a, b) => Number(b.f.table === pick) - Number(a.f.table === pick)) : [];
  const propose = (t: string) => {
    if (!selDay) return;
    const ti = catalog.tables.find((x) => x.name === t)!;
    const x = dayVal(t, selDay.key);
    const fs = (marksByDay.get(selDay.key) ?? []).filter((m) => m.f.table === t).map((m) => m.f);
    setProposal({
      table: t,
      predicate: { table: t, time: { column: ti.x, start: isoNoZ(selDay.start), end: isoNoZ(selDay.end) } },
      title: x && x.v != null ? `${t}: ${fmtNum(x.n)} rows on ${fmtDay(selDay.key)} (usually ~${fmtNum(x.med)})` : `${t} on ${fmtDay(selDay.key)}`,
      columns: [],
      snapshot: { source: "daily-counts", day: selDay.key, tz, rows: x?.n ?? null, usual: x?.med ?? null, multiple: x ? x.n / Math.max(x.med, 1) : null },
      findings: fs,
    });
  };

  // the events the rims show: count events, then findings, then stray rows, each strongest first; a run of days is one entry
  const foundList = useMemo(() => {
    const found: { item: EventItem; start: number; end: number }[] = [];
    for (const { f, status } of marks) {
      if ((table && f.table !== table) || status === "dismissed" || status === "rejected") continue;
      // the day most of it is on, which is the one with the rim
      const on = (L?.days ?? []).filter((d) => d.start < f.end && d.end > f.start).sort((a, b) => Math.min(f.end, b.end) - Math.max(f.start, b.start) - (Math.min(f.end, a.end) - Math.max(f.start, a.start)))[0];
      if (on) found.push({ item: { key: f.id, t: f.table, day: on.key, days: 1, kind: f.direction === "down" ? "gap" : "spike", what: f.text, strength: f.severity, finding: f.id }, start: f.start, end: f.end });
    }
    return found;
  }, [marks, table, L]);
  const eventList = useMemo(() => {
    const out: EventItem[] = [];
    const strays: EventItem[] = [];
    for (const [t, td] of Object.entries(days)) {
      if (table && t !== table) continue;
      for (const e of events.get(t)!.list)
        out.push({ key: `${t}|${e.start}`, t, day: td.keys[e.i0], days: e.cells, kind: e.kind, what: e.kind === "gap" ? `no rows, usually ~${fmtNum(e.median)}` : `${fmtMult(e.multiple)} usual`, strength: strengthOf(e.n / e.cells, e.median / e.cells) });
      for (const [k, n] of td.strays) if (!td.idx.has(k)) strays.push({ key: `${t}|${k}`, t, day: k, days: 1, kind: "spike", what: `${fmtNum(n)} rows far from the rest`, strength: strengthOf(n, 0) });
    }
    // not the findings that are the same event
    const found = foundList.filter((x) => !events.get(x.item.t)?.list.some((e) => e.start < x.end && e.end > x.start)).map((x) => x.item);
    const by = (a: EventItem, b: EventItem) => b.strength - a.strength;
    return [...out.sort(by), ...found.sort(by), ...strays.sort(by)];
  }, [days, events, foundList, table]);
  /** Select an event's day and fly through the nesting to its table's cell. */
  const goTo = (e: EventItem) => {
    const d = dayByKey.get(e.day);
    if (!d || !size.w) return;
    flown.current = e.finding ? `f:${e.finding}` : `d:${e.day}`; // instead of the flight to the month
    navigate(countsHash({ table, day: e.day, pick: table ? null : e.t, finding: e.finding }), true);
    const c = fit(table ? d.b : tableBox(d.b, e.t), size.w - padL, size.h, 0.7);
    flyTo({ ...c, cx: c.cx - padL / 2 / c.s });
  };

  if (err) return <div className="empty">Couldn't load the calendar: {err}</div>;
  const unit = (x: number) => (x === 60 ? "hours" : `${x} min`);
  const levels = !plan ? "" : [plan.top === "year" ? "years" : "months", "days", ...(table ? stepsOf(table).map(unit) : ["tables"])].join(" › ");

  // map look: where the centre of the view is, and what the coloured cells are
  let crumb = "";
  let cellsAre = "";
  if (map && cam && L && plan && size.w) {
    const { nodes } = view;
    const fines = nodes.filter((n) => n.kind === "fine");
    const shown = (table ? [table] : tables.map((t) => t.name)).map(grainOf).filter((g): g is Grain => !!g);
    if (shown.length) {
      // the finest grain is drawn from the first view
      const step = Math.min(...shown.map((g) => g.step));
      cellsAre = step === 60 ? "hours" : `${step}-minute cells`;
    } else cellsAre = fines.length ? `${Math.min(...fines.map((n) => n.step!))}-minute cells` : nodes.some((n) => n.kind === "hour") ? "hours" : nodes.some((n) => n.kind === "table") ? "tables" : "days";
    const c = hitAt(size.w / 2, size.h / 2);
    if (c) {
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
    if (!rankColour) return undefined;
    const u = rankOf(n);
    if (u === undefined) return undefined;
    const gr = n.t ? grainOf(n.t) : null;
    const of = !n.t ? "days, all tables blended" : n.kind === "hour" ? `${n.t}'s hours` : n.kind === "fine" ? (gr ? `${n.t}'s ${n.step}-minute cells` : `${n.t}'s hours (as rows per hour)`) : `${n.t}'s days`;
    return { u, of };
  };

  return (
    <div className={`page-canvas${map ? " map" : ""}`}>
      <div className="canvas-wrap" ref={setWrap}>
        <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)} onDoubleClick={onDouble} />
        <canvas ref={over} className="over" />
        {!plan || !Object.keys(days).length ? <div className="canvas-note">Counting rows per day…</div> : null}
        {hover ? <Tip n={hover.n} x={hover.x} y={hover.y} w={size.w} tables={tables.map((t) => t.name)} dayVal={dayVal} value={value} rank={rankFor(hover.n)} usual={usualOf(hover.n)} /> : null}
        {map && crumb ? (
          <div className="map-crumb">
            {crumb}
            <small>cells are {cellsAre}</small>
          </div>
        ) : null}
      </div>
      <aside className={map ? `side map-panel${panelMin ? " min" : ""}` : "side"}>
        {map ? (
          <div className="map-head">
            <h1>Daily Counts</h1>
            <button type="button" onClick={() => setPanelMin(!panelMin)}>
              {panelMin ? "Show" : "Hide"}
            </button>
          </div>
        ) : null}
        <div className="look-switch">
          <button type="button" aria-pressed={!map} onClick={() => setLook("classic")}>
            Classic
          </button>
          <button type="button" aria-pressed={map} onClick={() => setLook("map")}>
            Map
          </button>
        </div>
        <section className="usual">
          <h4>Far from usual</h4>
          <MultipleSlider label="Days" value={dayMultiple} initial={DAY_MULTIPLE} onChange={setDayMultiple} />
          {rankColour ? <MultipleSlider label="Hours" value={hourMultiple} initial={HOUR_MULTIPLE} onChange={setHourMultiple} /> : null}
        </section>
        {map && Object.keys(days).length ? <EventList items={eventList} multiple={dayMultiple} spike={rankColour ? SPIKE : countCss(1.2)} day={day} pick={table ?? pick} onPick={goTo} /> : null}
        {map ? (
          <>
            <div className="map-lab">Colour</div>
            <div className="map-seg">
              <button type="button" aria-pressed={paint === "rows"} onClick={() => setPaint("rows")}>
                Rows
              </button>
              <button type="button" aria-pressed={paint === "usual"} onClick={() => setPaint("usual")}>
                × usual
              </button>
            </div>
            {paint === "rows" ? (
              <>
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
                    <i style={{ background: GAP }} /> gap
                  </span>
                  <span>
                    <i className="rim" /> one inside
                  </span>
                </div>
                <p className="muted small">Each cell is ranked among the cells of its level: a table's days among its days, its hours among its hours. A day of all tables blends their ranks.</p>
              </>
            ) : null}
            {paint === "rows" ? (
              <>
                <div className="map-lab">Grain inside each day</div>
                <div className="map-seg three">
                  {(
                    [
                      ["finest", "Finest"],
                      ["coarser", "One coarser"],
                      ["days", "Days"],
                    ] as [GrainLevel, string][]
                  ).map(([g, name]) => (
                    <button key={g} type="button" aria-pressed={grainLevel === g} onClick={() => setGrainLevel(g)}>
                      {name}
                    </button>
                  ))}
                </div>
                <p className="muted small">
                  {tables
                    .map((t) => {
                      const st = stepFor(t.name);
                      return `${t.name} ${st === null ? "days" : st === 60 ? "hours" : `${st} min`}`;
                    })
                    .join(" · ")}
                </p>
              </>
            ) : null}
            <label className="map-check">
              <input type="checkbox" checked={showFindings} onChange={(e) => setShowFindings(e.target.checked)} /> Scan findings, in their status colour
            </label>
            <div className="map-bar">
              <button type="button" onClick={() => zoomBy(2.5)}>
                Zoom in
              </button>
              <button type="button" onClick={() => zoomBy(1 / 2.5)}>
                Zoom out
              </button>
              <button type="button" onClick={home}>
                Whole span
              </button>
            </div>
          </>
        ) : null}
        <label className="side-row">
          <span className="muted small">Table</span>
          <select value={table ?? ""} onChange={(e) => navigate(countsHash({ table: e.target.value || null, day }), true)}>
            <option value="">All tables, nested in each day</option>
            {tables.map((t) => (
              <option key={t.name} value={t.name}>
                {t.database}.{t.schema}.{t.name}
              </option>
            ))}
          </select>
        </label>
        {(() => {
          const about = (
            <>
        <p className="muted small">
          Levels: <b>{levels}</b>
          {table && plan ? (
            <> · decided from the data: {fmtNum(plan.tables[table]?.rows_per_active_hour)} rows per active hour on average, finer cells only while they still average 5 rows.</>
          ) : plan ? (
            <>
              {" "}
              · each day holds one cell per table (a row per database); zoom into a table for as deep as its data goes:{" "}
              {tables.map((t, i) => (
                <span key={t.name}>
                  {i ? ", " : ""}
                  {t.name} {stepsOf(t.name).length ? unit(stepsOf(t.name)[stepsOf(t.name).length - 1]) : "days"}
                </span>
              ))}
              .
            </>
          ) : null}
        </p>
        <div className="legend-bar" style={{ background: legendGradient() }} />
        <div className="legend-ticks small muted">
          {[0.05, 0.3, 1, 3, 10, 100].map((m) => (
            <span key={m} style={{ left: `${legendPos(m)}%` }}>
              {m < 1 ? m : `${m}×`}
            </span>
          ))}
        </div>
        <p className="muted small">
          Rows per cell ÷ the median of the same weekday (and hour) in the weeks around it. Cyan: nothing arrived.{" "}
          {map ? (
            <>
              A glowing rim marks a box with a spike or gap inside (by rows: white-hot for a spike, ash blue for a gap): a brighter, wider glow means further from usual, days with nothing to see step back while zoomed out, and rims nest, from the day to the table to the hour, down to the cell itself. Days get one by the count rule (over {dayMultiple}×, or empty), a row-count finding of the scan, or stray rows; spikes of single hours (over {hourMultiple}×) show in their own cell and, zoomed in, around their hour and table. The sliders set both multiples; empty cells, findings and stray rows are marked at any setting. A finding on one group of rows, such as one carrier, only has the rim: the table's total hides it.{" "}
            </>
          ) : (
            <>
              <span className="dot" style={{ background: "#ff9800" }} /> spike or <span className="dot" style={{ background: "#00e5ff" }} /> gap by the count rule (over {dayMultiple}×, set by the slider, or empty); outline: a scan finding on row counts, in its status colour.{" "}
            </>
          )}
          Months behind a dashed line hold rows far outside their table's span (placeholder timestamps such as 1970-01-01), pulled in close. Scroll to zoom, drag to pan, double-click to dive, click a day to read it.
        </p>
            </>
          );
          return map ? (
            <details className="map-about">
              <summary>How to read it</summary>
              {about}
            </details>
          ) : (
            about
          );
        })()}
        {selDay ? (
          <section className="side-sel">
            <h3>{fmtDay(selDay.key)}</h3>
            {table || pick ? (
              <>
                {!table ? <h4>{pick}</h4> : null}
                <DayTable t={(table ?? pick)!} k={selDay.key} dayVal={dayVal} days={days[(table ?? pick)!]} event={events.get((table ?? pick)!)?.byDay.get(selDay.key)} onPropose={() => propose((table ?? pick)!)} />
              </>
            ) : null}
            {table ? null : (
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
                          <a href={countsHash({ day: selDay.key, pick: t.name })} title="Pick this table's day">
                            {t.name}
                          </a>{" "}
                          <a className="muted" href={countsHash({ table: t.name, day: selDay.key })} title={`Show only ${t.name}, every day filled with it`}>
                            ⤢
                          </a>
                        </td>
                        <td className="num">{x ? fmtNum(x.n) : "–"}</td>
                        <td className="num">{x ? fmtNum(x.med) : "–"}</td>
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
                          <button className="small" onClick={() => propose(t.name)} title={`Propose an anomaly on ${t.name} for this day`}>
                            Propose…
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <FindingList title="Scan findings on this day" marks={dayMarks} tz={tz} hl={findingId} />
          </section>
        ) : (
          <FindingList
            title="Row-count findings"
            marks={marks.filter((m) => !table || m.f.table === table).sort((a, b) => a.f.start - b.f.start)}
            tz={tz}
            hl={findingId}
            onPick={(m) => navigate(countsHash({ table, day: dayOf(m.f.start, tz), pick: table ? null : m.f.table, finding: m.f.id }), true)}
            empty={scan?.findings.length ? "None: the scan flagged no spikes or gaps here." : "Run the tests on the Anomalies page to see findings here."}
          />
        )}
      </aside>
      {proposal ? (
        <ProposeDialog
          p={proposal}
          table={catalog.tables.find((t) => t.name === proposal.table)!}
          onCancel={() => setProposal(null)}
          onDone={async (a, ids) => {
            setProposal(null);
            if (ids.length) await onLink(ids, a.anomaly_id);
            onCreated();
          }}
        />
      ) : null}
    </div>
  );
}

/** The selection in the map look: corner marks just outside the box, as a full outline means a spike or gap. */
function corners(ctx: CanvasRenderingContext2D, s: Box) {
  const o = Math.max(3, Math.min(7, s.w * 0.04));
  const a = Math.max(4, Math.min(22, s.w * 0.16));
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [x, y, dx, dy] of [
    [s.x - o, s.y - o, 1, 1],
    [s.x + s.w + o, s.y - o, -1, 1],
    [s.x - o, s.y + s.h + o, 1, -1],
    [s.x + s.w + o, s.y + s.h + o, -1, -1],
  ]) {
    ctx.moveTo(x + dx * a, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * a);
  }
  ctx.stroke();
}

function label(ctx: CanvasRenderingContext2D, text: string, b: Box, v: number | null | undefined) {
  ctx.fillStyle = v != null && Math.abs(v) > 0.6 ? "rgba(0,0,0,0.7)" : "rgba(255,255,255,0.55)";
  ctx.font = `${Math.min(13, b.h * 0.3)}px system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.fillText(text, b.x + b.w * 0.08, b.y + b.h * 0.25);
}

function DayTable({ t, k, dayVal, days, event, onPropose }: { t: string; k: string; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; days?: TableDays; event?: CountEvent; onPropose: () => void }) {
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
      {stray ? (
        <p className="small" style={{ color: "#ffb74d" }}>
          Far outside the rest of the table's data ({dayOf(days!.c.starts[0], days!.c.tz)} – {dayOf(days!.c.ends[days!.c.ends.length - 1] - 1, days!.c.tz)}): a placeholder timestamp, such as the Unix epoch or a default date, more likely than real rows. Nothing is usual on this day.
        </p>
      ) : null}
      {x ? (
        <p>
          <b>{fmtNum(x.n)}</b> rows, usually ~{fmtNum(x.med)}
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
          Count rule: <b style={{ color: event.kind === "gap" ? "#00e5ff" : "#ff9800" }}>{event.kind}</b> ({fmtMult(event.multiple)}, {event.cells} day{event.cells > 1 ? "s" : ""})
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
  kind: "spike" | "gap";
  what: string;
  strength: number;
  finding?: string;
}

function EventList({ items, multiple, spike, day, pick, onPick }: { items: EventItem[]; multiple: number; spike: string; day: string | null; pick: string | null; onPick: (e: EventItem) => void }) {
  const [all, setAll] = useState(false);
  const FEW = 4;
  return (
    <section className="map-events">
      <h4>Spikes and gaps</h4>
      {items.length ? null : <p className="muted small">None: no day is over {multiple}× or empty, and the scan has no row-count findings here.</p>}
      {(all ? items : items.slice(0, FEW)).map((e) => (
        <button key={e.key} type="button" aria-pressed={e.day === day && e.t === pick} onClick={() => onPick(e)} title={e.what}>
          <i style={{ borderColor: e.kind === "gap" ? GAP : spike }} />
          <span>
            <b>{e.t}</b> · {fmtDay(e.day)}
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

function FindingList({ title, marks, tz, hl, onPick, empty }: { title: string; marks: Mark[]; tz: string; hl: string | null; onPick?: (m: Mark) => void; empty?: string }) {
  return (
    <section className="side-findings">
      <h4>{title}</h4>
      {marks.length ? (
        <ul className="flist">
          {marks.map((m) => (
            <li key={m.f.id} className={hl === m.f.id ? "hl" : ""}>
              <span className="dot" style={{ background: m.color }} title={m.status} />
              <span className="flist-text" onClick={() => onPick?.(m)} style={{ cursor: onPick ? "pointer" : undefined }}>
                <span className="muted">{m.f.table} · {dayOf(m.f.start, tz)}</span> {m.f.test_label} {fmtSeverity(m.f.severity)} · {m.f.text}
              </span>
              <a href={findingHash(m.f)} title="Open the finding on the Anomalies page">
                ↗
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">{empty ?? "None."}</p>
      )}
    </section>
  );
}

function Tip({ n, x, y, w, tables, dayVal, value, rank, usual }: { n: Node; x: number; y: number; w: number; tables: string[]; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; value: (n: Node) => { n: number; med: number; v: number | null } | null | undefined; rank?: { u: number; of: string }; usual: number | null }) {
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
          <span>{t}</span>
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
