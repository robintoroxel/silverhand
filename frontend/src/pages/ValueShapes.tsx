// Value Shapes: every column over time, drawn as fits its type (strips of numbers and timestamps: valueStrips.ts).
// Text: each value reduced to its shape (A capitals, a lower case, 9 digits), one river per column, one stacked bar per period (day, week or month, from the data's span). The river shows true shares and
// stays quiet: usual shapes in dark slate, nulls as darker gaps on top. Rare shapes have a lane of their own above
// it, in hot colours (one hue per shape) and on a log scale, so a single value shows too. Click a bar to read that period
// and flag it for review. The panel lists what is odd in the periods in view.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Catalog, type ShapeColumn, type ShapeProfile, type ValueHistogram } from "../api";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { ProposalList } from "../shared/ProposalList";
import { MarkCard, type Card } from "../shared/MarkCard";
import { drawMark, hitMark, markTitle, overlaps, shown as shownProposal, useProposals, winOf, type Mark, type ProposalInfo } from "../shared/proposals";
import { cutText, prepare, useSize, useViewKeys, useWheel } from "../shared/canvas";
import { Controls, CTL_SELECT } from "../shared/Controls";
import { Scrollbar } from "../shared/Scrollbar";
import { countsHash, dayOf, fmtSeg, navigate, segText, shapesHash, type SharedProps, type Win } from "../links";
import { fmtWin, SelectionPanel, selPredicate } from "../shared/SelectionPanel";
import { laneWhere, useSplits } from "../shared/segments";
import { ViewBar } from "../shared/ViewBar";
import { brief, fmtNum, fmtPct, isoNoZ, longDecimals, shapeName } from "../format";
import { fmtDay } from "./time";
import { COARSE, drawStrip, layStrips, readStrip, repeatsAt, scaleOf, type Strip } from "./valueStrips";
import { LoadingNote } from "../shared/LoadingNote";
import { ValueFilter, type Band, type BandKind } from "./ValueFilter";
import { drawHistogram, HIST_GAP, HIST_H, readHistogram, useFilters, useHistograms } from "./valueHistogram";

const LW = 200; // label column, px
const AXIS = 16; // the dates along the top, px
const MIN_PERIODS = 6; // the closest zoom: periods in view
const PIN = 26; // the name of the table at the top, once its own header is scrolled away
const TH = 32; // table header row
/** Periods in view after a link flies in: six weeks of days, half a year of weeks, a year of months. */
const LINK_SPAN: Record<string, number> = { day: 42, week: 26, month: 12 };
/** A span from a link is kept while it shows at most this many times the periods a flight to a selection shows. */
const SPAN_KEEP = 2.5;
/** Heights of a column: the lane of rare shapes, the river under it, and both. Tall enough to read, so only a few
 * tables are in view and the others are a scroll away. */
interface Size {
  lane: number;
  river: number;
  /** what is under them: numbers, timestamps, nulls, distinct values */
  strips: Strip[];
  h: number;
}
const SMALL = { lane: 20, river: 36 }; // usual shapes only
const BIG = { lane: 48, river: 44 }; // has a rare shape or a placeholder
const NAME_H = 34; // the name and what is under it, where a column has neither lane nor river
function sizeOf(col: Col, loud: boolean): Size {
  const s = loud ? BIG : SMALL;
  const lane = col.c.shapes.length ? s.lane : 0;
  const river = col.c.shapes.length && !col.c.bands ? s.river : 0; // a number's shapes are in its lane and its panel
  const { strips, h } = layStrips(col.c, lane + river);
  return { lane, river, strips, h: Math.max(h, NAME_H) };
}
const RG = 10; // gap above a column
const HIST_RG = 22; // and above one with a histogram, which must not read as part of the column over it
const FH = 22; // the line that stands for a table's quiet columns
const DOUBLE = 260; // ms a click waits for a second one before the filter opens
const RARE_W = 3; // px a rare bar is wide at least
const MONO = "13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const BG = "#0f1114";
const NULL = "#050607";
const HOLD = "#f4f1ff"; // likely placeholders
const SLATE = ["#7d8a9c", "#5d6b7e", "#9aa6b6", "#4a5566", "#b4bfcc", "#3d4654"];
const HOT = ["#ff5252", "#ffab40", "#ffe040", "#ff4fa3", "#d46bff", "#40c4ff", "#69f0ae", "#ff7a45"];
const QUIET = ["#39414d", "#282e37", "#48515f", "#1f242b", "#556070", "#30363f"]; // SLATE, stepped back

interface Col {
  c: ShapeColumn;
  id: string; // table.column
  counts: Float64Array[]; // per shape, per period
  nonnull: Float64Array;
  color: string[]; // per shape
  quiet: string[]; // the same, with the usual shapes stepped back
  rareAt: Float64Array; // values in a rare shape, per period
  rare: boolean; // has a rare shape anywhere
  /** everything odd per period: rare shapes, numbers and lags far outside their usual range, repeated ids */
  oddAt: Float64Array;
  odd: boolean;
  /** the parts of it: numbers and lags far outside their range, and repeated ids, per period */
  lagAt: Float64Array;
  repAt: Map<number, number>;
  order: number[]; // drawing order: usual by size, then rare
  hold: ReadonlySet<string>; // values that are likely placeholders
  holdAt: Set<number>; // the periods with one
}

function prepCols(p: ShapeProfile): Col[] {
  const n = p.starts.length;
  return p.columns.map((c) => {
    const counts = c.shapes.map((s) => {
      const a = new Float64Array(n);
      for (const [i, k] of s.cells) a[i] = k;
      return a;
    });
    const nonnull = Float64Array.from(c.nonnull);
    let u = 0;
    let r = 0;
    const color = c.shapes.map((s) => (s.usual ? SLATE[u++ % SLATE.length] : HOT[r++ % HOT.length]));
    u = 0;
    const quiet = c.shapes.map((s, i) => (s.usual ? QUIET[u++ % QUIET.length] : color[i]));
    const rareAt = new Float64Array(n);
    c.shapes.forEach((s, j) => s.usual || counts[j].forEach((k, i) => (rareAt[i] += k)));
    const lagAt = new Float64Array(n);
    for (const l of [...(c.bands ? [c.bands] : []), ...(c.times?.lags ?? [])]) for (const [i, k] of [...l.below, ...l.above]) lagAt[i] += k;
    const repAt = repeatsAt(c);
    const oddAt = rareAt.slice();
    lagAt.forEach((k, i) => (oddAt[i] += k));
    for (const [i, k] of repAt) oddAt[i] += k;
    const idx = c.shapes.map((_, i) => i);
    const order = [...idx.filter((i) => c.shapes[i].usual), ...idx.filter((i) => !c.shapes[i].usual)];
    const hold = new Set(c.placeholders.map((p) => p.value));
    const holdAt = new Set(c.placeholders.flatMap((p) => p.cells.map(([i]) => i)));
    return { c, id: `${c.table}.${c.column}`, counts, nonnull, color, quiet, rareAt, rare: c.shapes.some((s) => !s.usual), oddAt, odd: oddAt.some((k) => k > 0), lagAt, repAt, order, hold, holdAt };
  });
}

/** A value as written in a lane: short, and with quotes where its spaces would not show. */
function written(v: string): string {
  const d = longDecimals(v);
  if (d) return `${brief(v)} (${d} decimals)`;
  const t = v.length > 24 ? `${v.slice(0, 23)}…` : v;
  return v === "" || v !== v.trim() || /\s\s/.test(v) ? `“${t}”` : t;
}

/** A placeholder as written: quoted where nothing of it would show. */
const holdText = (v: string) => (v.trim() === "" ? "empty text" : written(v));

/** The line of a table's quiet columns (ids, flags and text with nothing odd): `cols` are the ones it stands for. */
type Fold = { kind: "fold"; table: string; cols: Col[]; open: boolean; y: number };
type Row = { kind: "table"; table: string; y: number } | Fold | { kind: "col"; col: Col; size: Size; y: number; /** room above y for the histogram of a column with filters, else 0 */ hist: number };

/** What a fold line says. Nulls are named: they are gaps in a river, and folding must not hide them. */
function foldText(r: Fold): string {
  const nulls = r.cols.filter((c) => c.c.rows.some((n, i) => n > c.nonnull[i])).map((c) => c.c.column);
  const what = `${r.open ? "▾" : "▸"} ${r.cols.length} ${r.cols.length === 1 ? "column" : "columns"} with nothing odd`;
  return `${what}${nulls.length ? ` (some nulls in ${nulls.join(", ")})` : ""}${r.open ? "" : `: ${r.cols.map((c) => c.c.column).join(", ")}`}`;
}

