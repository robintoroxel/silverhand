// Weekday Patterns: every table as weeks across and weekdays down, each day split into its hours (or one cell per day
// when the data spans years). The same hour of the same weekday lines up in a row, which is how the scan judges a
// slot: against the median of that slot in earlier weeks. Colour is that ratio (the Daily Counts scale) or the
// table's rhythm (rows per hour). Row-count and duplicate-row findings are outlined on their hours. Tables with
// findings come first, the worst at the top, each saying what is odd in its header; tables with nothing far from
// usual are folded into one line. Click an hour to compare it with the same slot in every week and to propose an
// anomaly for the hour or the day.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Anomaly, type Catalog, type Loom, type ScanState } from "../api";
import { fmtSeverity, STATUS_LABEL, toMarks, type Mark } from "../shared/findings";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { clampCam, cutText, fit, fly, prepare, useSize, useWheel, zoomAt, type Camera } from "../shared/canvas";
import { Scrollbar } from "../shared/Scrollbar";
import { countColor, countCss } from "../shared/countScale";
import { countsHash, dayOf, dayWin, findingHash, fitsLoom, fmtSeg, hourOf, hourWin, loomHash, navigate, segText, type Segment, type SharedProps, type Win } from "../links";
import { fmtRef, refShort, refText, usualSeries, type Ref } from "../shared/reference";
import { laneName, laneOf, lanesOf, laneWhere, SegmentControl, useSplits, type Lane } from "../shared/segments";
import { bySpanNoise, fmtWin, RefPicker, SelectionPanel, selPredicate, SpanTables } from "../shared/SelectionPanel";
import { brief, fmtNum, isoNoZ } from "../format";
import { clockChange, clockShort, clockText, fmtDay, fmtMult, localToUtc, MONTHS, pad2, parseDay, tzOffset, WEEKDAYS, type ClockChange } from "./time";

const BG = "#0f1114";
const OUT = "#14171b"; // outside the data
const CLOCK = "#f4f1ff"; // the notch of a clock change
const CLOCK_FONT = "600 10px system-ui, sans-serif"; // and of "+1 h" beside it
const CLOCK_TEXT = 26; // px the text takes
const LABEL_W = 46; // sticky weekday labels, px
const RIGHT_W = 52; // the same labels again at the right edge, px, and the scrollbar beside them
const TOP = 12; // px kept free above the tables, and for the week axis below them
const BOTTOM = 24;
const DAY_MS = 86_400_000;

/** World layout: a slot is 1 wide, with a gap between weeks that depends on the grain. Heights are multiples of a
 * weekday row's, which is set so that PER_VIEW tables fill the page when every week is in view: few, but large enough
 * to read. The others are a scroll away, and the one cut off at the bottom shows that there are more. */
const PER_VIEW = 2.5;
const WEEK_GAP = { hour: 2.5, day: 0.25 };
const PAD = 2; // above the first table and below the last
const ROW_GAP = 0.12;
const WEEKEND_GAP = 0.45; // extra, between Friday and Saturday: the rows read as 5 + 2
const HEAD = 1.2; // a table's header
const BLOCK = HEAD + 7 * (1 + ROW_GAP) + WEEKEND_GAP + 0.4; // a whole table
const FOLD = 1.2; // the line that stands for the quiet tables
const FOLD_PX = 24; // its height on screen at most
const ROW_MIN = 22; // px, on a low window
const ROW_MAX = 48; // px, when there are only one or two tables
const IMG_ROW = 5; // px per weekday in the cell image; its middle one is drawn, so smoothing never mixes two weekdays
/** Top of a weekday's row below the first one's, in row heights. */
const rowTop = (wd: number) => wd * (1 + ROW_GAP) + (wd >= 5 ? WEEKEND_GAP : 0);

/** Calm unless the slot is off by more than a quarter and by more than Poisson noise (3 sd): halving 300 rows
 * shows, 5 rows where 10 are usual does not. Returns log10(n / baseline) for the Daily Counts colour scale. */
export function ratioValue(n: number, b: number | null): number | null {
  if (b == null) return null;
  if (n === 0 && b < 3) return null;
  const calm = Math.abs(n - b) < 3 * Math.sqrt(b + 1) || Math.abs(Math.log2((n + 1) / (b + 1))) < 0.32;
  if (calm) return 0;
  return Math.max(-1.3, Math.min(2, Math.log10(Math.max(n, 0.05 * Math.max(b, 1)) / Math.max(b, 1))));
}
/** How sure it is that a slot is off at all, 0…1: from 3 to 6 standard deviations. */
const SURE: [number, number] = [3, 6];
/** … and from where a slot that is FAR off is listed: that is past counting noise already, so only its weeks' spread decides */
const SURE_LISTED = 2;
/**
 * By how many standard deviations a count is off its baseline. Counting noise alone is measured on square roots, which
 * make the steps even for small counts: 4 rows with none usual are 3, 3,000 with 1,000 usual are 46. Where the weeks
 * the baseline comes from (`ref`) differ by more than that, as while a table starts up, their own spread counts too.
 */
function deviations(n: number, b: number, ref: number[]): number {
  if (n === b || !ref.length) return 0;
  const noise = 2 * (Math.sqrt(n + 0.375) - Math.sqrt(b + 0.375));
  const spread = ref.length > 1 ? 1.4826 * median(ref.map((x) => Math.abs(x - b))) : 0;
  const extra = Math.max(0, spread ** 2 - (b + 1)) / (n - b) ** 2;
  return 1 / Math.sqrt(1 / noise ** 2 + extra);
}
/** The weeks a baseline is the median of, as the scan takes them: the same slot in the previous weeks, the next ones
 * while history is short; none where that can't tell a gap from a table that is starting up. `step`: slots a week; outside [lo, hi] nothing is known. */
function refWeeks(n: number[], k: number, step: number, lo: number, hi: number, loom: Loom): number[] {
  const take = (dir: 1 | -1) => Array.from({ length: loom.baseline_weeks }, (_, i) => k + dir * step * (i + 1)).filter((x) => x >= lo && x <= hi).map((x) => n[x]);
  const past = take(-1);
  if (past.length >= loom.min_history) return past;
  const next = take(1);
  // the table's first weeks: fewer rows than later, and never more until then, is a table starting up, not a gap
  return next.length && !(n[k] < median(next) && past.every((x) => x < median(next))) ? next : [];
}
/** The ratio a slot is coloured by: pulled towards usual while it may be chance, or the slot varies as much by itself.
 * What is written about a slot is its plain ratio. */
