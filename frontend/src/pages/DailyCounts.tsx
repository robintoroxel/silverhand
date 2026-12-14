// Daily Counts: rows per cell of a zoomable, nested calendar, coloured by how far each cell is from usual
// (the same weekday, and hour, in the weeks around it). The levels come from the data: years or months at the
// top, then days, then, for a table busy enough, hours and finer cells (15, 5 or 1 minute).
// Click a day to read it, see the scan findings and count events on it, and propose an anomaly.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, ROWS_TRACK, type Anomaly, type CalendarPlan, type Catalog, type CountEvent, type Counts, type FineCells, type ScanState } from "../api";
import { countCss, legendGradient, legendPos } from "../shared/countScale";
import { fmtSeverity, STATUS_COLORS, toMarks, type Mark } from "../shared/findings";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { clampCam, fit, fly, prepare, useSize, zoomAt, type Box, type Camera } from "../shared/canvas";
import { countsHash, dayOf, findingHash, fitsCounts, navigate } from "../links";
import { fmtNum, isoNoZ } from "../format";
import { daysIn, dayKey, fmtDay, fmtMult, hourKey, localToUtc, MONTHS, pad2, parseDay, weekday } from "./time";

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

function fineBox(b: Box, j: number, step: number): Box {
  const [c, r] = FINE_GRID[step];
  const g = b.w * 0.012;
  const w = (b.w - (c - 1) * g) / c;
  const h = (b.h - (r - 1) * g) / r;
  return { x: b.x + (j % c) * (w + g), y: b.y + Math.floor(j / c) * (h + g), w, h };
}