const CHIP = "placeholder?";
const CHIP_FONT = "700 10px system-ui, sans-serif";
/** The badge of a likely placeholder, its left edge at x, centred on y: solid, as nothing else on the page is. Returns its width. */
function drawChip(ctx: CanvasRenderingContext2D, x: number, y: number): number {
  ctx.save();
  ctx.font = CHIP_FONT;
  const w = ctx.measureText(CHIP).width + 10;
  ctx.fillStyle = HOLD;
  ctx.beginPath();
  ctx.roundRect(x, y - 7, w, 14, 4);
  ctx.fill();
  ctx.fillStyle = BG;
  ctx.textAlign = "left";
  ctx.fillText(CHIP, x + 5, y + 0.5);
  ctx.restore();
  return w;
}

interface Props {
  catalog: Catalog;
  table: string | null;
  column: string | null;
  day: string | null;
}

export function ValueShapes({ catalog, table, column, day, win, seg, split, against, span, onSpan }: Props & SharedProps) {
  const [prof0, setProf] = useState<ShapeProfile | null>(null);
  // the selected table kept to a segment: its rivers drawn from its rows only
  const splits = useSplits(table);
  const segKey = seg ? fmtSeg(seg) : "";
  const [segProf, setSegProf] = useState<{ key: string; p: ShapeProfile } | null>(null);
  const segWant = table && seg ? `${table}\u0000${segKey}` : null;
  useEffect(() => {
    if (!segWant || segProf?.key === segWant) return;
    let live = true;
    api
      .shapesOf(table!, laneWhere(catalog.tables.find((x) => x.name === table), seg))
      .then((p) => live && setSegProf({ key: segWant, p }))
      .catch((e) => live && setErr(String(e.message ?? e)));
    return () => {
      live = false;
    };
  }, [segWant, catalog.generation]); // eslint-disable-line react-hooks/exhaustive-deps
  /** the profile drawn: the selected table's columns those of its segment, once they are there */
  const segLoading = !!segWant && segProf?.key !== segWant;
  const prof = useMemo(() => {
    if (!prof0 || !segWant || segProf?.key !== segWant) return prof0;
    const at = prof0.columns.findIndex((c) => c.table === table);
    const rest = prof0.columns.filter((c) => c.table !== table);
    return { ...prof0, columns: [...rest.slice(0, Math.max(0, at)), ...segProf.p.columns, ...rest.slice(Math.max(0, at))] };
  }, [prof0, segProf, segWant, table]);
  /** a table's name, and the segment it is kept to */
  const tableLabel = (t: string) => (t === table && seg && !segLoading ? `${t} · only ${segText(seg)}` : t);
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState<{ x0: number; x1: number; y: number } | null>(null);
  const [hover, setHover] = useState<{ col: Col; i: number; strip: Strip | null; f: number; x: number; y: number } | null>(null);
  const [bright, setBright] = useState(false);
  const [onlyRare, setOnlyRare] = useState(() => localStorage.getItem("sh.shapes.onlyRare") === "1");
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set()); // tables whose quiet columns are shown
  const [overFold, setOverFold] = useState<string | null>(null);
  const [overMark, setOverMark] = useState(false);
  const { list: proposals } = useProposals();
  const marks = useRef<Mark[]>([]); // the GitHub marks drawn, for clicks
  const [card, setCard] = useState<Card | null>(null); // a clicked mark's proposals, read before leaving for GitHub
  const [proposal, setProposal] = useState<Proposal | null>(null);
  /** the value filter's column, and the band it opened with (a placeholder's notch); n tells openings apart */
  const [filter, setFilter] = useState<{ table: string; column: string; start: { kind: BandKind; value: number; n: number } | null } | null>(null);
  const [overHist, setOverHist] = useState<{ col: Col; x: number; y: number } | null>(null);
  /** Ctrl+drag across a column's periods: the span it will select */
  const [sweep, setSweep] = useState<{ col: Col; a: number; b: number } | null>(null);
  useEffect(() => localStorage.setItem("sh.shapes.onlyRare", onlyRare ? "1" : "0"), [onlyRare]);

  useEffect(() => {
    setProf(null);
    setSegProf(null);
    api.shapes().then(setProf).catch((e) => setErr(String(e.message ?? e)));
  }, [catalog.generation]);
  const tz = prof?.tz ?? "UTC";
  const n = prof?.starts.length ?? 0;
  const cols = useMemo(() => (prof ? prepCols(prof) : []), [prof]);
  // one scale for every lane, so that bursts compare between columns
  const most = useMemo(() => cols.reduce((m, c) => c.rareAt.reduce((a, b) => Math.max(a, b), m), 1), [cols]);
  const colorOf = (col: Col, j: number) => (bright ? col.color : col.quiet)[j];

  const filters = useFilters(catalog.dataset);
  const rows = useMemo(() => {
    const out: Row[] = [];
    let y = AXIS;
    const add = (col: Col) => {
      const size = sizeOf(col, col.rare || col.hold.size > 0);
      const hist = filters.of(col.id).length ? HIST_H + HIST_GAP : 0;
      const top = (hist ? HIST_RG : RG) + hist;
      out.push({ kind: "col", col, size, y: y + top, hist });
      y += top + size.h;
    };
    for (const name of new Set(cols.map((c) => c.c.table))) {
      const open = !onlyRare && opened.has(name);
      const all = cols.filter((c) => c.c.table === name);
      // the selected column is never folded away; in an open group it keeps its place
      const isOdd = (c: Col) => c.odd || c.hold.size > 0;
      const loud = all.filter((c) => isOdd(c) || filters.of(c.id).length > 0 || (!onlyRare && (c.c.bands || c.c.times)) || (!open && c.id === `${table}.${column}`));
      const quiet = all.filter((c) => !loud.includes(c));
      if (onlyRare && !loud.length) continue;
      out.push({ kind: "table", table: name, y });
      y += TH;
      loud.forEach(add);
      if (onlyRare || !quiet.length) continue;
      out.push({ kind: "fold", table: name, cols: quiet, open, y: y + RG });
      y += RG + FH;
      if (open) quiet.forEach(add);
    }
    return { list: out, h: y + 12 };
  }, [cols, onlyRare, opened, table, column, filters.all]); // eslint-disable-line react-hooks/exhaustive-deps

  // a link's day may be any day: the period that holds it (on weeks or months, a period's label is its first day)
  const dayAt = prof && day ? periodOfDay(prof, day) : -1;
  const sel = useMemo(() => {
    const col = cols.find((c) => c.c.table === table && c.c.column === column);
    return col ? { col, i: dayAt } : null;
  }, [cols, table, column, dayAt]);
  /** The periods a selected window covers, where it is more than one. */
  const winPeriods = prof && win ? ([periodOf(prof, win[0]), periodOf(prof, win[1] - 1)] as const) : null;
  /** A table's day without a column (a link from another page): marked on each of its columns, read in the panel. */
  const tableDay = !sel && table && dayAt >= 0 && cols.some((c) => c.c.table === table) ? { table, i: dayAt } : null;
  /** A span of every table, carried from another page: a window and its first day, no table. */
  const allSpan = !table && dayAt >= 0 && !!winPeriods;
  /** each table's rows and odd values in that span, the most odd values first */
  const spanTables = useMemo(() => {
    if (!allSpan || !winPeriods) return [];
    const [a, b] = winPeriods;
    const by = new Map<string, { t: string; rows: number; rare: number }>();
    for (const c of cols) {
      let r = by.get(c.c.table);
      if (!r) {
        r = { t: c.c.table, rows: 0, rare: 0 };
        for (let i = a; i <= b; i++) r.rows += c.c.rows[i] ?? 0;
        by.set(c.c.table, r);
      }
      for (let i = a; i <= b; i++) r.rare += c.oddAt[i] ?? 0;
    }
    return [...by.values()].sort((x, y) => y.rare - x.rare || y.rows - x.rows);
  }, [allSpan, winPeriods?.[0], winPeriods?.[1], cols]); // eslint-disable-line react-hooks/exhaustive-deps

  // first view: everything; a link to a column or period scrolls there
  useEffect(() => {
    if (!prof || !size.w || view) return;
    if (!span) return setView({ x0: 0, x1: n, y: 0 });
    // a header link asks for the time that was in view on the page before: its periods (the link scrolls to its column, and keeps them)
    const a = periodOf(prof, span[0]);
    const b = Math.max(a + 1, periodOf(prof, span[1] - 1) + 1);
    const x1 = Math.min(n, Math.max(b, a + 6));
    setView({ x0: a, x1, y: 0 });
    // the link then scrolls to its column and keeps the span, unless its period is too small to read there: then it flies in
    clicked.current = x1 - a <= SPAN_KEEP * (LINK_SPAN[prof.grain] ?? 42);
  }, [prof, size.w, view, n]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = useRef<string | null>(null);
  const clicked = useRef(false); // the selection comes from a click on the page: keep the zoom
  const flight = useRef<number | null>(null);
  const stopFlight = () => {
    if (flight.current !== null) cancelAnimationFrame(flight.current);
    flight.current = null;
  };
  useEffect(() => stopFlight, []);
  const flyTo = (from: { x0: number; x1: number; y: number }, to: { x0: number; x1: number; y: number }) => {
    stopFlight();
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 450);
      const e = 1 - (1 - k) ** 3;
      setView({ x0: from.x0 + (to.x0 - from.x0) * e, x1: from.x1 + (to.x1 - from.x1) * e, y: from.y + (to.y - from.y) * e });
      flight.current = k < 1 ? requestAnimationFrame(step) : null;
    };
    flight.current = requestAnimationFrame(step);
  };
  useEffect(() => {
    if (!prof || !view || !size.h) return;
    const k = `${table}.${column}.${day}`;
    if (!table || shown.current === k) return;
    // a column; a table without one (a link from another page) scrolls to the table and selects nothing
    const r = sel ? rows.list.find((x) => x.kind === "col" && x.col === sel.col) : rows.list.find((x) => x.kind === "table" && x.table === table);
    if (!r) return;
    shown.current = k;
    let { x0, x1, y } = view;
    if (r.kind !== "col") y = Math.max(0, Math.min(r.y - AXIS, rows.h - size.h));
    else if (r.y - r.hist - PIN < y || r.y + r.size.h > y + size.h) y = Math.max(0, r.y - size.h / 3);
    if (clicked.current) {
      // a click on the page: the period is in view already
      clicked.current = false;
      return setView({ x0, x1, y });
    }
    // a link (another page, the list): fly in to the period and the weeks around it, as Weekday Patterns does
    if (dayAt >= 0) {
      const w = Math.min(x1 - x0, LINK_SPAN[prof.grain] ?? 42, n);
      x0 = Math.max(0, Math.min(n - w, dayAt + 0.5 - w / 2));
      x1 = x0 + w;
    }
    flyTo(view, { x0, x1, y });
  }, [prof, view, size.h, sel, dayAt, rows, table, column, day, tz, n]);

  // the time in view, for the header links: the periods in view
  useEffect(() => {
    if (!prof || !view || !n) return;
    const a = Math.max(0, Math.min(n - 1, Math.floor(view.x0)));
    const b = Math.max(a, Math.min(n - 1, Math.ceil(view.x1) - 1));
    onSpan([prof.starts[a], prof.ends[b]]);
  }, [prof, view?.x0, view?.x1, n, onSpan]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Odd in view: the runs of periods in view with something odd, per column */
  const pa = view && n ? Math.max(0, Math.min(n - 1, Math.floor(view.x0))) : 0;
  const pb = view && n ? Math.max(pa, Math.min(n - 1, Math.ceil(view.x1) - 1)) : -1;
  const oddList = useMemo(() => oddRuns(cols, pa, pb), [cols, pa, pb]);

  // fewer rows (a group folded, the filter on): don't stay scrolled past the end
  useEffect(() => {
    setView((v) => (v && size.h && v.y > Math.max(0, rows.h - size.h) ? { ...v, y: Math.max(0, rows.h - size.h) } : v));
  }, [rows.h, size.h]);

  const plotW = Math.max(10, size.w - LW - 12);
  const xOf = (i: number) => (view ? LW + ((i - view.x0) / (view.x1 - view.x0)) * plotW : 0);
  const iOf = (px: number) => (view ? view.x0 + ((px - LW) / plotW) * (view.x1 - view.x0) : 0);

  // the histograms of the columns with filters in view
  const hists = useHistograms(
    catalog.dataset,
    catalog.generation,
    view && size.h ? rows.list.flatMap((r) => (r.kind === "col" && r.hist && r.y + r.size.h > view.y && r.y - r.hist < view.y + size.h ? [{ id: r.col.id, table: r.col.c.table, column: r.col.c.column }] : [])) : [],
  );
  // the filter opens under the canvas and takes its height: its column stays in view
  useEffect(() => {
    if (!filter || !size.h) return;
    const r = rows.list.find((x) => x.kind === "col" && x.col.c.table === filter.table && x.col.c.column === filter.column);
    if (r?.kind !== "col") return;
    const top = r.y - r.hist - PIN;
    const low = r.y + r.size.h + 8 - size.h; // no farther than it takes: the column was just clicked
    setView((v) => v && (top < v.y || low > v.y ? { ...v, y: Math.max(0, Math.min(top, Math.max(v.y, low), rows.h - size.h)) } : v));
  }, [filter?.table, filter?.column, size.h]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- draw
  /**
   * The rare shapes of a column: a bar per period, as high as the log of their number, split among the shapes.
   * The biggest one in view has its value written beside it, or on the river where the lane is taken.
   */
  const drawLane = (ctx: CanvasRenderingContext2D, col: Col, { lane: LH, river }: Size, y: number, i0: number, i1: number, bw: number, gap: number) => {
    const RH = river || 36; // a number has bands under its lane
    const base = y + LH - 3; // clear of the river
    ctx.fillStyle = "rgba(255,255,255,0.1)";
    ctx.fillRect(LW, base, plotW, 1);
    const w = Math.max(RARE_W, bw - gap);
    const left = (i: number) => xOf(i) - Math.max(0, (w - bw + gap) / 2);
    let top = -1;
    for (let i = i0; i < i1; i++) {
      const k = col.rareAt[i];
      if (!k) continue;
      if (top < 0 || k > col.rareAt[top]) top = i;
      const h = Math.max(3, (Math.log1p(k) / Math.log1p(most)) * (LH - 3));
      const here = col.order.filter((s) => !col.c.shapes[s].usual && col.counts[s][i]).sort((a, b) => col.counts[b][i] - col.counts[a][i]);
      const sum = here.reduce((a, s) => a + Math.log1p(col.counts[s][i]), 0);
      let yy = base;
      for (const s of here) {
        const part = (Math.log1p(col.counts[s][i]) / sum) * h;
        ctx.fillStyle = col.color[s];
        ctx.fillRect(left(i), yy - part, w, part);
        yy -= part;
      }
    }
    if (top < 0) return;
    const s = col.order.filter((j) => !col.c.shapes[j].usual).reduce((a, j) => (col.counts[j][top] > col.counts[a][top] ? j : a));
    const shape = col.c.shapes[s];
    const ex = shape.cells.find((c) => c[0] === top)?.[2] ?? shape.example;
    const text = `${written(ex)} ×${fmtNum(col.counts[s][top])}`;
    const held = col.hold.has(ex);
    ctx.font = MONO;
    const own = ctx.measureText(text).width + 6;
    let tw = own;
    if (held) {
      ctx.font = CHIP_FONT;
      tw += ctx.measureText(CHIP).width + 14;
      ctx.font = MONO;
    }
    const x = left(top);
    const free = (a: number) => {
      if (a < LW || a + tw > LW + plotW) return false;
      for (let i = Math.max(i0, Math.floor(iOf(a))); i < Math.min(i1, iOf(a + tw)); i++) if (i !== top && col.rareAt[i]) return false;
      return true;
    };
    // beside the bar, or beside the burst it is part of (periods at most one apart), unless that is far off
    let a = top;
    let b = top;
    while (a > i0 && (col.rareAt[a - 1] || (a - 2 >= i0 && col.rareAt[a - 2]))) a--;
    while (b < i1 - 1 && (col.rareAt[b + 1] || (b + 2 < i1 && col.rareAt[b + 2]))) b++;
    const near = (px: number) => Math.abs(px - x) < 80;
    const at = [x + w + 2, x - tw - 2, ...[left(b) + w + 2].filter(near), ...[left(a) - 2].filter(near).map((px) => px - tw)].find(free);
    const tx = at ?? Math.max(LW, Math.min(LW + plotW - tw, x));
    const ty = at === undefined ? y + LH + RH / 2 : y + LH / 2;
    if (at === undefined) {
      ctx.fillStyle = "rgba(15,17,20,0.85)";
      ctx.fillRect(tx, ty - 9, tw, 18);
    }
    ctx.fillStyle = col.color[s];
    ctx.textAlign = "left";
    ctx.fillText(text, tx + 3, ty + 0.5);
    if (held) drawChip(ctx, tx + own + 2, ty);
  };
  useEffect(() => {
    const c = cv.current;
    if (!c || !prof || !view || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size.w, size.h);
    const i0 = Math.max(0, Math.floor(view.x0));
    const i1 = Math.min(n, Math.ceil(view.x1));
    const bw = plotW / (view.x1 - view.x0);
    const gap = bw > 4 ? 1 : 0;
    ctx.textBaseline = "middle";
    // zoomed in, the first period in view starts left of the plot: nothing of it may reach the names
    const inPlot = (draw: () => void) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(LW, 0, size.w - LW, size.h);
      ctx.clip();
      draw();
      ctx.restore();
    };
    // month ticks
    ctx.fillStyle = "#2a2f36";
    for (let i = i0; i < i1; i++) {
      const lab = prof.labels[i];
      if (prof.grain === "day" ? lab.endsWith("-01") : prof.grain === "week" ? Number(lab.slice(8)) <= 7 && lab.slice(5, 7) === "01" : lab.slice(5, 7) === "01") {
        if (xOf(i) >= LW) ctx.fillRect(Math.round(xOf(i)), 0, 1, size.h);
      }
    }
    for (const r of rows.list) {
      const y = r.y - view.y;
      if (y - (r.kind === "col" ? r.hist : 0) > size.h || y + (r.kind === "col" ? r.size.h : TH) + RG < 0) continue;
      if (r.kind === "table") {
        ctx.fillStyle = "#e8eaee";
        ctx.font = "600 14px system-ui, sans-serif";
        ctx.textAlign = "left";
        const t = catalog.tables.find((x) => x.name === r.table);
        ctx.fillText(`${t?.database ?? ""}.${t?.schema ?? ""}.${tableLabel(r.table)}`, 8, y + TH / 2 + 2);
        continue;
      }
      if (r.kind === "fold") {
        const over = overFold === r.table;
        ctx.fillStyle = over ? "#20252c" : "#15181d";
        ctx.fillRect(8, y, size.w - 20, FH - 2);
        ctx.fillStyle = over ? "#e8eaee" : "#8a919c";
        ctx.font = "11px system-ui, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(cutText(ctx, foldText(r), size.w - 40), 16, y + FH / 2 - 1);
        continue;
      }
      const col = r.col;
      const { lane: LH, river: RH, strips, h: CH } = r.size;
      const isSel = sel?.col === col;
      ctx.fillStyle = isSel ? "#ffffff" : "#b5bcc7";
      ctx.font = `${isSel ? 600 : 400} 14px system-ui, sans-serif`;
      ctx.textAlign = "left";
      const up = col.hold.size ? 9 : 0; // room for a third line
      const nameW = LW - 20;
      // the name stands beside the lane and river, or at the top: of its histogram, where it has one
      const mid = r.hist ? 18 + up - r.hist : Math.max(16, (LH + RH) / 2);
      ctx.fillText(cutText(ctx, col.c.column, r.hist ? nameW - 62 : nameW), 16, y + mid - 8 - up);
      ctx.fillStyle = "#6c7480";
      ctx.font = "11px system-ui, sans-serif";
      ctx.fillText(cutText(ctx, aboutCol(col.c), strips.length && !(LH + RH) ? 96 : nameW), 16, y + mid + 9 - up);
      if (up) {
        const w = drawChip(ctx, 16, y + mid + 20);
        ctx.fillStyle = HOLD;
        ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
        ctx.fillText(cutText(ctx, col.c.placeholders.map((p) => holdText(p.value)).join(", "), LW - 16 - w - 12), 16 + w + 6, y + mid + 20.5);
      }
      // each strip's name, and the ends of its scale where it is tall enough for them
      for (const s of strips) {
        ctx.textAlign = "right";
        ctx.font = "10px system-ui, sans-serif";
        ctx.fillStyle = "#8a919c";
        const ends = scaleOf(col.c, s);
        ctx.fillText(cutText(ctx, s.name, LW - 108), LW - 6, y + s.y + s.h / 2 + 0.5);
        if (ends) {
          ctx.fillStyle = "#5f6773";
          ctx.fillText(ends[0], LW - 6, y + s.y + 5);
          ctx.fillText(ends[1], LW - 6, y + s.y + s.h - 5);
        }
      }
      if (r.hist) {
        const hy = y - HIST_GAP - HIST_H;
        const on = filters.of(col.id);
        const isOpen = filter?.table === col.c.table && filter.column === col.c.column;
        drawHistogram(ctx, hists[col.id], on, LW, hy, plotW, isOpen || overHist?.col === col);
        ctx.textBaseline = "middle";
        ctx.textAlign = "right";
        ctx.font = "10px system-ui, sans-serif";
        ctx.fillStyle = "#e8eaee";
        ctx.fillText(`${on.length} ${on.length === 1 ? "filter" : "filters"}`, LW - 6, hy + HIST_H / 2);
      }
      inPlot(() => {
        for (const s of strips) drawStrip(ctx, col.c, s, y, { x: xOf, i0, i1, grain: prof.grain, w: Math.max(1, bw - gap), left: LW, width: plotW });
        for (let i = i0; RH && i < i1; i++) {
          const tot = col.c.rows[i];
          if (!tot) continue;
          const x = xOf(i);
          const w = Math.max(1, bw - gap);
          let yy = y + LH + RH;
          for (const s of col.order) {
            const k = col.counts[s][i];
            if (!k) continue;
            const h = (k / tot) * RH;
            ctx.fillStyle = colorOf(col, s);
            ctx.fillRect(x, yy - h, w, h);
            yy -= h;
          }
          if (yy > y + LH) {
            ctx.fillStyle = NULL;
            ctx.fillRect(x, y + LH, w, yy - y - LH);
          }
        }
        // periods with a likely placeholder: a light cap on the river
        ctx.fillStyle = HOLD;
        for (const i of col.holdAt) if (LH && i >= i0 && i < i1) ctx.fillRect(xOf(i), y + LH - 2, Math.max(3, bw - gap), 4);
        if (col.rare) drawLane(ctx, col, r.size, y, i0, i1, bw, gap);
        // the selection as one band over its periods, a single one too: the one selected, the span Ctrl+drag is
        // sweeping over, or a table's day marked on each of its columns (lighter)
        const one = isSel && sel.i >= 0 ? [sel.i, sel.i] : tableDay?.table === col.c.table ? [tableDay.i, tableDay.i] : null;
        const span = sweep ? (sweep.col === col ? [Math.min(sweep.a, sweep.b), Math.max(sweep.a, sweep.b)] : null) : winPeriods && (isSel || tableDay?.table === col.c.table || allSpan) ? winPeriods : one;
        if (span) {
          const [a, b] = span;
          const x = xOf(a) - 1;
          const w = Math.max(3, xOf(b + 1) - xOf(a) - gap) + 2;
          ctx.fillStyle = "rgba(255,255,255,0.12)";
          ctx.fillRect(x, y - 1, w, CH + 2);
          ctx.strokeStyle = isSel || sweep ? "#ffffff" : "rgba(255,255,255,0.6)";
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x, y - 1, w, CH + 2);
        }
        if (hover?.col === col) {
          ctx.strokeStyle = "rgba(255,255,255,0.5)";
          ctx.lineWidth = 1;
          ctx.strokeRect(xOf(hover.i) - 0.5, y - 0.5, Math.max(1, bw - gap) + 1, CH + 1);
        }
      });
    }
    // the table at the top keeps its name in view
    const top = rows.list.filter((r) => r.kind === "table" && r.y < view.y).pop();
    if (top?.kind === "table") {
      ctx.fillStyle = "rgba(15,17,20,0.92)";
      ctx.fillRect(0, 0, LW, PIN);
      ctx.fillStyle = "#e8eaee";
      ctx.font = "600 14px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(cutText(ctx, tableLabel(top.table), LW - 16), 8, PIN / 2);
    }
    // date axis labels at the top edge
    // the proposals filed on GitHub: a mark on each of their columns where their time starts in view (on the
    // table's line when they name no column, or none of theirs is shown)
    marks.current = [];
    const live = proposals.filter((p) => shownProposal(p) && p.table && winOf(p));
    if (live.length)
      inPlot(() => {
        const firstIn = (p: ProposalInfo) => {
          const w = winOf(p)!;
          for (let i = i0; i < i1; i++) if (overlaps(w, prof.starts[i], prof.ends[i])) return i;
          return -1;
        };
        const at = new Map<string, { x: number; y: number; ps: ProposalInfo[] }>();
        const put = (p: ProposalInfo, i: number, y: number) => {
          const x = xOf(i) + bw / 2;
          const key = `${Math.round(x)} ${Math.round(y)}`;
          const cur = at.get(key);
          if (cur) cur.ps.push(p);
          else at.set(key, { x, y, ps: [p] });
        };
        const placed = new Set<number>();
        const heads = new Map<string, number>(); // a table's line, y
        for (const r of rows.list) {
          const y = r.y - view.y;
          if (r.kind === "table") heads.set(r.table, y);
          if (r.kind !== "col") continue;
          for (const p of live) {
            if (p.table !== r.col.c.table || !p.columns.includes(r.col.c.column)) continue;
            placed.add(p.number);
            const i = firstIn(p);
            if (i >= 0 && y + r.size.lane > AXIS && y < size.h) put(p, i, Math.max(AXIS + 10, y + 10));
          }
        }
        for (const p of live) {
          const y = heads.get(p.table!);
          if (placed.has(p.number) || y == null || y + TH < AXIS || y > size.h) continue;
          const i = firstIn(p);
          if (i >= 0) put(p, i, y + TH / 2 + 2);
        }
        marks.current = [...at.values()].map(({ x, y, ps }) => drawMark(ctx, x, y, 16, ps));
      });
    ctx.fillStyle = "rgba(15,17,20,0.85)";
    ctx.fillRect(LW, 0, plotW + 12, AXIS);
    ctx.fillStyle = "#8a919c";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "left";
    const every = Math.max(1, Math.ceil(70 / bw));
    inPlot(() => {
      for (let i = i0; i < i1; i++) if (i % every === 0) ctx.fillText(prof.labels[i], xOf(i) + 2, 8);
    });
  });

  // ---------------------------------------------------------------- interaction
  const hit = (px: number, py: number): { col: Col; i: number; strip: Strip | null; f: number } | null => {
    if (!view || !prof || px < LW) return null;
    const y = py + view.y;
    const r = rows.list.find((x) => x.kind === "col" && y >= x.y - (x.hist ? HIST_GAP : RG) && y < x.y + x.size.h);
    if (!r || r.kind !== "col") return null;
    const i = Math.floor(iOf(px));
    const strip = r.size.strips.find((s) => y >= r.y + s.y && y < r.y + s.y + s.h) ?? null;
    return i >= 0 && i < n ? { col: r.col, i, strip, f: strip ? (y - r.y - strip.y) / strip.h : 0 } : null;
  };
  /** The column whose histogram is there. */
  const histAt = (px: number, py: number): Col | null => {
    if (!view || px < LW || px > LW + plotW || py < AXIS) return null;
    const y = py + view.y + HIST_GAP;
    const r = rows.list.find((x) => x.kind === "col" && x.hist > 0 && y >= x.y - HIST_H && y < x.y);
    return r?.kind === "col" ? r.col : null;
  };
  /** The column whose name is there. */
  const nameAt = (px: number, py: number): Col | null => {
    if (!view || px >= LW) return null;
    const y = py + view.y;
    const r = rows.list.find((x) => x.kind === "col" && y >= x.y - x.hist - RG && y < x.y + x.size.h);
    return r?.kind === "col" ? r.col : null;
  };
  const foldAt = (py: number): Fold | null => {
    if (!view) return null;
    const y = py + view.y;
    const r = rows.list.find((x) => x.kind === "fold" && y >= x.y && y < x.y + FH);
    return r?.kind === "fold" ? r : null;
  };
  const opening = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(opening.current), []);
  const drag = useRef<{ x: number; y: number; v: { x0: number; x1: number; y: number }; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!view) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    stopFlight();
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+drag: a span of periods of one column, not a pan
      const r = (e.currentTarget as Element).getBoundingClientRect();
      const h = hit(e.clientX - r.left, e.clientY - r.top);
      drag.current = null;
      setHover(null);
      return setSweep(h ? { col: h.col, a: h.i, b: h.i } : null);
    }
    drag.current = { x: e.clientX, y: e.clientY, v: view, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    if (sweep) {
      const b = Math.max(0, Math.min(n - 1, Math.floor(iOf(e.clientX - r.left))));
      if (b !== sweep.b) setSweep({ ...sweep, b });
      return;
    }
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        const w = g.v.x1 - g.v.x0;
        setView({ ...clampX(g.v.x0 - (dx / plotW) * w, w), y: clampY(g.v.y - dy) });
        setHover(null);
        setOverHist(null);
        setOverFold(null);
        return;
      }
    }
    setOverFold(foldAt(e.clientY - r.top)?.table ?? null);
    const m = hitMark(marks.current, e.clientX - r.left, e.clientY - r.top);
    setOverMark(!!m);
    (e.currentTarget as HTMLCanvasElement).title = m ? markTitle(m) : "";
    const hc = m ? null : histAt(e.clientX - r.left, e.clientY - r.top);
    setOverHist(hc && { col: hc, x: e.clientX - r.left, y: e.clientY - r.top });
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    setHover(h ? { ...h, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    if (sweep && prof) {
      setSweep(null);
      let [a, b] = [Math.min(sweep.a, sweep.b), Math.max(sweep.a, sweep.b)];
      // Ctrl+click on one period extends the selection of the same column to it
      if (a === b && sel?.col === sweep.col && sel.i >= 0) {
        const cur = winPeriods ?? [sel.i, sel.i];
        a = Math.min(a, cur[0]);
        b = Math.max(b, cur[1]);
      }
      const one = a === b && prof.grain === "day";
      clicked.current = true;
      return navigate(shapesHash({ table: sweep.col.c.table, column: sweep.col.c.column, day: prof.labels[a], win: one ? null : [prof.starts[a], prof.ends[b]] }), true);
    }
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved || !prof) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const m = hitMark(marks.current, e.clientX - r.left, e.clientY - r.top);
    if (m) return setCard({ m, x: e.clientX, y: e.clientY });
    const fold = foldAt(e.clientY - r.top);
    if (fold) {
      const next = new Set(opened);
      if (!next.delete(fold.table)) next.add(fold.table);
      return setOpened(next);
    }
    // a column's name or histogram: the column, with the day or span that is selected
    const name = histAt(e.clientX - r.left, e.clientY - r.top) ?? nameAt(e.clientX - r.left, e.clientY - r.top);
    if (name) {
      const to = shapesHash({ table: name.c.table, column: name.c.column, day, win, seg: name.c.table === table ? seg : null });
      clicked.current = to !== window.location.hash;
      navigate(to, true);
      return follow(name);
    }
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    if (!h) {
      // empty space clears the selection but keeps the table, its segment and split, and the view
      shown.current = `${table}.null.null`;
      return navigate(shapesHash({ table }), true);
    }
    // the period that holds the day of the link keeps that day: another page goes back to it
    // a week or month is selected as its window, so that other pages keep all of it
    const to = shapesHash({ table: h.col.c.table, column: h.col.c.column, day: h.i === dayAt && day ? day : prof.labels[h.i], win: prof.grain === "day" ? null : [prof.starts[h.i], prof.ends[h.i]] });
    clicked.current = to !== window.location.hash;
    navigate(to, true);
    follow(h.col);
  };
  /** Time can't be panned or zoomed past the data's ends. */
  const clampX = (x0: number, w: number) => {
    const ww = Math.min(n, w);
    const a = Math.max(0, Math.min(n - ww, x0));
    return { x0: a, x1: a + ww };
  };
  const clampY = (y: number) => Math.max(0, Math.min(Math.max(0, rows.h - size.h), y));
  /** The zoom-out button and the 0 key: the whole span in view again, on the same columns. */
  const zoomedIn = !!view && view.x1 - view.x0 < n - 1e-6;
  const zoomOut = () => view && zoomedIn && flyTo(view, { x0: 0, x1: n, y: view.y });
  /** Fly to a time span f times narrower (or wider), around a share of the plot's width: its middle by default. */
  const zoomTo = (f: number, share = 0.5) => {
    if (!view) return;
    const w = Math.min(n, Math.max(MIN_PERIODS, (view.x1 - view.x0) / f));
    flyTo(view, { ...clampX(view.x0 + share * (view.x1 - view.x0) - share * w, w), y: view.y });
  };
  useViewKeys({
    zoom: (f) => zoomTo(f),
    home: zoomOut,
    pan: (dx, dy) => {
      stopFlight();
      setHover(null);
      setView((v) => v && (dx ? { ...v, ...clampX(v.x0 + dx * 0.2 * (v.x1 - v.x0), v.x1 - v.x0) } : { ...v, y: clampY(v.y + dy * 0.2 * size.h) }));
    },
  });
  /** Double-click: three times closer in time, at the pointer (not on the names, a fold or a mark). */
  const onDouble = (e: React.MouseEvent) => {
    clearTimeout(opening.current);
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const x = e.clientX - r.left;
    if (x < LW || histAt(x, e.clientY - r.top) || foldAt(e.clientY - r.top) || hitMark(marks.current, x, e.clientY - r.top)) return;
    zoomTo(3, (x - LW) / plotW);
  };
  const onWheel = (to: (v: NonNullable<typeof view>) => NonNullable<typeof view>) => {
    stopFlight();
    setHover(null); // another cell is under the pointer now
    setOverHist(null);
    setOverFold(null);
    setView((v) => (v ? to(v) : v));
  };
  useWheel(
    cv,
    (f, px) =>
      onWheel((v) => {
        const share = (px - LW) / plotW;
        const w = Math.min(n, Math.max(MIN_PERIODS, (v.x1 - v.x0) / f));
        return { ...v, ...clampX(v.x0 + share * (v.x1 - v.x0) - share * w, w) };
      }),
    // one way at a time, so that scrolling through the columns doesn't drift in time
    (dx, dy) =>
      onWheel((v) => {
        const w = v.x1 - v.x0;
        return Math.abs(dx) > Math.abs(dy) ? { ...v, ...clampX(v.x0 + (dx * w) / plotW, w) } : { ...v, y: clampY(v.y + dy) };
      }),
  );

  // ---------------------------------------------------------------- panel
  const selI = sel && sel.i >= 0 ? sel.i : null;
  const shapesAt = (col: Col, i: number) =>
    col.c.shapes
      .map((s, j) => ({ s, j, k: col.counts[j][i], ex: s.cells.find((c) => c[0] === i)?.[2] ?? s.example }))
      .filter((x) => x.k > 0)
      .sort((a, b) => b.k - a.k);
  const propose = () => {
    if (!sel || selI === null || !prof) return;
    const t = catalog.tables.find((x) => x.name === sel.col.c.table)!;
    const at = shapesAt(sel.col, selI);
    const rare = at.filter((x) => !x.s.usual);
    const nRare = rare.reduce((a, x) => a + x.k, 0);
    const when = prof.grain === "day" ? fmtDay(prof.labels[selI]) : `the ${prof.grain} of ${prof.labels[selI]}`;
    if (seg || win) {
      // the selection's segment, and the window a link carried
      const w: Win = win ?? [prof.starts[selI], prof.ends[selI]];
      setProposal({
        table: t.name,
        predicate: selPredicate(t, w, seg),
        title: `${t.name}.${sel.col.c.column}${seg ? ` (${segText(seg)})` : ""} on ${fmtWin(w, tz)}`,
        columns: [sel.col.c.column],
        snapshot: { source: "value-shapes", period: prof.labels[selI], grain: prof.grain, window: w, segment: seg, usual: sel.col.c.usual },
      });
      return;
    }
    setProposal({
      table: t.name,
      predicate: { table: t.name, time: { column: t.x, start: isoNoZ(prof.starts[selI]), end: isoNoZ(prof.ends[selI]) } },
      title: rare.length ? `${t.name}.${sel.col.c.column}: ${fmtNum(nRare)} odd values (${rare.map((x) => shapeName(x.s.shape)).slice(0, 3).join("; ")}) on ${when}` : `${t.name}.${sel.col.c.column} on ${when}`,
      columns: [sel.col.c.column],
      snapshot: {
        source: "value-shapes",
        period: prof.labels[selI],
        grain: prof.grain,
        usual: sel.col.c.usual,
        shapes: at.slice(0, 12).map((x) => ({ shape: x.s.shape, values: x.k, usual: x.s.usual, example: x.ex })),
      },
    });
  };

  const filterCol = filter ? cols.find((c) => c.c.table === filter.table && c.c.column === filter.column) : undefined;
  const openFilter = (t: string, c: string, start: { kind: BandKind; value: number } | null) => setFilter({ table: t, column: c, start: start && { ...start, n: Date.now() } });

  /** The filter follows the clicked row: a number column's opens under the canvas, any other column closes it. */
  const follow = (col: Col) => {
    clearTimeout(opening.current);
    const go = () => (col.c.bands ? openFilter(col.c.table, col.c.column, null) : setFilter(null));
    // opening or closing moves the rows: not before a double-click could have come
    if (!!filter === !!col.c.bands) go();
    else opening.current = window.setTimeout(go, DOUBLE);
  };

  /** the selected column's likely placeholders, under the day's numbers: often the reason to filter */
  const holdTable =
    sel && prof && sel.col.c.placeholders.length ? (
                <>
                  <h4>
                    <span className="hold-chip">placeholder?</span>
                  </h4>
                  <table className="grid small">
                    <thead>
                      <tr>
                        <th>value</th>
                        <th>looks like</th>
                        <th className="num">values</th>
                        <th>seen</th>
                        {sel.col.c.bands ? <th /> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {sel.col.c.placeholders.map((p) => {
                        const [a, b] = [p.cells[0][0], p.cells[p.cells.length - 1][0]];
                        return (
                          <tr key={p.value}>
                            <td className="mono">{holdText(p.value)}</td>
                            <td>{p.what}</td>
                            <td className="num">{fmtNum(p.count)}</td>
                            <td className="small">
                              <a href={shapesHash({ table: sel.col.c.table, column: sel.col.c.column, day: prof.labels[a] })}>{prof.labels[a]}</a>
                              {b !== a ? ` → ${prof.labels[b]}` : ""}
                            </td>
                            {sel.col.c.bands ? (
                              <td>
                                {Number.isFinite(Number(p.value)) ? (
                                  <button className="link small" onClick={() => openFilter(sel.col.c.table, sel.col.c.column, { kind: "notch", value: Number(p.value) })} title="Open the value filter with a notch on this value">
                                    notch…
                                  </button>
                                ) : null}
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </>
              ) : null;

  // a column picked elsewhere (a link, Odd in view): an open filter goes with it
  useEffect(() => {
    if (filter && sel && filterCol !== sel.col) follow(sel.col);
  }, [sel?.col.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (err) return <div className="empty">Couldn't load the value shapes: {err}</div>;

  return (
    <>
      <ViewBar
        tables={catalog.tables}
        table={table}
        allTables="All tables"
        onTable={(t) => navigate(shapesHash({ table: t, day }), true)}
        segTable={table}
        splits={splits}
        split={split}
        seg={seg}
        canSplit={false}
        onSeg={(sp, sg) => navigate(shapesHash({ table, column, day, win, seg: sg, split: sp }), true)}
        against={against}
        tz={tz}
        selWin={prof ? (sel && selI !== null ? (win ?? [prof.starts[selI], prof.ends[selI]]) : tableDay ? (win ?? [prof.starts[tableDay.i], prof.ends[tableDay.i]]) : null) : null}
        onRef={prof ? (r) => navigate(shapesHash({ table, column, day, win, against: r }), true) : null}
        onHome={zoomOut}
        homeOff={!zoomedIn}
      >
        <label className="check" title="Draw the usual shapes in lighter tones, to tell them apart">
          <input type="checkbox" checked={bright} onChange={(e) => setBright(e.target.checked)} /> bright rivers
        </label>
        <label className="check" title="Hide columns that never had a rare shape, a value far outside its range, repeated ids or a placeholder">
          <input type="checkbox" checked={onlyRare} onChange={(e) => setOnlyRare(e.target.checked)} /> only columns with something odd
        </label>
      </ViewBar>
      <div className="page-canvas">
        <div className="page-main">
          <div className="canvas-wrap" ref={setWrap}>
            <canvas ref={cv} style={overFold || overMark || overHist ? { cursor: "pointer" } : undefined} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => (setHover(null), setOverHist(null), setOverFold(null))} onDoubleClick={onDouble} />
            {card ? <MarkCard card={card} tz={tz} onClose={() => setCard(null)} /> : null}
            {prof && view ? (
              <Scrollbar
                total={rows.h}
                shown={size.h}
                pos={view.y}
                top={0}
                height={size.h}
                onScroll={(y) => {
                  setHover(null);
                  setOverFold(null);
                  setView((v) => v && { ...v, y: clampY(y) });
                }}
              />
            ) : null}
            {!prof ? <LoadingNote>Reading every value…</LoadingNote> : null}
            {hover && prof ? <ShapeTip col={hover.col} i={hover.i} strip={hover.strip} f={hover.f} x={hover.x} y={hover.y} w={size.w} prof={prof} shapesAt={shapesAt} /> : null}
            {overHist && !sweep ? <HistTip col={overHist.col} h={hists[overHist.col.id]} bands={filters.of(overHist.col.id)} share={(overHist.x - LW) / plotW} x={overHist.x} y={overHist.y} w={size.w} tz={tz} /> : null}
          </div>
          {filter && filterCol && prof ? (
            <ValueFilter
              key={`${filter.table}.${filter.column}`}
              table={catalog.tables.find((t) => t.name === filter.table)!}
              column={filter.column}
              prof={prof}
              tz={tz}
              rows={filterCol.c.rows}
              placeholders={filterCol.c.placeholders}
              win={sel && selI !== null ? (win ?? [prof.starts[selI], prof.ends[selI]]) : win}
              seg={filter.table === table ? seg : null}
              start={filter.start}
              bands={filters.of(filterCol.id)}
              onBands={(to) => filters.set(filterCol.id, to)}
              onPropose={setProposal}
              onClose={() => setFilter(null)}
            />
          ) : null}
        </div>
        <aside className="side">
          {segLoading ? <p className="muted small">Reading {table}'s columns for {segText(seg!)} only…</p> : null}
          <details className="side-more muted small">
            <summary>How to read this</summary>
            <p>Every column over time, one bar per {prof?.grain ?? "day"}. Hover to read it, click to select it.</p>
            <p>
              <b>Text</b> is reduced to its shape: <b>A</b> for a run of capitals, <b>a</b> for lower case, <b>9</b> for digits. Usual shapes (≥ {fmtPct(prof?.usual_share ?? 0.05)} of the values, or seen on at least half of the days) are{" "}
              <span className="dot" style={{ background: (bright ? SLATE : QUIET)[0] }} /> slate, nulls dark gaps. Rare shapes stand in the lane above in hot colours <span className="dot" style={{ background: HOT[0] }} />
              <span className="dot" style={{ background: HOT[1] }} />, on a log scale shared by all columns, the biggest one with an example.
            </p>
            <p>
              <b>Numbers</b>: the median as a light line, the middle 50 % and 90 % of the values as bands. Values far outside the column's usual range, and numbers in a rare shape, stand in the lane above. A click opens the value filter below; a column with filters gets a small histogram of its values, low to high, with the cuts marked.
            </p>
            <p>
              <b>Times</b>: the hour of day ({tz}) and the day of the month, lighter where more values fall, amber where they pile up as they hardly ever do in this column; the precision, stepped back where it is usual for the column (
              {(prof?.precisions ?? []).map((name, k) => (
                <span key={name}>
                  {k ? ", " : ""}
                  <span className="dot" style={{ background: COARSE[k] }} /> {name}
                </span>
              ))}
              ); and the time since the table's other timestamps, with red ticks for values far outside its usual range.
            </p>
            <p>
              <b>Every column</b>: nulls, and distinct values. For ids that is the share that is distinct: red where values repeat that usually don't.
            </p>
            <p>
              <span className="hold-chip">placeholder?</span> names values that probably stand for a missing one (-999999, N/A, 1900-01-01), with a light cap on the periods that have them. <b>Odd in view</b> lists the runs of periods in view with something odd, per column, the largest share of odd values first. Ids, flags and text with nothing odd are folded into one line per table: click it to show them.
            </p>
            <Controls
              items={[
                [<>Scroll, <kbd>↑</kbd><kbd>↓</kbd></>, "more columns"],
                [<>Shift+scroll, drag, <kbd>←</kbd><kbd>→</kbd></>, "pan in time"],
                [<>Ctrl+scroll, pinch, <kbd>+</kbd><kbd>−</kbd></>, "zoom in time"],
                [<kbd>0</kbd>, "whole span"],
                ["Double-click", "zoom in there"],
                ["Click", `read a ${prof?.grain ?? "day"} of a column; on empty space, clear`],
                ["Click a folded line", "show its columns"],
                ["Click a number column", "also open its value filter, below"],
                ...CTL_SELECT,
              ]}
            />
          </details>
          {sel && prof ? (
            <section className="side-sel">
              <h3>
                {sel.col.c.table}.{sel.col.c.column}
              </h3>
              {selI !== null ? (
                <>
                  <p>
                    <b>{prof.grain === "day" ? fmtDay(prof.labels[selI]) : `${prof.grain} of ${prof.labels[selI]}`}</b> · {fmtNum(sel.col.c.rows[selI])} rows, {fmtNum(sel.col.c.rows[selI] - sel.col.nonnull[selI])} null
                  </p>
                  <Facts col={sel.col} i={selI} prof={prof} />
                  {/* a number's shapes only where one is rare: "9.9, 100 %" says nothing */}
                  {sel.col.c.shapes.length && (!sel.col.c.bands || shapesAt(sel.col, selI).some((x) => !x.s.usual)) ? (
                  <table className="grid small">
                    <thead>
                      <tr>
                        <th />
                        <th>shape</th>
                        <th className="num">values</th>
                        <th className="num">share</th>
                        <th>example</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shapesAt(sel.col, selI).map((x) => (
                        <tr key={x.j} className={x.s.usual ? "" : "rare"}>
                          <td>
                            <span className="dot" style={{ background: sel.col.color[x.j] }} title={x.s.usual ? "usual" : "rare"} />
                          </td>
                          <td className="mono" title={x.s.shape}>
                            {shapeName(x.s.shape)}
                          </td>
                          <td className="num">{fmtNum(x.k)}</td>
                          <td className="num">{fmtPct(x.k / Math.max(1, sel.col.nonnull[selI]), 1)}</td>
                          <td className="mono ellipsis" title={x.ex}>
                            {brief(x.ex)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  ) : null}
                  {holdTable}
                  <span className="side-actions">
                    <button className="primary" onClick={propose}>
                      Flag for review…
                    </button>
                    {sel.col.c.bands && filterCol !== sel.col ? (
                      <button onClick={() => openFilter(sel.col.c.table, sel.col.c.column, null)} title="Choose wrong values on a histogram, see what turns NULL, and propose a rule">
                        Clean values…
                      </button>
                    ) : null}
                  </span>
                  <ProposalList
                    list={proposals.filter((p) => {
                      const w = winOf(p);
                      const [a, b] = win ?? [prof.starts[selI], prof.ends[selI]];
                      return p.table === sel.col.c.table && (!p.columns.length || p.columns.includes(sel.col.c.column)) && !!w && overlaps(w, a, b);
                    })}
                  />
                  <SelectionPanel
                    table={catalog.tables.find((x) => x.name === sel.col.c.table)!}
                    win={win ?? [prof.starts[selI], prof.ends[selI]]}
                    tz={tz}
                    column={sel.col.c.column}
                    only
                    seg={seg}
                    against={against}
                    onSeg={(sg) => navigate(shapesHash({ table, column, day, win, seg: sg, split: split && sg && sg.column !== split ? null : undefined }), true)}
                  />
                </>
              ) : (
                <>
                  <p className="muted">Click a bar of this column to read that {prof.grain}.</p>
                  {holdTable}
                </>
              )}
              {sel.col.c.shapes.length ? (
              <details>
                <summary className="small">Shape inventory ({sel.col.c.shapes.length})</summary>
                <table className="grid small">
                  <thead>
                    <tr>
                      <th />
                      <th>shape</th>
                      <th className="num">share</th>
                      <th>seen</th>
                      <th>example</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sel.col.c.shapes.map((s, j) => (
                      <tr key={j}>
                        <td>
                          <span className="dot" style={{ background: sel.col.color[j] }} />
                        </td>
                        <td className="mono" title={s.shape}>
                          {shapeName(s.shape)}
                        </td>
                        <td className="num">{fmtPct(s.share, 2)}</td>
                        <td className="small">
                          <a href={shapesHash({ table: sel.col.c.table, column: sel.col.c.column, day: prof.labels[s.first] })}>{prof.labels[s.first]}</a>
                          {s.last !== s.first ? ` → ${prof.labels[s.last]}` : ""}
                        </td>
                        <td className="mono ellipsis" title={s.example}>
                          {brief(s.example)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
              ) : null}
            </section>
          ) : tableDay && prof ? (
            <>
              <TableDayPanel prof={prof} cols={cols.filter((c) => c.c.table === tableDay.table)} i={tableDay.i} day={day} />
              <SelectionPanel
                table={catalog.tables.find((x) => x.name === tableDay.table)!}
                win={win ?? [prof.starts[tableDay.i], prof.ends[tableDay.i]]}
                tz={tz}
                seg={seg}
                against={against}
                onSeg={(sg) => navigate(shapesHash({ table, day, win, seg: sg, split: split && sg && sg.column !== split ? null : undefined }), true)}
              />
            </>
          ) : allSpan && win ? (
            <section className="side-sel">
              <h3>{fmtWin(win, tz)}</h3>
              <p className="muted small">Every table in this span, the most odd values first. Pick a table to read it.</p>
              <table className="grid small">
                <thead>
                  <tr>
                    <th>table</th>
                    <th className="num">rows</th>
                    <th className="num">odd values</th>
                  </tr>
                </thead>
                <tbody>
                  {spanTables.map((r) => (
                    <tr key={r.t}>
                      <td>
                        <a href={shapesHash({ table: r.t, day, win })} title={`Read ${r.t} in this span`}>
                          {r.t}
                        </a>
                      </td>
                      <td className="num">{fmtNum(r.rows)}</td>
                      <td className="num">{r.rare ? fmtNum(r.rare) : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <a className="small" href={countsHash({ day, win })}>
                Daily Counts ↗
              </a>
            </section>
          ) : null}
          {prof ? <OddList items={oddList} prof={prof} sel={sel} win={win} go={(o) => navigate(shapesHash({ table: o.col.c.table, column: o.col.c.column, day: prof.labels[o.i0], win: o.i1 > o.i0 ? [prof.starts[o.i0], prof.ends[o.i1]] : null, seg: o.col.c.table === table ? seg : null }), true)} /> : null}
        </aside>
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

/** The line under a column's name. */
function aboutCol(c: ShapeColumn): string {
  if (c.role === "x") return "time axis";
  if (c.role === "id") return "id";
  if (c.bands) return `number${c.bands.log ? " · log scale" : ""}`;
  if (c.kind === "boolean") return "flag";
  if (c.kind === "timestamp") return c.times?.day_only ? "date" : "time";
  return `${c.times ? "dates as text · " : ""}${c.shapes.length} shapes · ${c.usual.length} usual${c.digits === "exact" && !c.times ? " · fixed digits" : ""}`;
}

/** What the strips say about the selected period. */
function Facts({ col, i, prof }: { col: Col; i: number; prof: ShapeProfile }) {
  const rows = layStrips(col.c, 0).strips.filter((s) => s.kind !== "nulls").flatMap((s) => readStrip(col.c, s, i, prof.precisions));
  return (
    <table className="grid small">
      <tbody>
        {rows.map(([k, v], j) => (
          <tr key={j}>
            <td>{k}</td>
            <td className="num">{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A table's period with no column picked: its columns that day, the unusual ones first, each opening the column. */
function TableDayPanel({ prof, cols, i, day }: { prof: ShapeProfile; cols: Col[]; i: number; day: string | null }) {
  const t = cols[0].c.table;
  const rows = cols[0].c.rows[i];
  const list = cols
    .map((c) => ({ c, nulls: c.c.rows[i] - c.nonnull[i], rare: c.oddAt[i], hold: c.holdAt.has(i) }))
    .sort((a, b) => b.rare - a.rare || Number(b.hold) - Number(a.hold) || b.nulls - a.nulls);
  return (
    <section className="side-sel">
      <h3>{t}</h3>
      <p>
        <b>{prof.grain === "day" ? fmtDay(prof.labels[i]) : `${prof.grain} of ${prof.labels[i]}`}</b> · {fmtNum(rows)} rows. Pick a column to read it.
      </p>
      <table className="grid small">
        <thead>
          <tr>
            <th>column</th>
            <th className="num">odd values</th>
            <th className="num">null</th>
          </tr>
        </thead>
        <tbody>
          {list.map(({ c, nulls, rare, hold }) => (
            <tr key={c.id}>
              <td>
                <a href={shapesHash({ table: t, column: c.c.column, day: day ?? prof.labels[i] })}>{c.c.column}</a>
                {hold ? <span className="hold-chip">placeholder?</span> : null}
              </td>
              <td className="num">{rare ? fmtNum(rare) : ""}</td>
              <td className="num">{nulls ? fmtNum(nulls) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** The period that holds a day (YYYY-MM-DD), or -1 outside the profile. */
export function periodOfDay(p: Pick<ShapeProfile, "labels" | "ends" | "tz">, day: string): number {
  let i = -1;
  while (i + 1 < p.labels.length && p.labels[i + 1] <= day) i++;
  if (i < 0) return -1;
  const next = i + 1 < p.labels.length ? p.labels[i + 1] : dayOf(p.ends[i], p.tz);
  return day < next ? i : -1;
}

export function periodOf(p: Pick<ShapeProfile, "starts">, ms: number): number {
  let lo = 0;
  let hi = p.starts.length - 1;
  if (ms < p.starts[0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (p.starts[mid] <= ms) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** One run of periods of a column with something odd in it. */
interface OddRun {
  col: Col;
  i0: number;
  i1: number;
  /** odd values in it, and of what kind */
  odd: number;
  rare: number;
  lag: number;
  rep: number;
  hold: boolean;
  /** odd values per value in it */
  share: number;
}

/** Odd in view: per column the runs of periods in view with something odd (rare shapes, numbers and lags far outside their range,
 * repeated ids, a likely placeholder), the largest share of odd values first. */
function oddRuns(cols: Col[], a: number, b: number): OddRun[] {
  const out: OddRun[] = [];
  for (const col of cols) {
    let run: OddRun | null = null;
    for (let i = a; i <= b + 1; i++) {
      const hold = i <= b && col.holdAt.has(i);
      const k = i <= b ? col.oddAt[i] : 0;
      if (k > 0 || hold) {
        if (!run) run = { col, i0: i, i1: i, odd: 0, rare: 0, lag: 0, rep: 0, hold: false, share: 0 };
        run.i1 = i;
        run.odd += k;
        run.rare += col.rareAt[i];
        run.lag += col.lagAt[i];
        run.rep += col.repAt.get(i) ?? 0;
        run.hold ||= hold;
      } else if (run) {
        let vals = 0;
        for (let j = run.i0; j <= run.i1; j++) vals += col.nonnull[j];
        run.share = run.odd / Math.max(vals, 1);
        out.push(run);
        run = null;
      }
    }
  }
  // a placeholder alone counts as a small share: it is a guess
  const rank = (r: OddRun) => (r.odd ? r.share : 0.001);
  return out.sort((x, y) => rank(y) - rank(x) || y.odd - x.odd);
}

function OddList({ items, prof, sel, win, go }: { items: OddRun[]; prof: ShapeProfile; sel: { col: Col; i: number } | null; win: Win | null; go: (o: OddRun) => void }) {
  const [all, setAll] = useState(false);
  const FEW = 6;
  const when = (o: OddRun) => {
    const one = prof.grain === "day" ? fmtDay(prof.labels[o.i0]) : `${prof.grain} of ${prof.labels[o.i0]}`;
    return o.i1 > o.i0 ? `${one}, ${o.i1 - o.i0 + 1} ${prof.grain}s` : one;
  };
  const what = (o: OddRun) =>
    [o.rare ? `${fmtNum(o.rare)} in a rare shape` : "", o.lag ? `${fmtNum(o.lag)} far out of range` : "", o.rep ? `${fmtNum(o.rep)} repeated` : "", o.hold ? "a placeholder?" : ""].filter(Boolean).join(", ") + (o.odd ? ` (${fmtPct(o.share)} of its values)` : "");
  return (
    <section className="map-events">
      <h4>Odd in view</h4>
      {items.length ? null : <p className="muted small">None: no column has a rare shape, a value far out of range, repeated ids or a placeholder in the periods in view.</p>}
      {(all ? items : items.slice(0, FEW)).map((o) => (
        <button
          key={`${o.col.id}|${o.i0}`}
          type="button"
          data-odd={JSON.stringify({ t: o.col.c.table, col: o.col.c.column, from: prof.starts[o.i0], to: prof.ends[o.i1], share: o.share })}
          aria-pressed={!!sel && sel.col === o.col && sel.i >= o.i0 && sel.i <= o.i1 && (o.i1 === o.i0 || !!win)}
          onClick={() => go(o)}
        >
          <i style={{ borderColor: o.odd ? "#ff5252" : "#b98a3c" }} />
          <span>
            <b>
              {o.col.c.table}.{o.col.c.column}
            </b>{" "}
            · {when(o)}
            <small>{what(o)}</small>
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

function HistTip({ col, h, bands, share, x, y, w, tz }: { col: Col; h: ValueHistogram | null | undefined; bands: Band[]; share: number; x: number; y: number; w: number; tz: string }) {
  const r = h ? readHistogram(h, bands, share, (b) => (b.win ? `, ${fmtWin(b.win, tz)}` : "") + (b.seg ? `, ${segText(b.seg)}` : "")) : null;
  if (!r) return null;
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 300), top: y + 14 }}>
      <b>{col.c.column} · all values</b>
      <div className="tip-row">
        <span className="mono">{r.range}</span>
        <span>{r.count} rows</span>
      </div>
      {r.bands.map((b) => (
        <div key={b.id} style={b.on ? undefined : { opacity: 0.5 }}>
          <span className="dot" style={{ background: b.color }} /> {b.text}
          {b.on ? "" : " (off)"}
        </div>
      ))}
      <div className="muted small">Click to edit the value filter</div>
    </div>
  );
}

function ShapeTip({ col, i, strip, f, x, y, w, prof, shapesAt }: { col: Col; i: number; strip: Strip | null; f: number; x: number; y: number; w: number; prof: ShapeProfile; shapesAt: (c: Col, i: number) => { s: ShapeColumn["shapes"][number]; j: number; k: number; ex: string }[] }) {
  // over a strip, what it says; over the lane or river, the shapes
  const at = strip && strip.kind !== "bands" ? [] : shapesAt(col, i).filter((s) => !strip || !s.s.usual);
  const tot = col.c.rows[i];
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 300), top: y + 14 }}>
      <b>
        {col.c.column} · {prof.grain === "day" ? fmtDay(prof.labels[i]) : prof.labels[i]}
      </b>
      <div className="muted small">
        {fmtNum(tot)} rows · {fmtNum(tot - col.nonnull[i])} null
      </div>
      {strip && tot
        ? readStrip(col.c, strip, i, prof.precisions, f).map(([k, v]) => (
            <div key={k} className="tip-row">
              <span>{k}</span>
              <span>{v}</span>
            </div>
          ))
        : null}
      {at.slice(0, 8).map((s) => (
        <div key={s.j} className="tip-row">
          <span>
            <span className="dot" style={{ background: col.color[s.j] }} /> <span className="mono">{shapeName(s.s.shape)}</span>
          </span>
          <span>
            {fmtNum(s.k)} · <span className="mono">{longDecimals(s.ex) ? brief(s.ex) : s.ex.length > 24 ? s.ex.slice(0, 23) + "…" : s.ex}</span>
          </span>
        </div>
      ))}
      {col.c.placeholders.flatMap((p) => {
        const k = p.cells.find(([j]) => j === i)?.[1];
        return k
          ? [
              <div key={p.value} className="tip-row">
                <span>
                  <span className="hold-chip">placeholder?</span> <span className="mono">{holdText(p.value)}</span>
                </span>
                <span>{fmtNum(k)}</span>
              </div>,
            ]
          : [];
      })}
      {at.length > 8 ? <div className="muted small">+ {at.length - 8} more shapes</div> : null}
    </div>
  );
}