function paintValue(n: number, b: number | null, ref: () => number[]): number | null {
  const v = ratioValue(n, b);
  if (!v || b === null) return v;
  return v * Math.max(0, Math.min(1, (deviations(n, b, ref()) - SURE[0]) / (SURE[1] - SURE[0])));
}
/** A day or hour far from usual: at least this many times more or fewer rows. */
const FAR = 5;
/** A span from a link is kept while it shows at most this many times the weeks a flight to a selection shows (7). */
const SPAN_KEEP = 2.5;
/** a span's usual: the same span in this many weeks before (as the selection panel's reference) */
const EARLIER_WEEKS = 6;
const RUN = 3; // hours in a row that far off count in a small table too; fewer are noise
interface Odd {
  g: number; // grid day
  h: number | null; // its hour, or null for the whole day
  n: number;
  b: number;
  v: number; // ratioValue
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The slots of a table far from usual, farthest first, whether or not the scan flagged them. Judged at the scan's
 * grain: a small table by whole days, because its single hours are mostly counting noise, but a run of them in a day
 * counts (rows moved to other hours leave the day's total as usual). The first and the last day
 * of the data are left out: they are cut short, or hold a table's first load. */
function oddSlots(t: Loom["tables"][number] & { refsOf: (k: number) => number[] }, loom: Loom, against: Ref, inWinDay: (g: number) => boolean): Odd[] {
  const SL = loom.slots;
  const g0 = Math.floor(loom.lo / SL) + 1;
  const g1 = Math.floor(loom.hi / SL) - 1;
  const out: Odd[] = [];
  const far = (g: number, h: number | null, n: number, b: number | null, ref: () => number[]): Odd | null => {
    const v = ratioValue(n, b);
    return b != null && v != null && Math.abs(v) >= Math.log10(FAR) && deviations(n, b, ref()) >= SURE_LISTED ? { g, h, n, b, v } : null;
  };
  const hourRef = (k: number) => () => t.refsOf(k);
  const worst = (a: Odd, b: Odd) => (Math.abs(b.v) > Math.abs(a.v) ? b : a);
  if (SL === 1 || t.scan_grain === "hour") {
    for (let k = g0 * SL; k < (g1 + 1) * SL; k++) {
      const o = far(Math.floor(k / SL), SL === 1 ? null : k % SL, t.n[k], t.b[k], hourRef(k));
      if (o) out.push(o);
    }
  } else {
    // the scan's baseline, over days: the same weekday in the previous weeks, the next ones while history is short
    const days = Array.from({ length: g1 + 1 }, (_, g) => (g < g0 ? 0 : t.n.slice(g * SL, g * SL + SL).reduce((a, b) => a + b, 0)));
    for (let g = g0; g <= g1; g++) {
      const du = against.kind === "earlier" ? null : usualSeries(days, 1, against, { lo: g0, hi: g1, inWin: inWinDay });
      const ref = du ? du.refs(g) : refWeeks(days, g, 7, g0, g1, loom);
      const day = far(g, null, days[g], du ? du.usual(g) : ref.length ? median(ref) : null, () => ref);
      let run: Odd[] = [];
      let longest: Odd[] = [];
      for (let h = 0; h < SL; h++) {
        const o = far(g, h, t.n[g * SL + h], t.b[g * SL + h], hourRef(g * SL + h));
        run = o ? [...run, o] : [];
        if (run.length > longest.length) longest = run;
      }
      const o = day ?? (longest.length >= RUN ? longest.reduce(worst) : null);
      if (o) out.push(o);
    }
  }
  return out.sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
}

/** Dismissed findings and rejected anomalies: a person judged them ordinary. */
const isActive = (m: Mark) => m.status !== "dismissed" && m.status !== "rejected";
/** Open findings first, then those already proposed or further, dismissed ones last; the worst first in each. */
const byUrgency = (a: Mark, b: Mark) => {
  const rank = (m: Mark) => (m.status === "open" ? 0 : isActive(m) ? 1 : 2);
  return rank(a) - rank(b) || b.f.severity - a.f.severity;
};

const flow = (t: number) => {
  // teal ramp for the rhythm view
  const s: [number, [number, number, number]][] = [
    [0, [0x12, 0x16, 0x1a]],
    [0.2, [0x0f, 0x3a, 0x3d]],
    [0.6, [0x1f, 0x8a, 0x82]],
    [1, [0xb8, 0xf5, 0xec]],
  ];
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < s.length; i++)
    if (t <= s[i][0]) {
      const [t0, a] = s[i - 1];
      const [t1, b] = s[i];
      const k = (t - t0) / (t1 - t0);
      return `rgb(${a.map((x, j) => Math.round(x + (b[j] - x) * k)).join(",")})`;
    }
  return "rgb(184,245,236)";
};
const rgb = (c: [number, number, number]) => `rgb(${c.map((x) => Math.round(x * 255)).join(",")})`;

/** A weekday's name at both edges of its row. */
function drawLabel(ctx: CanvasRenderingContext2D, wd: number, y: number, h: number, w: number, color: string, bold: boolean) {
  ctx.fillStyle = color;
  ctx.font = `${bold ? "600 " : ""}${Math.max(11, Math.min(14, h * 0.7))}px system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillText(WEEKDAYS[wd], LABEL_W - 7, y + h / 2 + 0.5);
  ctx.textAlign = "left";
  ctx.fillText(WEEKDAYS[wd], w - RIGHT_W + 7, y + h / 2 + 0.5);
}

interface Props {
  catalog: Catalog;
  scan: ScanState | null;
  anomalies: Anomaly[];
  table: string | null;
  day: string | null;
  hour: number | null;
  findingId: string | null;
  onCreated: () => void;
  onLink: (ids: string[], anomalyId: string) => Promise<void>;
}

type AllProps = Props & SharedProps;

interface T {
  /** the values its usual comes from, per cell (whose spread says how much a slot varies by itself) */
  refsOf: (k: number) => number[];
  /** the lane's key: the table's name, or with a segment the table's and the segment's */
  name: string;
  /** the table it counts the rows of, and the segment it keeps to */
  table: string;
  seg: Segment | null;
  label: string;
  scan_grain: string;
  n: number[];
  b: (number | null)[];
  p99: number;
  odd: Odd[];
  marks: Mark[]; // its findings that count (not dismissed), most urgent first
  y: number; // world y of the header
}

/** A place on the canvas that can be clicked, other than an hour. */
interface Hot {
  x: number;
  y: number;
  w: number;
  h: number;
  act: () => void;
}

export function WeekdayPatterns({ catalog, scan, anomalies, table, day, hour, findingId, onCreated, onLink, win, seg, split, against, span, onSpan }: AllProps) {
  const [loom, setLoom] = useState<Loom | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null); // the hovered cell's outline, so that hovering does not redraw everything
  const [cam, setCam] = useState<Camera | null>(null);
  const [mode, setMode] = useState<"ratio" | "rows">(() => (localStorage.getItem("sh.loom.mode") === "rows" ? "rows" : "ratio"));
  const [allFindings, setAllFindings] = useState(() => localStorage.getItem("sh.loom.all") === "1");
  const [hover, setHover] = useState<{ t: T; k: number; x: number; y: number } | null>(null);
  const [foldOpen, setFoldOpen] = useState(false); // the quiet tables are shown
  const hots = useRef<Hot[]>([]); // what the last drawing made clickable
  const [overHot, setOverHot] = useState(false);
  const [overClock, setOverClock] = useState<{ g: number; x: number; y: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  /** Ctrl+drag across a table's cells: the first and the current one, in time order whichever way it goes */
  const [sweep, setSweep] = useState<{ t: string; a: number; b: number } | null>(null);
  /** "+1 h" beside the notches of the clock changes; a click on any of them switches it for all */
  const [clockLabels, setClockLabels] = useState(() => localStorage.getItem("sh.loom.clock") !== "0");
  useEffect(() => localStorage.setItem("sh.loom.clock", clockLabels ? "1" : "0"), [clockLabels]);
  useEffect(() => localStorage.setItem("sh.loom.mode", mode), [mode]);
  useEffect(() => localStorage.setItem("sh.loom.all", allFindings ? "1" : "0"), [allFindings]);

  useEffect(() => {
    setLoom(null);
    setCam(null);
    setFoldOpen(false);
    setLaneData(new Map());
    asked.current = new Set();
    api.loom().then(setLoom).catch((e) => setErr(String(e.message ?? e)));
  }, [catalog.generation]);

  // the selected table split by a column, or kept to a segment: each part a lane of its own, counted on its rows only
  const splits = useSplits(table);
  const splitCol = split ? (splits.find((c) => c.column === split) ?? null) : null;
  const segKey = seg ? fmtSeg(seg) : "";
  const lanes = useMemo<Lane[]>(() => (table && (splitCol || seg) ? lanesOf(table, splitCol, seg) : []), [table, splitCol, segKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [laneData, setLaneData] = useState<Map<string, Loom["tables"][number]>>(() => new Map());
  const asked = useRef(new Set<string>()); // lanes loaded or loading
  useEffect(() => {
    const info = catalog.tables.find((x) => x.name === table);
    for (const l of lanes)
      if (!asked.current.has(l.key)) {
        asked.current.add(l.key);
        api
          .loomOf(l.table, laneWhere(info, l.seg))
          .then((r) => setLaneData((m) => new Map(m).set(l.key, r.tables[0])))
          .catch((e) => (asked.current.delete(l.key), setErr(String(e.message ?? e))));
      }
  }, [lanes]); // eslint-disable-line react-hooks/exhaustive-deps
  /** the lane the selection is on: the table's, or the part of its split the segment selects (none while no part is) */
  const selKey = table ? (lanes.length ? (laneOf(lanes, seg)?.key ?? null) : table) : null;

  const tz = loom?.tz ?? "UTC";
  const SL = loom?.slots ?? 24;
  const CW = SL + WEEK_GAP[loom?.grain ?? "hour"]; // a week column
  const NW = loom?.weeks ?? 0;
  const viewW = Math.max(10, size.w - LABEL_W - RIGHT_W);
  const viewH = Math.max(10, size.h - TOP - BOTTOM);
  const homeS = (viewW / (NW * CW + 2)) * 0.98; // every week in view
  const mondayMs = loom?.monday ? Date.UTC(...(parseDay(loom.monday) as [number, number, number])) : 0;
  const slotMs = SL === 24 ? 3_600_000 : DAY_MS;
  /** the reference as a key, and a picked window's first and last cell */
  const againstKey = fmtRef(against) ?? "";
  const winK: [number, number] = against.kind === "win" ? [Math.ceil((against.win[0] + tzOffset(against.win[0], tz) - mondayMs) / slotMs), Math.floor((against.win[1] - 1 + tzOffset(against.win[1] - 1, tz) - mondayMs) / slotMs)] : [0, -1];

  const marks = useMemo(() => toMarks((scan?.findings ?? []).filter((f) => allFindings || fitsLoom(f)), anomalies), [scan, anomalies, allFindings]);
  const loomMarks = useMemo(() => toMarks((scan?.findings ?? []).filter(fitsLoom), anomalies), [scan, anomalies]);
  const scanned = !!scan && scan.state !== "running" && (scan.finished != null || scan.findings.length > 0);

  const base = useMemo(
    () =>
      (loom?.tables ?? [])
        .flatMap((t) => {
          const own = { ...t, table: t.name, seg: null, label: t.name };
          // a split's parts once they are all there; until then the table as it is
          if (t.name !== table || !lanes.length || lanes.some((l) => !laneData.has(l.key))) return [own];
          return lanes.map((l) => ({ ...laneData.get(l.key)!, name: l.key, table: l.table, seg: l.seg, label: laneName(l) }));
        })
        .map((t) => {
          const s = t.n.filter((x) => x > 0).sort((a, b) => a - b);
          // the reference: the scan's baseline (the 6 weeks before), or the day before, or the picked window
          const u = against.kind === "earlier" ? null : usualSeries(t.n, SL, against, { lo: loom!.lo, hi: loom!.hi, inWin: (k) => k >= winK[0] && k <= winK[1] });
          const b = u ? t.n.map((_, k) => (k < loom!.lo || k > loom!.hi ? null : u.usual(k))) : t.b;
          const refsOf = u ? u.refs : (k: number) => refWeeks(t.n, k, 7 * SL, loom!.lo, loom!.hi, loom!);
          const r = { ...t, b, refsOf };
          return { ...r, p99: s[Math.floor(s.length * 0.99)] || 1, odd: oddSlots(r, loom!, against, (g) => g * SL <= winK[1] && (g + 1) * SL - 1 >= winK[0]) };
        }),
    [loom, table, lanes, laneData, againstKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  /** Tables worth a look first: by their most urgent finding, then those far from usual that the scan did not flag.
   * Before a scan nothing is known to be quiet, and when every table is quiet there is nothing to put first: then all
   * tables are shown, in the catalog's order. */
  const ranked = useMemo(() => {
    const local = (ms: number) => ms + tzOffset(ms, tz) - mondayMs;
    const all = base.map((t) => {
      // a slot the scan flagged is told by its finding, or was dismissed: only the others are news
      const spans = loomMarks.filter((m) => m.f.table === t.table).map((m) => [local(m.f.start), local(m.f.end)]);
      const odd = t.odd.filter((o) => {
        const a = o.g * DAY_MS + (o.h ?? 0) * 3_600_000;
        const b = a + (o.h == null ? DAY_MS : 3_600_000);
        return !spans.some(([s, e]) => s < b && e > a);
      });
      return { ...t, odd, marks: marks.filter((m) => m.f.table === t.table && isActive(m)).sort(byUrgency), dismissed: loomMarks.filter((m) => m.f.table === t.table && !isActive(m)).length };
    });
    const loud = all.filter((t) => t.marks.length || t.odd.length);
    if (!scanned || !loud.length) return { loud: all, quiet: [] };
    loud.sort((a, b) => (a.marks.length && b.marks.length ? byUrgency(a.marks[0], b.marks[0]) : b.marks.length - a.marks.length || Math.abs(b.odd[0].v) - Math.abs(a.odd[0].v)));
    return { loud, quiet: all.filter((t) => !loud.includes(t)) };
  }, [base, marks, loomMarks, scanned, tz, mondayMs]);

  const foldH = ranked.quiet.length ? FOLD : 0;
  const RH = Math.min(ROW_MAX, Math.max(ROW_MIN, (viewH - 2 * PAD * homeS) / Math.min(BLOCK * PER_VIEW, BLOCK * Math.max(1, ranked.loud.length) + foldH))) / homeS; // a weekday row
  const TH = HEAD * RH;
  const TB = BLOCK * RH;
  /** The tables in view, top to bottom, and the line of the folded ones. A selected table is never folded away; when
   * the fold is open it keeps its place. */
  const { tables, fold, H } = useMemo(() => {
    const picked = foldOpen ? [] : ranked.quiet.filter((t) => t.table === table);
    const folded = ranked.quiet.filter((t) => !picked.includes(t));
    const tables: T[] = [...ranked.loud, ...picked].map((t, i) => ({ ...t, y: i * TB }));
    let H = tables.length * TB;
    const fold = folded.length ? { y: H, names: folded.map((t) => t.label + (t.dismissed ? ` (${t.dismissed} dismissed)` : "")) } : null;
    if (fold) H += FOLD * RH;
    if (fold && foldOpen)
      for (const t of folded) {
        tables.push({ ...t, y: H });
        H += TB;
      }
    return { tables, fold, H };
  }, [ranked, foldOpen, table, TB, RH]);
  /** every cell's colour, and the same as an image (a pixel per hour, IMG_ROW equal rows per weekday) for when cells are tiny */
  const paint = useMemo(
    () =>
      new Map(
        base.map((t): [string, { css: string[]; img: HTMLCanvasElement | null }] => {
          const css = t.n.map((n, k) => {
            if (!loom || k < loom.lo || k > loom.hi) return OUT;
            const v = mode === "ratio" ? paintValue(n, t.b[k], () => t.refsOf(k)) : null;
            const u = Math.sqrt(Math.min(1, n / t.p99));
            return mode === "rows" ? flow(u) : v == null ? flow(u * 0.35) : rgb(countColor(v));
          });
          if (SL !== 24) return [t.name, { css, img: null }];
          const img = document.createElement("canvas");
          img.width = Math.max(1, NW * SL);
          img.height = 7 * IMG_ROW;
          const ctx = img.getContext("2d")!;
          css.forEach((c, k) => {
            const g = Math.floor(k / SL);
            ctx.fillStyle = c;
            ctx.fillRect(Math.floor(g / 7) * SL + (k % SL), (g % 7) * IMG_ROW, 1, IMG_ROW);
          });
          return [t.name, { css, img }];
        }),
      ),
    [base, mode, loom, SL, NW],
  );

  // grid arithmetic: cell k = slot k % SL of grid day ⌊k / SL⌋, counted from the Monday in the reporting zone
  const inData = (k: number) => !!loom && k >= loom.lo && k <= loom.hi;
  const dayKeyOf = (g: number) => new Date(mondayMs + g * DAY_MS).toISOString().slice(0, 10);
  const slotOfMs = (ms: number) => Math.floor((ms + tzOffset(ms, tz) - mondayMs) / slotMs);
  const cellStart = (k: number) => {
    const d = new Date(mondayMs + Math.floor(k / SL) * DAY_MS);
    return localToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SL === 24 ? k % SL : 0, 0, tz);
  };
  const xOfCell = (k: number) => {
    const g = Math.floor(k / SL);
    return Math.floor(g / 7) * CW + (k % SL);
  };
  /** the grid days whose clock was changed: an hour that is missing or counted twice there is no fault */
  const clock = useMemo(() => {
    const out = new Map<number, ClockChange>();
    if (!loom?.monday) return out;
    for (let g = Math.floor(loom.lo / SL); g <= Math.floor(loom.hi / SL); g++) {
      const c = clockChange(dayKeyOf(g), tz);
      if (c) out.set(g, c);
    }
    return out;
  }, [loom, SL, tz]); // eslint-disable-line react-hooks/exhaustive-deps
  /** the clock change a cell is affected by: its hour, or its day where that is one cell */
  const clockAt = (k: number): ClockChange | null => {
    const c = clock.get(Math.floor(k / SL));
    return c && (SL === 1 || c.hour === k % SL) ? c : null;
  };
  const yOfRow = (t: T, wd: number) => t.y + TH + rowTop(wd) * RH;

  const openFinding = (m: Mark) => navigate(loomHash({ table: m.f.table, day: dayOf(m.f.start, tz), hour: SL === 24 ? hourOf(m.f.start, tz) : null, finding: m.f.id }), true);

  /** a day's place among the days the loom draws, from its first Monday */
  const dayIndex = (d: string) => Math.round((Date.UTC(...(parseDay(d) as [number, number, number])) - mondayMs) / DAY_MS);
  const sel = useMemo(() => {
    const t = tables.find((x) => x.name === selKey);
    if (!t || !day || !loom) return null;
    const g = dayIndex(day);
    if (g < 0 || g >= NW * 7) return null;
    return { t, g, h: SL === 24 && hour != null ? hour : null };
  }, [tables, selKey, day, hour, loom, mondayMs, NW, SL]);
  /** a span of every table, carried from Daily Counts: a window and its first day, no table */
  const allSpan = !table && !!day && !!win;

  // ---------------------------------------------------------------- camera: everything first; links fly to their cell
  const content = (s: number) => ({ x: -1, y: -PAD, w: NW * CW + 2, h: Math.max(H + 2 * PAD, viewH / s) }); // few tables start at the top
  const view = { x: LABEL_W, y: TOP, w: viewW, h: viewH };
  /** The tables can't be dragged out of view: zoomed out they stay between the labels and at the top, zoomed in their edges stop at the view's. */
  const bound = (c: Camera): Camera => (size.w ? clampCam(c, content(c.s), view, size.w, size.h) : c);
  const home = () => bound({ s: homeS, cx: 0, cy: -1e9 }); // every week, from the first table down
  const shown = useRef<string | null>(null);
  const flight = useRef<(() => void) | null>(null);
  const landsAt = useRef(0); // when the flight under way ends
  useEffect(() => () => flight.current?.(), []);
  const stopFlight = () => {
    flight.current?.();
    landsAt.current = 0;
  };
  // a resize, the scan's findings, a decision on one or the fold move the tables: keep the same rows in view (the
  // selected table's if there is one, else the top if it was there), and all weeks if they were
  const laidOut = useRef({ RH, homeS, h: size.h, ys: new Map<string, number>() });
  useEffect(() => {
    const was = laidOut.current;
    const ys = new Map(tables.map((t) => [t.name, t.y]));
    laidOut.current = { RH, homeS, h: size.h, ys };
    if (!loom || !size.w) return;
    setHover(null);
    if (performance.now() < landsAt.current) {
      stopFlight(); // it was heading for where its table used to be
      shown.current = null;
    }
    setCam((c) => {
      if (!c) return c;
      const s = c.s <= was.homeS * 1.01 ? homeS : Math.max(homeS, c.s);
      const y0 = selKey ? was.ys.get(selKey) : undefined;
      const y1 = selKey ? ys.get(selKey) : undefined;
      if (y0 !== undefined && y1 !== undefined) return bound({ ...c, s, cy: y1 + ((c.cy - y0) * RH) / was.RH });
      const atTop = c.cy - (was.h / 2 - TOP) / c.s <= 0;
      return bound({ ...c, s, cy: atTop ? -1e9 : (c.cy * RH) / was.RH });
    });
  }, [size.w, size.h, tables]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!loom || !size.w || cam) return;
    if (!span) return setCam(home());
    // a header link asks for the time that was in view on the page before: those weeks, the selected table at the top
    const wk = (ms: number) => Math.max(0, Math.min(NW - 1, Math.floor(slotOfMs(ms) / SL / 7)));
    const wa = wk(span[0]);
    const wb = wk(span[1] - 1);
    const s = Math.max(homeS, (viewW / ((wb - wa + 1) * CW)) * 0.98);
    const t = tables.find((x) => x.table === table);
    // the selected weekday in the middle; a table without a day at the top
    // a span of every table: its first weekday on the table at the top
    const row = sel ? { t: sel.t, wd: sel.g % 7 } : allSpan && tables.length ? { t: tables[0], wd: (((dayIndex(day!) % 7) + 7) % 7) } : null;
    const cy = row ? yOfRow(row.t, row.wd) + RH / 2 - (size.h / 2 - TOP - viewH / 2) / s : t ? t.y - PAD + (size.h / 2 - TOP) / s : -1e9;
    setCam(bound({ s, cx: ((wa + wb + 1) * CW) / 2 - (size.w / 2 - LABEL_W - viewW / 2) / s, cy }));
    // the span holds the selection: no flight to it, unless its week is too small to read there
    if (wb - wa + 1 <= SPAN_KEEP * 7) shown.current = `${table}.${day}.${hour}`;
  }, [loom, size.w, cam]); // eslint-disable-line react-hooks/exhaustive-deps
  // the time in view, for the header links: the weeks in view
  useEffect(() => {
    if (!loom || !cam || !size.w || !NW) return;
    const x0 = toW(LABEL_W, 0, cam)[0];
    const x1 = toW(size.w - RIGHT_W, 0, cam)[0];
    const wa = Math.max(0, Math.min(NW - 1, Math.floor(x0 / CW)));
    const wb = Math.max(wa, Math.min(NW - 1, Math.floor(x1 / CW)));
    onSpan([cellStart(wa * 7 * SL), cellStart((wb + 1) * 7 * SL)]);
  }, [cam, loom, size.w, NW]); // eslint-disable-line react-hooks/exhaustive-deps
  const target = findingId ? (loomMarks.find((m) => m.f.id === findingId)?.f ?? null) : null;
  useEffect(() => {
    if (!loom || !cam || !size.w) return;
    if (target && (target.table !== table || dayOf(target.start, tz) !== day)) {
      navigate(loomHash({ table: target.table, day: dayOf(target.start, tz), hour: SL === 24 ? hourOf(target.start, tz) : null, finding: target.id }), true);
      return;
    }
    const key = `${table}.${day}.${hour}`;
    if (shown.current === key) return;
    // a table without a day (a link from another page): bring the table to the top, at the same zoom
    const only = !sel && table ? tables.find((t) => t.table === table) : undefined;
    if (!sel && !only) return;
    shown.current = key;
    let to: Camera;
    if (sel) {
      // fly to the selected week and the weeks around it, all seven weekdays of the table
      const w = Math.floor(sel.g / 7);
      to = bound(fit({ x: Math.max(0, w - 3) * CW - 1, y: sel.t.y - 1, w: Math.min(NW, 7) * CW, h: TB + 2 }, viewW, viewH, 0.9));
    } else to = bound({ ...cam, cy: only!.y - PAD + (size.h / 2 - TOP) / cam.s });
    flight.current?.();
    // not the effect's cleanup: the camera changes every frame of the flight, which re-runs this effect
    landsAt.current = performance.now() + 500;
    flight.current = fly(cam, to, setCam, 450);
  }, [loom, cam, size.w, size.h, sel, tables, target, table, day, hour, tz]); // eslint-disable-line react-hooks/exhaustive-deps

  const toS = (x: number, y: number, c: Camera) => [(x - c.cx) * c.s + size.w / 2, (y - c.cy) * c.s + size.h / 2] as const;
  const toW = (px: number, py: number, c: Camera) => [c.cx + (px - size.w / 2) / c.s, c.cy + (py - size.h / 2) / c.s] as const;

  /** What a table's header says is odd: its most urgent finding, else its slot farthest from usual. */
  const headline = (t: T): { text: string; color: string; act: () => void } | null => {
    const [m] = t.marks;
    if (m) {
      const more = t.marks.length > 1 ? ` · +${t.marks.length - 1} more` : "";
      const status = m.status === "open" ? "" : ` (${STATUS_LABEL[m.status]})`;
      return { text: `${brief(m.f.text)}${status}${more}`, color: m.color, act: () => openFinding(m) };
    }
    const [o] = t.odd;
    if (!o) return null;
    const n = t.odd.length;
    const unit = SL === 24 && t.scan_grain === "hour" ? "hour" : "day";
    const hours = unit === "day" && t.odd.some((x) => x.h != null) ? " with hours" : ""; // small tables: a run within the day
    const day = dayKeyOf(o.g);
    return {
      text: `${n} ${unit}${n === 1 ? "" : "s"}${hours} at least ${FAR}× off${scanned ? ", not flagged by the scan" : ""}: ${fmtNum(o.n)} rows where ~${fmtNum(o.b)} are usual on ${fmtDay(day)}${o.h == null ? "" : ` ${pad2(o.h)}:00`}`,
      color: rgb(countColor(o.v)),
      act: () => navigate(loomHash({ table: t.table, seg: t.seg ?? undefined, day, hour: o.h }), true),
    };
  };
  /** whether a row has room for the text beside a notch */
  const clockFits = (c: Camera) => RH * c.s >= 10;
  /** The notches of the clock changes in view, by table from the top; `text`: how far the clock was moved, beside the notch where the row has room. */
  const notches = (c: Camera): { t: T; g: number; x: number; y: number; r: number; text: string; tx: number }[] => {
    const r = Math.max(3.5, Math.min(6, c.s * 0.45));
    return tables.flatMap((t) =>
      [...clock].flatMap(([g, ch]) => {
        const [x, y] = toS(Math.floor(g / 7) * CW + (SL === 24 ? ch.hour : 0) + 0.5, yOfRow(t, g % 7), c);
        if (x < LABEL_W || x > size.w - RIGHT_W || y < 4 || y > size.h - 24) return [];
        const left = x + r + 2 + CLOCK_TEXT > size.w - RIGHT_W; // at the right edge it goes on the other side
        return [{ t, g, x, y, r, text: clockLabels && clockFits(c) ? clockShort(ch) : "", tx: left ? x - r - 2 - CLOCK_TEXT : x + r + 2 }];
      }),
    );
  };

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !loom || !cam || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    const s = cam.s;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size.w, size.h);
    const [wx0, wy0] = toW(0, 0, cam);
    const [wx1, wy1] = toW(size.w, size.h, cam);
    const w0 = Math.max(0, Math.floor(wx0 / CW));
    const w1 = Math.min(NW, Math.ceil(wx1 / CW));
    const marked = notches(cam);
    const bars = SL === 24 && s >= 7; // far enough in: each hour a bar with its baseline as a tick
    const sw = Math.max(0.6, s - (s > 3 ? 0.5 : 0));
    ctx.imageSmoothingEnabled = s < 1; // shrunk, every hour still counts; enlarged, cells stay crisp
    hots.current = [];
    for (const t of tables) {
      const { css, img } = paint.get(t.name)!;
      if (t.y > wy1 || t.y + TB < wy0) continue;
      const [, hy] = toS(0, t.y, cam);
      if (TH * s > 10) {
        const info = catalog.tables.find((x) => x.name === t.table);
        const px = Math.max(11, Math.min(14, TH * s * 0.45));
        const ty = hy + TH * s * 0.45;
        const full = `${info?.database ?? ""}.${info?.schema ?? ""}.${t.label}`;
        let x = Math.max(LABEL_W + 4, toS(0, 0, cam)[0]);
        ctx.fillStyle = "#e8eaee";
        ctx.font = `600 ${px}px system-ui, sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(full, x, ty);
        x += ctx.measureText(full).width + 14;
        // what is odd in it, and a click away
        const line = headline(t);
        const room = size.w - RIGHT_W - x - 12;
        if (line && room > 60) {
          ctx.font = `${px}px system-ui, sans-serif`;
          const text = cutText(ctx, line.text, room);
          ctx.fillStyle = line.color;
          ctx.beginPath();
          ctx.arc(x + 3, ty, 3, 0, 2 * Math.PI);
          ctx.fill();
          ctx.fillStyle = "#b5bcc7";
          ctx.fillText(text, x + 12, ty);
          hots.current.push({ x, y: ty - 10, w: 12 + ctx.measureText(text).width, h: 20, act: line.act });
        }
      }
      for (let wd = 0; wd < 7; wd++) {
        const [, ry] = toS(0, yOfRow(t, wd), cam);
        const rh = RH * s;
        if (ry > size.h || ry + rh < 0) continue;
        for (let w = w0; w < w1; w++) {
          const g = w * 7 + wd;
          const [cx] = toS(w * CW, 0, cam);
          if (bars) {
            ctx.fillStyle = "#15191e";
            ctx.fillRect(cx, ry, SL * s, rh);
          }
          if (img && s <= 3) {
            ctx.drawImage(img, w * SL, wd * IMG_ROW + 2, SL, 1, cx, ry, SL * s, rh);
            continue;
          }
          for (let h = 0; h < SL; h++) {
            const k = g * SL + h;
            const x = cx + h * s;
            if (!inData(k)) {
              ctx.fillStyle = OUT;
              ctx.fillRect(x, ry, sw, rh);
              continue;
            }
            const n = t.n[k];
            ctx.fillStyle = css[k];
            if (bars) {
              const bh = Math.min(1, n / t.p99) * (rh - 2);
              ctx.fillRect(x, ry + rh - 1 - bh, sw, Math.max(n ? 1 : 0, bh));
              const b = t.b[k];
              if (b != null) {
                ctx.fillStyle = "#ffd166";
                ctx.fillRect(x, ry + rh - 1 - Math.min(1, b / t.p99) * (rh - 2) - 0.75, sw, 1.5);
              }
            } else ctx.fillRect(x, ry, sw, rh);
          }
        }
      }
      // findings: an outline over their hours, one box per day they touch, in the finding's status colour
      for (const m of marks) {
        if (m.f.table !== t.table) continue;
        const k0 = slotOfMs(m.f.start);
        const k1 = slotOfMs(m.f.end - 1);
        for (let g = Math.floor(k0 / SL); g <= Math.floor(k1 / SL); g++) {
          const w = Math.floor(g / 7);
          if (w < w0 - 1 || w > w1) continue;
          const a = Math.max(k0, g * SL) - g * SL;
          const b = Math.min(k1, g * SL + SL - 1) - g * SL;
          const [x, y] = toS(w * CW + a, yOfRow(t, g % 7), cam);
          ctx.strokeStyle = m.color;
          ctx.lineWidth = m.f.id === findingId ? 2.5 : s > 4 ? 1.8 : 1.2;
          ctx.strokeRect(x - 0.5, y - 0.5, Math.max(2, (b - a + 1) * s) + 1, RH * s + 1);
        }
      }
      // clock changes: a notch in the top edge of the hour, and how far the clock was moved
      for (const { x, y, r, text, tx } of marked.filter((m) => m.t === t)) {
        ctx.beginPath();
        ctx.moveTo(x - r, y - 1);
        ctx.lineTo(x + r, y - 1);
        ctx.lineTo(x, y - 1 + r * 1.3);
        ctx.closePath();
        ctx.fillStyle = CLOCK;
        ctx.fill();
        ctx.strokeStyle = BG;
        ctx.lineWidth = 1;
        ctx.stroke();
        if (!text) continue;
        ctx.font = CLOCK_FONT;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.lineWidth = 3;
        const ty = y + Math.min(RH * s, 14) / 2;
        ctx.strokeText(text, tx, ty); // dark around it: it lies over the next hours
        ctx.fillStyle = CLOCK;
        ctx.fillText(text, tx, ty);
      }
      // a selected window of more than one cell: every cell in it
      let spanned = false;
      if (((sel && sel.t === t) || allSpan) && win && !sweep) {
        const a = Math.max(loom.lo, slotOfMs(win[0]));
        const b = Math.min(loom.hi, slotOfMs(win[1] - 1));
        if (b > a) {
          dimOutside(ctx, t, a, b, cam);
          boxCells(ctx, t, a, b, cam);
          spanned = true;
        }
      }
      if (sel && sel.t === t && !spanned) {
        const w = Math.floor(sel.g / 7);
        const [x, y] = toS(w * CW + (sel.h ?? 0), yOfRow(t, sel.g % 7), cam);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x - 1, y - 1, (sel.h != null ? Math.max(3, s) : SL * s) + 2, RH * s + 2);
        if (sel.h != null) {
          // the same slot in every other week
          ctx.fillStyle = "rgba(255,255,255,0.55)";
          for (let k = w0; k < w1; k++) if (k !== w) ctx.fillRect(toS(k * CW + sel.h, 0, cam)[0], y - 3, Math.max(1.5, s), 2);
        }
      }
      // weekday labels, sticky at both edges
      const selWd = sel?.t === t ? sel.g % 7 : -1;
      ctx.fillStyle = "rgba(15,17,20,0.92)";
      const ly = toS(0, yOfRow(t, 0), cam)[1] - 2;
      const lh = (rowTop(6) + 1) * RH * s + 4;
      ctx.fillRect(0, ly, LABEL_W, lh);
      ctx.fillRect(size.w - RIGHT_W, ly, RIGHT_W, lh);
      for (let wd = 0; wd < 7; wd++) drawLabel(ctx, wd, toS(0, yOfRow(t, wd), cam)[1], RH * s, size.w, wd === selWd ? "#ffffff" : wd >= 5 ? "#8f98a5" : "#c3c9d2", wd === selWd);
    }
    if (fold) {
      const [fx, fy] = toS(0, fold.y, cam);
      const x = Math.max(LABEL_W + 4, fx);
      const w = size.w - RIGHT_W - x - 4;
      const h = Math.min(FOLD_PX, FOLD * RH * s);
      ctx.fillStyle = "#15181d";
      ctx.fillRect(x, fy, w, h);
      ctx.fillStyle = "#8a919c";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const n = fold.names.length;
      ctx.fillText(cutText(ctx, `${foldOpen ? "▾" : "▸"} ${n} quiet ${n === 1 ? "table" : "tables"}${foldOpen ? "" : `: ${fold.names.join(", ")}`}`, w - 16), x + 8, fy + h / 2);
      hots.current.push({ x, y: fy, w, h, act: () => setFoldOpen(!foldOpen) });
    }
    // week axis along the bottom: the Monday of each week, hours when a week is wide
    ctx.fillStyle = "rgba(15,17,20,0.9)";
    ctx.fillRect(0, size.h - 20, size.w, 20);
    ctx.fillStyle = "#8a919c";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const colPx = CW * s;
    const every = colPx > 60 ? 1 : colPx > 30 ? 2 : colPx > 12 ? 4 : 13;
    for (let w = w0; w < w1; w++) {
      if (w % every) continue;
      const d = new Date(mondayMs + w * 7 * DAY_MS);
      const x = toS(w * CW, 0, cam)[0];
      if (x > LABEL_W && x < size.w - 40) ctx.fillText(`${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${d.getUTCMonth() === 0 || w === w0 ? " " + d.getUTCFullYear() : ""}`, x + 1, size.h - 10);
    }
    if (SL === 24 && colPx > 260)
      for (let w = w0; w < w1; w++)
        for (let h = 6; h < 24; h += 6) {
          const x = toS(w * CW + h, 0, cam)[0];
          if (x > LABEL_W) {
            ctx.fillStyle = "#5b626d";
            ctx.fillText(pad2(h), x + 1, size.h - 10);
          }
        }
  }, [loom, cam, size, tables, fold, foldOpen, paint, marks, sel, findingId, catalog, tz, clock, clockLabels, win, sweep]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const c = over.current;
    const ctx = c && cam && size.w ? prepare(c, size.w, size.h) : null;
    if (!ctx || !cam) return;
    ctx.clearRect(0, 0, size.w, size.h);
    const st = sweep ? tables.find((x) => x.name === sweep.t) : undefined;
    if (sweep && st) {
      dimOutside(ctx, st, Math.min(sweep.a, sweep.b), Math.max(sweep.a, sweep.b), cam);
      boxCells(ctx, st, Math.min(sweep.a, sweep.b), Math.max(sweep.a, sweep.b), cam);
    }
    if (!hover) return;
    const wd = Math.floor(hover.k / SL) % 7;
    const [x, y] = toS(xOfCell(hover.k), yOfRow(hover.t, wd), cam);
    // the whole weekday: its row lit from label to label
    ctx.fillStyle = "rgba(255,255,255,0.09)";
    ctx.fillRect(LABEL_W, y, size.w - LABEL_W - RIGHT_W, RH * cam.s);
    ctx.fillStyle = "#e8eaee";
    ctx.fillRect(6, y, LABEL_W - 8, RH * cam.s);
    ctx.fillRect(size.w - RIGHT_W + 2, y, RIGHT_W - 8, RH * cam.s);
    drawLabel(ctx, wd, y, RH * cam.s, size.w, "#0f1114", true);
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x - 0.5, y - 0.5, Math.max(2, cam.s) + 1, RH * cam.s + 1);
  }, [hover, cam, size, sweep]); // eslint-disable-line react-hooks/exhaustive-deps
  /** A white box around the cells a..b of a table, one per day: a day's hours are side by side in its row. */
  const boxCells = (ctx: CanvasRenderingContext2D, t: T, a: number, b: number, c: Camera) => {
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    for (let g = Math.floor(a / SL); g <= Math.floor(b / SL); g++) {
      const k0 = Math.max(a, g * SL);
      const k1 = Math.min(b, g * SL + SL - 1);
      const [x, y] = toS(xOfCell(k0), yOfRow(t, g % 7), c);
      const w = Math.max(2, (k1 - k0 + 1) * c.s);
      if (x + w < LABEL_W || x > size.w - RIGHT_W || y + RH * c.s < 0 || y > size.h) continue;
      ctx.strokeRect(x - 1, y - 1, w + 2, RH * c.s + 2);
    }
  };
  /** Show the cells a..b of a table (in time order: they wrap from one weekday to the next) by dimming its other cells in view. */
  const dimOutside = (ctx: CanvasRenderingContext2D, t: T, a: number, b: number, c: Camera) => {
    if (!loom) return;
    ctx.fillStyle = "rgba(15,17,20,0.68)";
    const w = Math.max(1, c.s);
    for (let k = loom.lo; k <= loom.hi; k++) {
      if (k >= a && k <= b) continue;
      const [x, y] = toS(xOfCell(k), yOfRow(t, Math.floor(k / SL) % 7), c);
      if (x + w < LABEL_W || x > size.w - RIGHT_W || y + RH * c.s < 0 || y > size.h) continue;
      ctx.fillRect(x, y, w, RH * c.s);
    }
  };

  // ---------------------------------------------------------------- interaction
  const hit = (px: number, py: number): { t: T; k: number } | null => {
    if (!cam || !loom || px < LABEL_W || px > size.w - RIGHT_W || py > size.h - 20) return null;
    const [x, y] = toW(px, py, cam);
    const t = tables.find((q) => y >= q.y && y < q.y + TB);
    if (!t) return null;
    const ry = (y - t.y - TH) / RH;
    const wd = WEEKDAYS.findIndex((_, i) => ry >= rowTop(i) && ry <= rowTop(i) + 1);
    if (wd < 0) return null;
    const w = Math.floor(x / CW);
    const h = Math.floor(x - w * CW);
    if (w < 0 || w >= NW || h >= SL) return null;
    const k = (w * 7 + wd) * SL + h;
    return inData(k) ? { t, k } : null;
  };
  const hotAt = (px: number, py: number) => (py > size.h - 20 ? undefined : hots.current.find((q) => px >= q.x && px <= q.x + q.w && py >= q.y && py <= q.y + q.h));
  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!cam) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    stopFlight();
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+drag: a span of one table's cells, not a pan
      const r = (e.currentTarget as Element).getBoundingClientRect();
      const h = hit(e.clientX - r.left, e.clientY - r.top);
      drag.current = null;
      setHover(null);
      return setSweep(h ? { t: h.t.name, a: h.k, b: h.k } : null);
    }
    drag.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  /** the clock change at a point: a little more than its notch, which is small, and its text */
  const notchAt = (px: number, py: number) =>
    cam ? notches(cam).find((m) => (Math.abs(px - m.x) <= m.r + 4 && py >= m.y - 4 && py <= m.y + m.r * 1.3 + 2) || (m.text && px >= m.tx && px <= m.tx + CLOCK_TEXT && py >= m.y && py <= m.y + 14)) : undefined;
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    if (sweep) {
      const h = hit(e.clientX - r.left, e.clientY - r.top);
      if (h && h.t.name === sweep.t && h.k !== sweep.b) setSweep({ ...sweep, b: h.k });
      return;
    }
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        setCam(bound({ ...g.cam, cx: g.cam.cx - dx / g.cam.s, cy: g.cam.cy - dy / g.cam.s }));
        setHover(null);
        setOverClock(null);
        return;
      }
    }
    const [px, py] = [e.clientX - r.left, e.clientY - r.top];
    const c = notchAt(px, py);
    setOverClock(c ? { g: c.g, x: px, y: py } : null);
    if (c) {
      setOverHot(clockFits(cam!));
      return setHover(null);
    }
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    setOverHot(!!hotAt(e.clientX - r.left, e.clientY - r.top));
    setHover(h ? { ...h, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    if (sweep) {
      setSweep(null);
      let [a, b] = [Math.min(sweep.a, sweep.b), Math.max(sweep.a, sweep.b)];
      // Ctrl+click on one cell extends the selection of the same table to it
      if (a === b && sel && selWin && sel.t.name === sweep.t) {
        a = Math.min(a, slotOfMs(selWin[0]));
        b = Math.max(b, slotOfMs(selWin[1] - 1));
      }
      const g0 = Math.floor(a / SL);
      // one cell is a click; more is a window, read from the day it starts on
      const st = tables.find((x) => x.name === sweep.t);
      if (!st) return;
      if (a === b) return navigate(loomHash({ table: st.table, seg: st.seg ?? undefined, day: dayKeyOf(g0), hour: SL === 24 ? a % SL : null }), true);
      return navigate(loomHash({ table: st.table, seg: st.seg ?? undefined, day: dayKeyOf(g0), win: [cellStart(a), cellStart(b + 1)] }), true);
    }
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const hot = hotAt(e.clientX - r.left, e.clientY - r.top);
    if (hot) return hot.act();
    if (cam && clockFits(cam) && notchAt(e.clientX - r.left, e.clientY - r.top)) return setClockLabels(!clockLabels);
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    if (!h) return navigate(loomHash({}), true);
    navigate(loomHash({ table: h.t.table, seg: h.t.seg ?? undefined, day: dayKeyOf(Math.floor(h.k / SL)), hour: SL === 24 ? h.k % SL : null }), true);
  };
  const onWheel = (to: (c: Camera) => Camera) => {
    stopFlight();
    setHover(null);
    setOverClock(null);
    setCam((c) => (c ? bound(to(c)) : c));
  };
  useWheel(
    cv,
    (f, px, py) => onWheel((c) => zoomAt(c, px, py, f, size.w, size.h, homeS, 200)),
    (dx, dy) => onWheel((c) => ({ ...c, cx: c.cx + dx / c.s, cy: c.cy + dy / c.s })),
  );

  // ---------------------------------------------------------------- panel
  const cellMarks = (t: string, a: number, b: number) => loomMarks.filter((m) => m.f.table === t && m.f.start < b && m.f.end > a);
  const propose = (whole: boolean) => {
    if (!sel || !loom) return;
    const t = catalog.tables.find((x) => x.name === sel.t.table)!;
    const g = sel.g;
    const k0 = g * SL + (whole || sel.h == null ? 0 : sel.h);
    const k1 = whole || sel.h == null ? g * SL + SL : k0 + 1;
    const start = cellStart(k0);
    const end = cellStart(k1);
    let rows = 0;
    let usual = 0;
    for (let k = k0; k < k1; k++) {
      rows += sel.t.n[k];
      usual += sel.t.b[k] ?? 0;
    }
    const when = `${fmtDay(dayKeyOf(g))}${!whole && sel.h != null ? ` ${pad2(sel.h)}:00` : ""}`;
    if (seg || (win && !whole)) {
      // the selection's segment, and the window a link carried
      const w: Win = !whole && win ? win : [start, end];
      setProposal({
        table: t.name,
        predicate: selPredicate(t, w, seg),
        title: `${t.name}${seg ? ` (${segText(seg)})` : ""} on ${fmtWin(w, tz)}`,
        columns: [],
        snapshot: { source: "week-loom", day: dayKeyOf(g), hour: !whole && sel.h != null ? sel.h : null, tz, window: w, segment: seg },
        findings: cellMarks(t.name, w[0], w[1]).map((m) => m.f),
      });
      return;
    }
    setProposal({
      table: t.name,
      predicate: { table: t.name, time: { column: t.x, start: isoNoZ(start), end: isoNoZ(end) } },
      title: `${t.name}: ${fmtNum(rows)} rows where ~${fmtNum(usual)} are usual on ${when}`,
      columns: [],
      snapshot: { source: "week-loom", day: dayKeyOf(g), hour: !whole && sel.h != null ? sel.h : null, tz, rows, usual, multiple: rows / Math.max(usual, 1) },
      findings: cellMarks(t.name, start, end).map((m) => m.f),
    });
  };

  if (err) return <div className="empty">Couldn't load the weekday patterns: {err}</div>;

  const selK = sel ? sel.g * SL + (sel.h ?? 0) : -1;
  /** each table's rows in it against the same slots in earlier weeks, farthest from usual first */
  const spanRows = allSpan && loom
    ? base // the folded tables too
        .map((t) => {
          const a = Math.max(loom.lo, slotOfMs(win![0]));
          const b = Math.min(loom.hi, slotOfMs(win![1] - 1));
          const sumAt = (lo: number) => {
            let x = 0;
            for (let k = lo; k <= lo + b - a; k++) x += t.n[k] ?? 0;
            return x;
          };
          if (against.kind === "prev") {
            // as many whole days before as the span covers
            const shift = Math.max(1, Math.ceil((b - a + 1) / SL)) * SL;
            return { t: t.name, n: sumAt(a), med: a - shift >= loom.lo ? sumAt(a - shift) : 0 };
          }
          if (against.kind === "win") {
            // the picked window's rows per cell, over as many cells as the span has
            const [w0, w1] = [Math.max(loom.lo, winK[0]), Math.min(loom.hi, winK[1])];
            let x = 0;
            for (let k = w0; k <= w1; k++) x += t.n[k] ?? 0;
            return { t: t.name, n: sumAt(a), med: w1 >= w0 ? (x / (w1 - w0 + 1)) * (b - a + 1) : 0 };
          }
          // the same slots in the weeks before (after, while there are too few), as the panel's reference
          const wk = 7 * SL;
          const before = Array.from({ length: EARLIER_WEEKS }, (_, i) => a - (i + 1) * wk).filter((k) => k >= loom.lo!);
          const after = Array.from({ length: EARLIER_WEEKS }, (_, i) => a + (i + 1) * wk).filter((k) => k + b - a <= loom.hi!);
          const ref = (before.length >= 3 ? before : [...before, ...after].slice(0, EARLIER_WEEKS)).map(sumAt).sort((x, y) => x - y);
          const med = ref.length ? (ref.length % 2 ? ref[(ref.length - 1) / 2] : (ref[ref.length / 2 - 1] + ref[ref.length / 2]) / 2) : 0;
          return { t: t.name, n: sumAt(a), med };
        })
        .filter((r) => r.n > 0 || r.med > 0)
        .sort(bySpanNoise)
    : [];
  /** the selection's window: one a link carried, else the hour, else the day */
  const selWin: Win | null = sel ? (win ?? (sel.h != null ? hourWin(dayKeyOf(sel.g), sel.h, tz) : dayWin(dayKeyOf(sel.g), tz))) : null;
  const selDayRows = sel ? sel.t.n.slice(sel.g * SL, sel.g * SL + SL) : [];
  const selDayBase = sel ? sel.t.b.slice(sel.g * SL, sel.g * SL + SL) : [];
  const slotEveryWeek = sel ? Array.from({ length: NW }, (_, w) => (inData((w * 7 + (sel.g % 7)) * SL + (sel.h ?? 0)) ? (w * 7 + (sel.g % 7)) * SL + (sel.h ?? 0) : -1)) : [];
  const sum = (a: (number | null)[]) => a.reduce<number>((x, y) => x + (y ?? 0), 0);
  const selStart = sel ? cellStart(sel.g * SL) : 0;
  const selEnd = sel ? cellStart(sel.g * SL + SL) : 0;

  return (
    <>
      <div className="view-bar">
        <div className="view-ctl">
          <span className="seg">
            <button className={mode === "ratio" ? "active" : ""} onClick={() => setMode("ratio")} title={`Each slot against usual: ${refText(against, tz)}`}>
              vs {refShort(against)}
            </button>
            <button className={mode === "rows" ? "active" : ""} onClick={() => setMode("rows")} title="Rows per slot: each table's rhythm">
              rows per {loom?.grain ?? "hour"}
            </button>
          </span>
          <label className="check" title="Also outline value findings (levels, mixes, nulls, shapes …): only their time, not their colour, shows here">
            <input type="checkbox" checked={allFindings} onChange={(e) => setAllFindings(e.target.checked)} /> all findings
          </label>
        </div>
        {table && loom ? (
          <SegmentControl table={table} splits={splits} split={split} seg={seg} canSplit onChange={(sp, sg) => navigate(loomHash({ table, day, hour, win, seg: sg, split: sp }), true)} />
        ) : null}
        {!table ? <span className="muted small">Select a table to split it or keep to a segment.</span> : null}
        {loom ? <RefPicker against={against} tz={tz} selWin={sel ? selWin : allSpan ? win : null} onChange={(r) => navigate(loomHash({ table, day, hour, win, against: r }), true)} /> : null}
      </div>
      <div className="page-canvas">
        <div className="canvas-wrap" ref={setWrap}>
          <canvas ref={cv} style={overHot ? { cursor: "pointer" } : undefined} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => (setHover(null), setOverClock(null))} />
          <canvas ref={over} className="over" />
          {loom && cam ? (
            <Scrollbar
              total={content(cam.s).h}
              shown={viewH / cam.s}
              pos={toW(0, TOP, cam)[1] - content(cam.s).y}
              top={TOP}
              height={viewH}
              onScroll={(pos) => {
                stopFlight();
                setHover(null);
                setOverClock(null);
                setCam((c) => c && bound({ ...c, cy: pos + content(c.s).y + (size.h / 2 - TOP) / c.s }));
              }}
            />
          ) : null}
          {!loom ? <div className="canvas-note">Lining up the weeks…</div> : null}
          {overClock && clock.has(overClock.g) ? (
            <div className="tip" style={{ left: Math.min(overClock.x + 14, size.w - 300), top: overClock.y + 14, maxWidth: 280 }}>
              <b>Clock change · {fmtDay(dayKeyOf(overClock.g))}</b>
              <div>{clockText(clock.get(overClock.g)!)}</div>
              <div className="muted small">On its own, this is not a fault in the data.{cam && clockFits(cam) ? ` Click to ${clockLabels ? "hide" : "show"} the labels.` : ""}</div>
            </div>
          ) : null}
          {hover && loom ? <LoomTip t={hover.t} k={hover.k} x={hover.x} y={hover.y} w={size.w} SL={SL} day={dayKeyOf(Math.floor(hover.k / SL))} clock={clockAt(hover.k)} refName={against.kind === "earlier" ? "earlier weeks (median)" : refShort(against)} marks={cellMarks(hover.t.table, cellStart(hover.k), cellStart(hover.k + 1))} /> : null}
        </div>
        <aside className="side">
          <p className="muted small">
            <span className="dot" style={{ background: countCss(-1.3) }} /> empty, <span className="dot" style={{ background: countCss(-0.6) }} /> fewer, <span className="dot" style={{ background: countCss(0.6) }} /> more,{" "}
            <span className="dot" style={{ background: countCss(1.5) }} /> far more than usual
          </p>
          <details className="side-more muted small">
            <summary>How to read this</summary>
            <p>
              Weeks across, weekdays down, {SL === 24 ? "each day split into its 24 hours" : "one cell per day (the data spans years)"}, in {tz}. The same {SL === 24 ? "hour of the same weekday" : "weekday"} lines up in a row: the scan
              judges a slot against the median of that slot in the previous {loom?.baseline_weeks ?? 6} weeks (the next ones while history is short). A slot within a quarter of usual, or within counting noise, stays calm, and the colour grows with how sure the difference is: a few stray rows in a small table stay faint, and so does a slot whose own earlier weeks differ as much, as while a table starts up.
            </p>
            <p>
              Row-count and duplicate-row findings are outlined in their status colour. A white notch with +1 h or −1 h (click it to hide or show the text) marks a clock change: that {SL === 24 ? "hour is skipped or counted twice" : "day is an hour shorter or longer"}. Tables with findings come first, the worst at the top, then tables with a day, or hours, at least {FAR}× off that the scan did not flag. Once the tests have
              run, the other tables are folded into one line; click it to show them.
            </p>
            <p>Click what a header says to go there. Point at a row to light up its weekday. Scroll for more tables, Ctrl+scroll or pinch to zoom, drag to pan; zoomed in, hours turn into bars with the baseline as a yellow tick.</p>
          </details>
          {table && lanes.length > 1 && !sel && day ? <p className="muted small">Click a cell of one part to read it.</p> : null}
          {sel && loom ? (
            <section className="side-sel">
              <h3>{sel.t.label}</h3>
              <p>
                <b>
                  {fmtDay(dayKeyOf(sel.g))}
                  {sel.h != null ? ` ${pad2(sel.h)}:00` : ""}
                </b>
              </p>
              {clock.has(sel.g) ? <p className="small">{clockText(clock.get(sel.g)!)}</p> : null}
              <table className="grid small">
                <thead>
                  <tr>
                    <th />
                    <th className="num">rows</th>
                    <th className="num">{refShort(against)}</th>
                    <th className="num">×</th>
                  </tr>
                </thead>
                <tbody>
                  {sel.h != null ? <CellRow label={`${pad2(sel.h)}:00`} n={sel.t.n[selK]} b={sel.t.b[selK]} /> : null}
                  <CellRow label="whole day" n={sum(selDayRows)} b={selDayBase.every((x) => x == null) ? null : sum(selDayBase)} />
                </tbody>
              </table>
              <h4>
                {sel.h != null ? `${WEEKDAYS[sel.g % 7]} ${pad2(sel.h)}:00` : WEEKDAYS[sel.g % 7]}, every week
              </h4>
              <Bars vals={slotEveryWeek.map((k) => (k < 0 ? null : sel.h != null || SL === 1 ? sel.t.n[k] : sum(sel.t.n.slice(k, k + SL))))} line={slotEveryWeek.map((k) => (k < 0 ? null : sel.h != null || SL === 1 ? sel.t.b[k] : sum(sel.t.b.slice(k, k + SL))))} hi={Math.floor(sel.g / 7)} />
              {SL === 24 ? (
                <>
                  <h4>The day, hour by hour</h4>
                  <Bars vals={selDayRows} line={selDayBase} hi={sel.h ?? -1} onPick={(h) => navigate(loomHash({ table: sel.t.table, day: dayKeyOf(sel.g), hour: h }), true)} />
                </>
              ) : null}
              <p className="muted small">Bars: rows; yellow: usual, {refText(against, tz)}.</p>
              <div className="side-row">
                {sel.h != null ? (
                  <button className="primary" onClick={() => propose(false)}>
                    Propose this hour…
                  </button>
                ) : null}
                <button className={sel.h == null ? "primary" : ""} onClick={() => propose(true)}>
                  Propose the day…
                </button>
                <a className="small" href={countsHash({ day: dayKeyOf(sel.g), pick: sel.t.table })}>
                  Daily Counts ↗
                </a>
              </div>
              <SelectionPanel
                table={catalog.tables.find((x) => x.name === sel.t.table)!}
                win={selWin!}
                tz={tz}
                seg={seg}
                against={against}
                onSeg={(sg) => navigate(loomHash({ table, day, hour, win, seg: sg, split: split && sg && sg.column !== split ? null : split }), true)}
              />
              <FindingList title="Findings on this table that day" marks={cellMarks(sel.t.table, selStart, selEnd)} hl={findingId} tz={tz} onPick={openFinding} empty="None on this day." />
            </section>
          ) : null}
          {allSpan && loom ? (
            <section className="side-sel">
              <h3>{fmtWin(win!, tz)}</h3>
              <p className="muted small">Every table in this span, farthest from usual first; usual is {against.kind === "earlier" ? "the median of the same span in the 6 weeks before" : refText(against, tz)}. Pick a table to read it.</p>
              <SpanTables rows={spanRows} href={(t) => loomHash({ table: t, day, win })} />
              <a className="small" href={countsHash({ day, win })}>
                Daily Counts ↗
              </a>
            </section>
          ) : null}
          {!sel ? (
            <GroupedFindings marks={loomMarks} tz={tz} onPick={openFinding} empty={scan?.findings.length ? "None: the scan flagged no row counts or duplicates." : "Run the tests on the Anomalies page to see findings here."} />
          ) : null}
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
    </>
  );
}