// ------------------------------------------------------------------ data per table
interface TableDays {
  c: Counts;
  idx: Map<string, number>; // day key → index
  events: Map<string, CountEvent[]>; // day key → row events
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
  const [, setTick] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const [cam, setCam] = useState<Camera | null>(null);
  const [hover, setHover] = useState<{ n: Node; x: number; y: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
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
          c.starts.forEach((s, i) => idx.set(dayOf(s, c.tz), i));
          const events = new Map<string, CountEvent[]>();
          for (const e of c.events)
            if (e.track === ROWS_TRACK)
              for (let i = e.i0; i <= e.i1; i++) {
                const k = dayOf(c.starts[i], c.tz);
                events.set(k, [...(events.get(k) ?? []), e]);
              }
          const strays = new Map(c.strays.map((x) => [dayOf(x.start, c.tz), x.n]));
          return [t.name, { c, idx, events, strays }] as const;
        }),
      ),
    )
      .then((r) => setDays(Object.fromEntries(r)))
      .catch((e) => setErr(String(e.message ?? e)));
  }, [catalog]);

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
  const bound = (c: Camera): Camera => (L && size.w ? clampCam(c, L.bounds, { x: PAD, y: PAD, w: size.w - 2 * PAD, h: size.h - 2 * PAD }, size.w, size.h) : c);
  useEffect(() => {
    if (L && size.w && !cam) setCam(fit(L.bounds, size.w, size.h));
  }, [L, size, cam]);
  useEffect(() => setCam((c) => (c ? bound(c) : c)), [L, size.w, size.h]); // eslint-disable-line react-hooks/exhaustive-deps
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
    return fly(cam, bound(fit(box, size.w, size.h, 0.8)), setCam);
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

  // ---------------------------------------------------------------- the nesting
  const toScreen = (b: Box): Box => (cam && size.w ? { x: (b.x - cam.cx) * cam.s + size.w / 2, y: (b.y - cam.cy) * cam.s + size.h / 2, w: b.w * cam.s, h: b.h * cam.s } : b);
  const onScreen = (s: Box) => s.x + s.w >= 0 && s.y + s.h >= 0 && s.x <= size.w && s.y <= size.h;
  /** A table's place inside a day: a row per database, equal cells, a band on top for the day's number. */
  const tableBox = (b: Box, t: string): Box => {
    const [r, c] = grid.pos.get(t) ?? [0, 0];
    const p = b.w * 0.05;
    const top = b.h * 0.16;
    const g = b.w * 0.025;
    const w = (b.w - 2 * p - (grid.cols - 1) * g) / grid.cols;
    const h = (b.h - top - p - (grid.rows - 1) * g) / grid.rows;
    return { x: b.x + p + c * (w + g), y: b.y + top + r * (h + g), w, h };
  };
  /** Room for a table cell's name on top once it is wide enough to read. */
  const labelled = (s: Box) => s.w >= TABLE_LABEL;
  const body = (b: Box, s: Box): Box => {
    if (!labelled(s)) return b;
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
          const fb = fineBox(hb, j, step);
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
      else if (s.w >= NEST_MIN)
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

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !L || !cam || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.textBaseline = "middle";
    // years and months
    for (const y of L.years) {
      const s = toScreen({ x: y.x, y: y.top, w: 4 * MW + 3 * MGAP, h: YHEAD });
      if (!onScreen(s)) continue;
      ctx.fillStyle = "#e8eaee";
      ctx.font = `700 ${Math.min(40, Math.max(10, s.h * 0.8))}px system-ui, sans-serif`;
      ctx.textAlign = "left";
      ctx.fillText(String(y.y), s.x, s.y + s.h / 2);
    }
    for (const m of L.months) {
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
    const need = { hours: new Set<string>(), fine: [] as [string, string, number][] };
    const nodes = walk(need);
    // per (table, day): the findings on it, to outline the day or table cell and the hours they cover
    const marksOf = (n: Node) => (marksByDay.get(n.d.key) ?? []).filter((m) => !n.t || m.f.table === n.t);
    const outline = (s: Box, ms: Mark[]) => {
      if (!ms.length) return;
      const top = ms.reduce((a, b) => (b.f.severity > a.f.severity ? b : a));
      ctx.strokeStyle = STATUS_COLORS[top.status];
      ctx.lineWidth = Math.max(1.5, Math.min(4, s.w * 0.06));
      ctx.strokeRect(s.x + ctx.lineWidth / 2, s.y + ctx.lineWidth / 2, s.w - ctx.lineWidth, s.h - ctx.lineWidth);
    };
    const eventDot = (s: Box, evs: CountEvent[] | undefined) => {
      if (!evs?.length || s.w <= 6) return;
      ctx.fillStyle = evs.some((e) => e.kind === "gap") ? "#00e5ff" : "#ff9800";
      const r = Math.max(1.5, Math.min(5, s.w * 0.08));
      ctx.beginPath();
      ctx.arc(s.x + s.w - r * 1.6, s.y + r * 1.6, r, 0, Math.PI * 2);
      ctx.fill();
    };
    for (const n of nodes) {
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
          eventDot(s, n.t ? days[n.t]?.events.get(n.d.key) : tables.flatMap((t) => days[t.name]?.events.get(n.d.key) ?? []));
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
        eventDot(s, days[n.t!]?.events.get(n.d.key));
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
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.strokeRect(s.x - 2, s.y - 2, s.w + 4, s.h + 4);
    }
    if (hover) {
      const s = toScreen(hover.n.b);
      ctx.strokeStyle = "rgba(255,255,255,0.6)";
      ctx.lineWidth = 1;
      ctx.strokeRect(s.x - 0.5, s.y - 0.5, s.w + 1, s.h + 1);
    }
    // fetch what the view needs (a few at a time)
    for (const t of need.hours) {
      if (hours.current.has(t)) continue;
      hours.current.set(t, "loading");
      api
        .counts(t, "hour")
        .then((c) => {
          const idx = new Map<string, number>();
          c.starts.forEach((s, i) => idx.set(hourKey(s, c.tz), i));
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
  });

  // ---------------------------------------------------------------- interaction
  /** The deepest cell under the pointer. */
  const hitAt = (px: number, py: number): Node | null => {
    let hit: Node | null = null;
    for (const n of walk()) if (px >= n.s.x && py >= n.s.y && px < n.s.x + n.s.w && py < n.s.y + n.s.h) hit = n;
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
    fly(cam, bound(fit(box, size.w, size.h, 0.85)), setCam);
  };
  /** The hour cell a finer cell sits in (or the hour itself). */
  const toWorldHour = (n: Node): Box => walk().find((m) => m.kind === "hour" && m.d === n.d && m.t === n.t && m.hour === n.hour)?.b ?? n.b;
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      setCam((cm) => (cm && L ? bound(zoomAt(cm, e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * k * 0.0016), size.w, size.h, fit(L.bounds, size.w, size.h).s, 20000)) : cm));
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [L, size]);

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

  if (err) return <div className="empty">Couldn't load the calendar: {err}</div>;
  const unit = (x: number) => (x === 60 ? "hours" : `${x} min`);
  const levels = !plan ? "" : [plan.top === "year" ? "years" : "months", "days", ...(table ? stepsOf(table).map(unit) : ["tables"])].join(" › ");

  return (
    <div className="page-canvas">
      <div className="canvas-wrap" ref={setWrap}>
        <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)} onDoubleClick={onDouble} />
        {!plan || !Object.keys(days).length ? <div className="canvas-note">Counting rows per day…</div> : null}
        {hover ? <Tip n={hover.n} x={hover.x} y={hover.y} w={size.w} tables={tables.map((t) => t.name)} dayVal={dayVal} value={value} /> : null}
      </div>
      <aside className="side">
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
          Rows per cell ÷ the median of the same weekday (and hour) in the weeks around it. Cyan: nothing arrived. <span className="dot" style={{ background: "#ff9800" }} /> spike or{" "}
          <span className="dot" style={{ background: "#00e5ff" }} /> gap by the count rule; outline: a scan finding on row counts, in its status colour. Months behind a dashed line hold rows far outside their table's span (placeholder timestamps such as 1970-01-01), pulled in close. Scroll to zoom, drag to pan, double-click to dive, click a day to read it.
        </p>
        {selDay ? (
          <section className="side-sel">
            <h3>{fmtDay(selDay.key)}</h3>
            {table || pick ? (
              <>
                {!table ? <h4>{pick}</h4> : null}
                <DayTable t={(table ?? pick)!} k={selDay.key} dayVal={dayVal} days={days[(table ?? pick)!]} onPropose={() => propose((table ?? pick)!)} />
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

function label(ctx: CanvasRenderingContext2D, text: string, b: Box, v: number | null | undefined) {
  ctx.fillStyle = v != null && Math.abs(v) > 0.6 ? "rgba(0,0,0,0.7)" : "rgba(255,255,255,0.55)";
  ctx.font = `${Math.min(13, b.h * 0.3)}px system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.fillText(text, b.x + b.w * 0.08, b.y + b.h * 0.25);
}

function DayTable({ t, k, dayVal, days, onPropose }: { t: string; k: string; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; days?: TableDays; onPropose: () => void }) {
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
  const evs = days?.events.get(k) ?? [];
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
      {evs.length ? (
        <p className="small">
          Count rule:{" "}
          {evs.map((e, j) => (
            <span key={j}>
              <b style={{ color: e.kind === "gap" ? "#00e5ff" : "#ff9800" }}>{e.kind}</b> ({fmtMult(e.multiple)}, {e.cells} day{e.cells > 1 ? "s" : ""}){" "}
            </span>
          ))}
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

function Tip({ n, x, y, w, tables, dayVal, value }: { n: Node; x: number; y: number; w: number; tables: string[]; dayVal: (t: string, k: string) => { n: number; med: number; v: number | null } | null; value: (n: Node) => { n: number; med: number; v: number | null } | null | undefined }) {
  let head = fmtDay(n.d.key);
  if (n.kind === "hour") head += ` ${pad2(n.hour!)}:00`;
  if (n.kind === "fine") head += ` ${pad2(n.hour!)}:${pad2(n.slot! * n.step!)} (+${n.step} min)`;
  let rows: [string, number, number, number | null][];
  if (n.t) {
    const v = value(n);
    rows = v ? [[n.t, v.n, v.med, v.v]] : [];
  } else
    rows = tables.flatMap((t) => {
      const v = dayVal(t, n.d.key);
      return v ? [[t, v.n, v.med, v.v] as [string, number, number, number | null]] : [];
    });
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 290), top: y + 14 }}>
      <b>{head}</b>
      {rows.map(([t, k, med, v]) => (
        <div key={t} className="tip-row">
          <span>{t}</span>
          <span>
            {fmtNum(k)} rows · usual ~{fmtNum(med)}{" "}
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