function CellRow({ label, n, b }: { label: string; n: number; b: number | null }) {
  const v = ratioValue(n, b);
  return (
    <tr>
      <td>{label}</td>
      <td className="num">{fmtNum(n)}</td>
      <td className="num">{b == null ? "–" : fmtNum(b)}</td>
      <td className="num">{b == null ? "–" : <span className="mult" style={{ background: countCss(v ?? 0) }}>{fmtMult(n / Math.max(b, 1))}</span>}</td>
    </tr>
  );
}

/** Small bar chart: rows as bars, the baseline as a yellow line, one bar highlighted; clickable bars when onPick. */
function Bars({ vals, line, hi, onPick }: { vals: (number | null)[]; line: (number | null)[]; hi: number; onPick?: (i: number) => void }) {
  const W = 300;
  const Hh = 56;
  const n = vals.length;
  const mx = Math.max(1e-9, ...vals.map((v) => v ?? 0), ...line.map((v) => v ?? 0));
  const bw = W / Math.max(1, n);
  let d = "";
  line.forEach((v, i) => {
    if (v == null) return;
    d += `${d && line[i - 1] != null ? "L" : "M"}${((i + 0.5) * bw).toFixed(1)},${(Hh - (v / mx) * (Hh - 2)).toFixed(1)}`;
  });
  return (
    <svg className="loom-bars" viewBox={`0 0 ${W} ${Hh}`} preserveAspectRatio="none">
      {vals.map((v, i) =>
        v == null ? null : (
          <rect key={i} x={i * bw + 0.5} y={Hh - Math.max(v > 0 ? 1 : 0, (v / mx) * (Hh - 2))} width={Math.max(0.6, bw - 1)} height={Math.max(v > 0 ? 1 : 0, (v / mx) * (Hh - 2))} fill={i === hi ? "#ffffff" : "#3fa79c"} onClick={onPick ? () => onPick(i) : undefined} style={onPick ? { cursor: "pointer" } : undefined}>
            <title>{fmtNum(v)}</title>
          </rect>
        ),
      )}
      <path d={d} fill="none" stroke="#ffd166" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function LoomTip({ t, k, x, y, w, SL, day, clock, marks, refName }: { t: T; k: number; x: number; y: number; w: number; SL: number; day: string; clock: ClockChange | null; marks: Mark[]; refName: string }) {
  const n = t.n[k];
  const b = t.b[k];
  const v = ratioValue(n, b);
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 300), top: y + 14 }}>
      <b>
        {t.label} · {fmtDay(day)}
        {SL === 24 ? ` ${pad2(k % SL)}:00` : ""}
      </b>
      <div className="tip-row">
        <span>rows</span>
        <span>{fmtNum(n)}</span>
      </div>
      <div className="tip-row">
        <span>{refName}</span>
        <span>{b == null ? "nothing to compare with" : fmtNum(b)}</span>
      </div>
      {b != null && (b > 0 || n > 0) ? (
        <div className="tip-row">
          <span>
            <span className="dot" style={{ background: countCss(v ?? 0) }} /> ratio
          </span>
          <span>{fmtMult(n / Math.max(b, 1))}</span>
        </div>
      ) : null}
      {clock ? <div className="muted small">{clockText(clock)}</div> : null}
      {marks.map((m) => (
        <div key={m.f.id} className="tip-row">
          <span>
            <span className="dot" style={{ background: m.color }} /> {m.f.test_label}
          </span>
          <span>{fmtSeverity(m.f.severity)}</span>
        </div>
      ))}
    </div>
  );
}

const GROUP_TOP = 3; // findings listed per table before "more"

/** Findings by table, in the order of the tables on the canvas; dismissed ones folded at the end. */
function GroupedFindings({ marks, onPick, tz, empty }: { marks: Mark[]; onPick: (m: Mark) => void; tz: string; empty: string }) {
  const [all, setAll] = useState<ReadonlySet<string>>(new Set());
  const groups = new Map<string, Mark[]>();
  for (const m of marks.filter(isActive).sort(byUrgency)) groups.set(m.f.table, [...(groups.get(m.f.table) ?? []), m]);
  const dismissed = marks.filter((m) => !isActive(m)).sort(byUrgency);
  return (
    <section className="side-findings">
      <h4>Row-count and duplicate-row findings</h4>
      {!marks.length ? <p className="muted small">{empty}</p> : null}
      {marks.length && !groups.size ? <p className="muted small">None left to look at.</p> : null}
      {[...groups].map(([name, ms]) => (
        <div key={name} className="side-group">
          <b className="small">
            {name} <span className="muted">{ms.length}</span>
          </b>
          <ul className="flist">
            {(all.has(name) ? ms : ms.slice(0, GROUP_TOP)).map((m) => (
              <FindingItem key={m.f.id} m={m} tz={tz} onPick={onPick} />
            ))}
          </ul>
          {ms.length > GROUP_TOP ? (
            <button className="link small" onClick={() => setAll((s) => new Set(s.has(name) ? [...s].filter((x) => x !== name) : [...s, name]))}>
              {all.has(name) ? "Show fewer" : `${ms.length - GROUP_TOP} more`}
            </button>
          ) : null}
        </div>
      ))}
      {dismissed.length ? (
        <details className="side-more">
          <summary className="muted small">{dismissed.length} dismissed</summary>
          <ul className="flist">
            {dismissed.map((m) => (
              <FindingItem key={m.f.id} m={m} tz={tz} onPick={onPick} named />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function FindingItem({ m, tz, onPick, named, hl }: { m: Mark; tz: string; onPick: (m: Mark) => void; named?: boolean; hl?: boolean }) {
  return (
    <li className={hl ? "hl" : ""}>
      <span className="dot" style={{ background: m.color }} title={STATUS_LABEL[m.status]} />
      <span className="flist-text" title={m.f.text} onClick={() => onPick(m)} style={{ cursor: "pointer" }}>
        <span className="muted">
          {named ? `${m.f.table} · ` : ""}
          {dayOf(m.f.start, tz)} {pad2(hourOf(m.f.start, tz))}:00
        </span>{" "}
        {m.f.test_label} {fmtSeverity(m.f.severity)} · {brief(m.f.text)}
      </span>
      <a href={findingHash(m.f)} title="Open the finding on the Anomalies page">
        ↗
      </a>
    </li>
  );
}

function FindingList({ title, marks, hl, onPick, tz, empty }: { title: string; marks: Mark[]; hl: string | null; onPick: (m: Mark) => void; tz: string; empty?: string }) {
  return (
    <section className="side-findings">
      <h4>{title}</h4>
      {marks.length ? (
        <ul className="flist">
          {marks.map((m) => (
            <FindingItem key={m.f.id} m={m} tz={tz} onPick={onPick} hl={hl === m.f.id} named />
          ))}
        </ul>
      ) : (
        <p className="muted small">{empty ?? "None."}</p>
      )}
    </section>
  );
}
