// EDA main view: every column of every table is a track on one shared time axis.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { declutter, describe, STATUS_COLORS, TICK_H, type Mark, type Tick } from "./findingTicks";
import { ROWS_TRACK, type Anomaly, type Catalog, type ColumnInfo, type CountEvent, type Counts, type Grain, type Predicate, type TableInfo, type Truth, type TruthItem } from "../api";
import { fmtDuration, fmtNum, fmtPct, fmtTime, isoNoZ, slog, timeStep, unslog } from "../format";
import { CAT_PALETTE, Gl, PALETTE, RectBuilder, type RectHandle } from "../gl/renderer";
import { countColor, GAP_COLOR, markerSize, countCss } from "./countScale";
import { TileManager, type QEntry, type REntry } from "./tiles";

export const HEADER_W = 214;
const GROUP_H = 26;
const ROWS_H = 30;
/** Catalog tree above the tables: database and schema header rows, indented per level. */
const DB_H = 24;
const SCHEMA_H = 22;
const INDENT = 9;
/** A folded (minimised) track: a thin strip that still draws its data, like a folded track in a DAW. */
const FOLD_H = 14;
const LAYOUT_KEY = "sh.tl.layout";
const SCROLLBAR_W = 12;
const DOTS_ROWS_PER_PX = 2.5;
/** Small tables stay as dots at any zoom while this few rows are visible: real points beat a summary of 30. */
const DOTS_MAX_ROWS = 40_000;
/** Quantiles of a handful of rows are noise: bins are at least wide enough to hold this many rows on average. */
const MIN_BIN_ROWS = 30;
const BG: [number, number, number, number] = [0.075, 0.08, 0.094, 1];

type RGB = [number, number, number];
const TABLE_COLORS: Record<string, RGB> = {
  orders: [0.96, 0.66, 0.26],
  sensor_readings: [0.26, 0.78, 0.74],
  customers: [0.66, 0.53, 0.97],
  returns: [0.92, 0.5, 0.42],
  products: [0.84, 0.74, 0.38],
  price_changes: [0.78, 0.6, 0.86],
  machine_events: [0.42, 0.66, 0.92],
  work_orders: [0.52, 0.8, 0.5],
  invoices: [0.9, 0.55, 0.7],
  payments: [0.64, 0.72, 0.42],
};
const ORDER = ["orders", "sensor_readings", "customers"];
/** A table's colour: fixed for known tables, otherwise picked by name so it is the same everywhere. */
export const tableColor = (name: string): RGB => {
  if (TABLE_COLORS[name]) return TABLE_COLORS[name];
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % 9];
};
export const rgbCss = (c: RGB, a = 1) => `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;

export { STATUS_COLORS };

/** Database / schema header rows of the catalog tree (table-bound rows are `Row`s). */
type Header = { kind: "db" | "schema"; key: string; label: string; tables: TableInfo[]; y: number; h: number; depth: number };

type Row =
  | { kind: "group"; table: TableInfo; y: number; h: number }
  | { kind: "rows"; table: TableInfo; y: number; h: number }
  | { kind: "col"; table: TableInfo; col: ColumnInfo; y: number; h: number };

export interface TimelineApi {
  setView: (start: number, end: number) => void;
  capture: (pred: Predicate) => string | null;
}

interface Props {
  catalog: Catalog;
  truth: Truth | null;
  anomalies: Anomaly[];
  showTruth: boolean;
  selection: Predicate | null;
  onSelect: (p: Predicate | null) => void;
  focus: { table: string; column: string } | null;
  trackH: number;
  apiRef: MutableRefObject<TimelineApi | null>;
  /** Row-count mode: every track becomes a strip of calendar cells coloured by n / weekday median. */
  heat: { on: boolean; grain: Grain };
  counts: Record<string, Counts>;
  /** Time windows the detail view compares the selection with, shaded on the selection's table. */
  refWindows: { table: string; windows: [number, number][] } | null;
  /** The scan's findings: ticks on the time axis coloured by status, and snap points for shift+drag. */
  marks: Mark[];
}

const parseMs = (s: string | null | undefined, fallback: number) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : fallback);

export type TableEvent = CountEvent & { table: string };

/** "Mon 09.11. 03:00" in the reporting time zone. */
export function fmtLocal(ms: number, tz: string, grain: Grain): string {
  const o: Intl.DateTimeFormatOptions = { timeZone: tz, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" };
  if (grain === "hour") Object.assign(o, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return new Intl.DateTimeFormat("en-GB", o).format(new Date(ms));
}

export const eventPredicate = (ev: TableEvent, t: TableInfo): Predicate => ({
  table: t.name,
  time: { column: t.x, start: isoNoZ(ev.start), end: isoNoZ(ev.end) },
});

interface Marker {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  kind: "truth" | "decoy" | "anomaly" | "event";
  item: TruthItem | Anomaly | TableEvent;
}

export function Timeline({ catalog, truth, anomalies, showTruth, selection, onSelect, focus, trackH, apiRef, heat, counts, refWindows, marks }: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const glCanvas = useRef<HTMLCanvasElement>(null);
  const ovCanvas = useRef<HTMLCanvasElement>(null);
  const axisCanvas = useRef<HTMLCanvasElement>(null);
  const findingTicks = useRef<Tick[]>([]);
  const miniCanvas = useRef<HTMLCanvasElement>(null);
  const spanLabel = useRef<HTMLDivElement>(null);
  const glRef = useRef<Gl | null>(null);
  const bgRef = useRef<RectHandle[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  // collapsed tree nodes ("db:shop", "schema:shop.sales", or a table name) and folded tracks
  // ("orders.amount", "orders:rows"); remembered across visits
  const saved = useMemo(() => {
    try {
      const j = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
      return j && Array.isArray(j.collapsed) && Array.isArray(j.folded) ? (j as { collapsed: string[]; folded: string[] }) : null;
    } catch {
      return null;
    }
  }, []);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(saved?.collapsed ?? catalog.tables.filter((t) => !ORDER.includes(t.name)).map((t) => t.name)),
  );
  const [folded, setFolded] = useState<Set<string>>(() => new Set(saved?.folded ?? []));
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ collapsed: [...collapsed], folded: [...folded] }));
  }, [collapsed, folded]);
  const [fit, setFit] = useState<Set<string>>(new Set());
  const [hover, setHover] = useState<{ x: number; y: number; html: string } | null>(null);
  const [glError, setGlError] = useState<string | null>(null);

  const span = useMemo(() => {
    const lo = Math.min(...catalog.tables.map((t) => t.x_min));
    const hi = Math.max(...catalog.tables.map((t) => t.x_max));
    return { lo, hi };
  }, [catalog]);

  const view = useRef({ start: span.lo, msPerPx: (span.hi - span.lo) / 1000 });
  const mix = useRef<Record<string, number>>({});
  const markers = useRef<Marker[]>([]);
  const drag = useRef<null | {
    mode: "pan" | "brush" | "box" | "mini";
    x0: number;
    y0: number;
    x: number;
    y: number;
    start: number;
    row?: Row;
    snap0?: boolean;
    snap1?: boolean;
    /** Brush edges snapped to a finding: where the drag started (pointer x at the tick) and where it is now. */
    ax?: number;
    o0?: Mark;
    o1?: Mark;
  }>(null);
  const raf = useRef<number | null>(null);
  const lastFrame = useRef(performance.now());

  const measured = size.w > 0;
  const dataW = Math.max(50, size.w - HEADER_W - SCROLLBAR_W);

  // ----------------------------------------------------------------- layout
  const tables = useMemo(
    () => {
      return [...catalog.tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
    },
    [catalog],
  );
  const { rows, headers } = useMemo(() => {
    const out: Row[] = [];
    const heads: Header[] = [];
    let y = 0;
    // database → schema → tables, in catalog order
    const groups = new Map<string, Map<string, TableInfo[]>>();
    for (const t of tables) {
      const db = t.database ?? "default";
      const sc = t.schema ?? "main";
      if (!groups.has(db)) groups.set(db, new Map());
      const g = groups.get(db)!;
      if (!g.has(sc)) g.set(sc, []);
      g.get(sc)!.push(t);
    }
    for (const [db, schemas] of groups) {
      const dk = `db:${db}`;
      heads.push({ kind: "db", key: dk, label: db, tables: [...schemas.values()].flat(), y, h: DB_H, depth: 0 });
      y += DB_H;
      if (collapsed.has(dk)) continue;
      for (const [sc, ts] of schemas) {
        const sk = `schema:${db}.${sc}`;
        heads.push({ kind: "schema", key: sk, label: sc, tables: ts, y, h: SCHEMA_H, depth: 1 });
        y += SCHEMA_H;
        if (collapsed.has(sk)) continue;
        for (const t of ts) {
          out.push({ kind: "group", table: t, y, h: GROUP_H });
          y += GROUP_H;
          const rh = folded.has(`${t.name}:rows`) ? FOLD_H : ROWS_H;
          out.push({ kind: "rows", table: t, y, h: rh });
          y += rh;
          if (collapsed.has(t.name)) continue;
          for (const c of t.columns) {
            if (c.role !== "value" || c.kind === "timestamp") continue;
            const h = folded.has(`${t.name}.${c.name}`) ? FOLD_H : trackH;
            out.push({ kind: "col", table: t, col: c, y, h });
            y += h;
          }
        }
      }
    }
    return { rows: out, headers: heads };
  }, [tables, collapsed, folded, trackH]);
  const lastY = Math.max(rows.length ? rows[rows.length - 1].y + rows[rows.length - 1].h : 0, headers.length ? headers[headers.length - 1].y + headers[headers.length - 1].h : 0);
  /** Tables with rows on screen (not inside a collapsed database or schema). */
  const shown = useMemo(() => tables.filter((t) => rows.some((r) => r.table.name === t.name)), [tables, rows]);
  const contentH = lastY + 40;

  // ------------------------------------------------------------------ tiles
  const tmRef = useRef<TileManager | null>(null);
  const requestDraw = useCallback(() => {
    if (raf.current === null) raf.current = requestAnimationFrame(() => frameRef.current());
  }, []);
  if (!tmRef.current) tmRef.current = new TileManager(() => glRef.current, requestDraw);
  const tm = tmRef.current;

  useEffect(() => {
    if (tm.generation !== catalog.generation) {
      tm.reset(catalog.generation);
      requestDraw();
    }
  }, [catalog.generation, tm, requestDraw]);

  // ---------------------------------------------------------- count cells
  const cellHandles = useRef(new Map<string, RectHandle>());
  useEffect(() => {
    const handles = cellHandles.current;
    return () => {
      handles.forEach((h) => glRef.current?.deleteRects(h));
      handles.clear();
    };
  }, [counts]);
  const cellHandle = (table: string, track: string): RectHandle | null => {
    const gl = glRef.current;
    const c = counts[table];
    if (!gl || !c?.tracks[track]) return null;
    const key = `${table}|${c.grain}|${track}`;
    let h = cellHandles.current.get(key);
    if (h) return h;
    const tr = c.tracks[track];
    const origin = c.starts[0];
    const b = new RectBuilder();
    for (let i = 0; i < c.starts.length; i++) {
      const val = tr.value[i];
      if (val === null) continue; // nothing expected, nothing there: blank
      const isGap = tr.n[i] === 0;
      b.push(c.starts[i] - origin, c.ends[i] - origin, 0, 1, isGap ? GAP_COLOR : countColor(val), 1, 1);
    }
    h = gl.rects(b.build());
    cellHandles.current.set(key, h);
    return h;
  };

  // --------------------------------------------------------------- helpers
  const levelFor = (msPerPx: number) => Math.max(0, Math.min(34, Math.ceil(Math.log2(Math.max(msPerPx, 1) / catalog.base_ms))));
  const tileSpan = (level: number) => catalog.base_ms * 2 ** level * catalog.tile_bins;
  /** Band level for a table: the view's level, but never so fine that a bin averages < MIN_BIN_ROWS rows. */
  const bandLevel = (t: TableInfo, msPerPx: number) => {
    const rate = t.rows / Math.max(t.x_max - t.x_min, 1); // rows per ms
    const minBin = MIN_BIN_ROWS / Math.max(rate, 1e-12);
    const minLevel = Math.max(0, Math.ceil(Math.log2(minBin / catalog.base_ms)));
    return Math.min(34, Math.max(levelFor(msPerPx), minLevel));
  };

  const yRange = (t: TableInfo, c: ColumnInfo, entries: QEntry[]): [number, number] => {
    const key = `${t.name}.${c.name}`;
    let lo = c.lo ?? 0;
    let hi = c.hi ?? 1;
    if (fit.has(key) && c.kind === "numeric") {
      let a = Infinity;
      let b = -Infinity;
      const v = view.current;
      const vEnd = v.start + v.msPerPx * dataW;
      for (const e of entries) {
        const tl = e.tile;
        const f = tl?.columns[c.name]?.fields;
        if (!tl || !f) continue;
        for (let i = 0; i < tl.bins; i++) {
          const x = tl.start_ms + i * tl.bin_ms;
          if (x + tl.bin_ms < v.start || x > vEnd || !(f.n[i] > 0)) continue;
          a = Math.min(a, f.q0[i]);
          b = Math.max(b, f.q4[i]);
        }
      }
      if (Number.isFinite(a) && Number.isFinite(b)) {
        lo = a;
        hi = b;
      }
    }
    if (c.log) {
      lo = slog(lo);
      hi = slog(hi);
    }
    const pad = (hi - lo || Math.abs(hi) || 1) * 0.08;
    return [lo - pad, hi + pad];
  };

  const visibleEntries = (t: TableInfo, level: number) => {
    const v = view.current;
    const ts = tileSpan(level);
    const i0 = Math.floor((v.start - catalog.origin_ms) / ts);
    const i1 = Math.floor((v.start + v.msPerPx * dataW - catalog.origin_ms) / ts);
    const exact: QEntry[] = [];
    const draw: QEntry[] = [];
    const seen = new Set<string>();
    let allOk = true;
    for (let i = i0; i <= i1; i++) {
      const e = tm.quant(t.name, level, i, 0)!;
      exact.push(e);
      if (e.status === "ok") {
        draw.push(e);
        continue;
      }
      allOk = false;
      for (let d = 1; d <= 6; d++) {
        const f = tm.quant(t.name, level + d, Math.floor(i / 2 ** d), 9, false);
        if (f?.status === "ok") {
          if (!seen.has(f.key)) {
            seen.add(f.key);
            draw.unshift(f);
          }
          break;
        }
      }
    }
    tm.quant(t.name, level, i0 - 1, 5);
    tm.quant(t.name, level, i1 + 1, 5);
    return { exact, draw, allOk, i0, i1 };
  };

  // --------------------------------------------------------------- drawing
  const frameRef = useRef<() => void>(() => {});
  frameRef.current = () => {
    raf.current = null;
    const gl = glRef.current;
    const scroll = scrollRef.current;
    if (!gl || !scroll || !measured) return;
    const now = performance.now();
    const dt = Math.min(100, now - lastFrame.current);
    lastFrame.current = now;
    const H = size.h;
    const W = dataW;
    gl.resize(W, H);
    gl.clear(BG);
    const v = view.current;
    const vEnd = v.start + v.msPerPx * W;
    const level = levelFor(v.msPerPx);
    const scrollTop = scroll.scrollTop;
    let animating = false;

    if (bgRef.current.length === 0) {
      const mk = (c: RGB) => {
        const b = new RectBuilder();
        b.push(-1e12, 1e12, 0, 1, c, 1, 1);
        return gl.rects(b.build());
      };
      bgRef.current = [mk([0.098, 0.105, 0.122]), mk([0.112, 0.12, 0.138]), mk([0.13, 0.137, 0.16])];
    }

    for (const t of shown) {
      const trows = rows.filter((r) => r.table.name === t.name);
      const top = trows[0].y - scrollTop;
      const last = trows[trows.length - 1];
      const bottom = last.y + last.h - scrollTop;
      if (bottom < 0 || top > H) continue;
      const color = tableColor(t.name);
      const { draw, allOk } = visibleEntries(t, bandLevel(t, v.msPerPx));

      // rows per pixel → dots?
      let visibleRows = 0;
      let maxRate = 0;
      for (const e of draw) {
        const tl = e.tile!;
        for (let i = 0; i < tl.bins; i++) {
          const x = tl.start_ms + i * tl.bin_ms;
          if (x + tl.bin_ms < v.start || x > vEnd) continue;
          if (allOk) visibleRows += tl.count[i];
          maxRate = Math.max(maxRate, tl.count[i] / tl.bin_ms);
        }
      }
      const rowsPerPx = visibleRows / W;
      const wantDots = !heat.on && allOk && (rowsPerPx <= DOTS_ROWS_PER_PX || visibleRows <= DOTS_MAX_ROWS);
      // crowded dots get smaller and fainter, so overlap builds up density instead of a solid blob
      const dotAlpha = rowsPerPx <= DOTS_ROWS_PER_PX ? 0.95 : Math.max(0.22, 0.95 * Math.sqrt(DOTS_ROWS_PER_PX / rowsPerPx));
      const raws: REntry[] = [];
      let rawOk = wantDots;
      if (wantDots) {
        const ts = tileSpan(level);
        const i0 = Math.floor((v.start - catalog.origin_ms) / ts);
        const i1 = Math.floor((vEnd - catalog.origin_ms) / ts);
        for (let i = i0; i <= i1; i++) {
          const s = catalog.origin_ms + i * ts;
          const r = tm.raw(t.name, level, i, s, s + ts, 1);
          raws.push(r);
          if (r.status !== "ok") rawOk = false;
        }
      }
      const target = wantDots && rawOk ? 1 : 0;
      const cur = mix.current[t.name] ?? 0;
      const next = cur + (target - cur) * Math.min(1, dt / 90);
      mix.current[t.name] = Math.abs(next - target) < 0.02 ? target : next;
      if (mix.current[t.name] !== target) animating = true;
      const m = mix.current[t.name];

      trows.forEach((r, idx) => {
        const y = r.y - scrollTop;
        if (y + r.h < 0 || y > H) return;
        const track: [number, number, number, number] = [0, y + 1, W, r.h - 2];
        gl.scissor(0, y, W, r.h);
        const bg = r.kind === "group" ? bgRef.current[2] : bgRef.current[idx % 2];
        gl.drawRects(bg, { xo: 0, msPerPx: 1, track: [0, y, W, r.h], yr: [0, 1] });
        if (r.kind === "group") return;
        if (heat.on) {
          const h = cellHandle(t.name, r.kind === "col" ? r.col.name : ROWS_TRACK);
          const c = counts[t.name];
          if (h && c) gl.drawRects(h, { xo: c.starts[0] - v.start, msPerPx: v.msPerPx, track: [0, y + 1, W, r.h - 2], yr: [0, 1] });
          return;
        }
        if (r.kind === "rows") {
          for (const e of draw) {
            const h = tm.rowsHandle(e, color);
            if (h) gl.drawRects(h, { xo: e.tile!.start_ms - v.start, msPerPx: v.msPerPx, track, yr: [0, maxRate * e.tile!.bin_ms * 1.05 || 1] });
          }
          return;
        }
        const c = r.col;
        const yr = yRange(t, c, draw);
        // crowded category / boolean dots collapse into lane lines: keep their share bands until truly zoomed in
        const cm = c.kind === "numeric" || rowsPerPx <= DOTS_ROWS_PER_PX ? m : 0;
        for (const e of draw) {
          const h = tm.columnHandle(e, c, color);
          // numeric bands stay faintly behind the dots for context; boolean / category shares would read as extra values
          const fade = c.kind === "numeric" ? 0.82 : 1;
          if (h) gl.drawRects(h, { xo: e.tile!.start_ms - v.start, msPerPx: v.msPerPx, track, yr, log: c.log, alpha: 1 - fade * cm });
        }
        if (cm > 0) {
          const mode = c.kind === "categorical" ? 1 : c.kind === "boolean" ? 2 : 0;
          const size = rowsPerPx < 0.5 ? 4 : rowsPerPx < 1.5 ? 3 : rowsPerPx <= DOTS_ROWS_PER_PX ? 2.2 : 2;
          for (const re of raws) {
            const h = tm.pointHandles(re, c);
            if (!h) continue;
            const base = { xo: re.origin - v.start, msPerPx: v.msPerPx, track, yr, log: c.log, alpha: cm };
            gl.drawPoints(h.pts, { ...base, mode, k: c.categories.length, color: [...color, dotAlpha], size });
            gl.drawPoints(h.nulls, { ...base, mode: 3, color: [0.93, 0.3, 0.32, 1], size: 3 });
          }
        }
      });
    }
    drawOverlay();
    drawAxis();
    drawMini();
    if (animating) requestDraw();
  };

  const xOf = (ms: number) => (ms - view.current.start) / view.current.msPerPx;
  const msOf = (x: number) => view.current.start + x * view.current.msPerPx;

  const tableRows = (name: string) => rows.filter((r) => r.table.name === name);

  const drawOverlay = () => {
    const c = ovCanvas.current;
    const scroll = scrollRef.current;
    if (!c || !scroll) return;
    const dpr = window.devicePixelRatio || 1;
    const W = dataW;
    const H = size.h;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
      c.style.width = `${W}px`;
      c.style.height = `${H}px`;
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const st = scroll.scrollTop;
    const v = view.current;

    // grid
    const step = timeStep(v.msPerPx);
    g.strokeStyle = "rgba(255,255,255,0.045)";
    g.lineWidth = 1;
    for (let tms = Math.ceil(v.start / step) * step; tms < msOf(W); tms += step) {
      const x = Math.round(xOf(tms)) + 0.5;
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, H);
      g.stroke();
    }

    // finding ticks again on the track each was found in: a tick at its top edge, a faint line through it,
    // and a thin bar along the track's top for the finding's extent
    for (const k of visibleTicks(W)) {
      const r = markRow(k);
      if (!r) continue;
      const y = r.y - st;
      if (y + r.h < 0 || y > H) continue;
      const x = Math.round(k.x) - 1;
      const x1 = Math.max(x + 2, Math.round(xOf(k.m.f.end)));
      g.globalAlpha = 0.22;
      g.fillStyle = k.m.color;
      g.fillRect(x + 0.5, y, 1, r.h);
      g.fillRect(x, y, x1 - x, 2);
      g.globalAlpha = 1;
      g.fillRect(x, y, 2, 7);
    }

    // catalog tree header rows: a band across the data area; folded groups still show their finding ticks
    const ticks = visibleTicks(W);
    for (const hd of headers) {
      const y = hd.y - st;
      if (y + hd.h < 0 || y > H) continue;
      g.fillStyle = hd.kind === "db" ? "rgba(255,255,255,0.035)" : "rgba(255,255,255,0.018)";
      g.fillRect(0, y, W, hd.h);
      g.fillStyle = "rgba(255,255,255,0.06)";
      g.fillRect(0, y + hd.h - 1, W, 1);
      if (!collapsed.has(hd.key)) continue;
      const names = new Set(hd.tables.map((t) => t.name));
      for (const k of ticks)
        if (names.has(k.m.f.table)) {
          g.fillStyle = k.m.color;
          g.fillRect(Math.round(k.x) - 1, y + hd.h - 8, 2, 6);
        }
    }

    // markers in group lanes
    const mk: Marker[] = [];
    for (const t of shown) {
      const tr = tableRows(t.name);
      const grp = tr[0];
      const gy = grp.y - st;
      const tableBottom = tr[tr.length - 1].y + tr[tr.length - 1].h - st;
      const items: { item: TruthItem | Anomaly; kind: Marker["kind"]; pred: Predicate }[] = [];
      if (showTruth && truth) {
        truth.anomalies.filter((a) => a.table === t.name).forEach((a) => items.push({ item: a, kind: "truth", pred: a.predicate }));
        truth.decoys.filter((a) => a.table === t.name).forEach((a) => items.push({ item: a, kind: "decoy", pred: a.predicate }));
      }
      anomalies.filter((a) => a.table_name === t.name).forEach((a) => items.push({ item: a, kind: "anomaly", pred: a.predicate }));
      const extent = (p: Predicate) => parseMs(p.time?.end, t.x_max) - parseMs(p.time?.start, t.x_min);
      items.sort((a, b) => extent(b.pred) - extent(a.pred)); // wide first, narrow on top
      for (const it of items) {
        const s = parseMs(it.pred.time?.start, t.x_min);
        const e = parseMs(it.pred.time?.end, t.x_max);
        let x0 = xOf(s);
        let x1 = Math.max(xOf(e), x0 + 3);
        if (x1 < 0 || x0 > W) continue;
        x0 = Math.max(-2, x0);
        x1 = Math.min(W + 2, x1);
        const lane = it.kind === "anomaly" ? 0 : 1;
        const y0 = gy + 3 + lane * 11;
        const color =
          it.kind === "anomaly" ? STATUS_COLORS[(it.item as Anomaly).status] : it.kind === "truth" ? "rgba(240,90,100,0.9)" : "rgba(120,200,140,0.9)";
        if (it.kind !== "anomaly" || showTruth) {
          g.fillStyle = it.kind === "decoy" ? "rgba(120,200,140,0.05)" : it.kind === "truth" ? "rgba(240,90,100,0.05)" : "rgba(255,255,255,0.03)";
          g.fillRect(x0, gy + GROUP_H, x1 - x0, tableBottom - gy - GROUP_H);
        }
        g.fillStyle = color;
        g.fillRect(x0, y0, x1 - x0, 9);
        const label = it.kind === "anomaly" ? (it.item as Anomaly).title : (it.item as TruthItem).id;
        if (x1 - x0 > 26) {
          g.fillStyle = "#101114";
          g.font = "600 9px ui-monospace, monospace";
          g.save();
          g.beginPath();
          g.rect(x0, y0, x1 - x0, 9);
          g.clip();
          g.fillText(label, Math.max(x0, 0) + 3, y0 + 7.5);
          g.restore();
        }
        mk.push({ x0, x1, y0, y1: y0 + 9, kind: it.kind, item: it.item });
      }
    }
    // row-count events: size-scaled circles (spikes) and cyan squares (gaps)
    if (heat.on) {
      for (const t of shown) {
        const c = counts[t.name];
        if (!c) continue;
        const tr = tableRows(t.name);
        for (const ev of c.events) {
          const row =
            tr.find((r) => (ev.track === ROWS_TRACK ? r.kind === "rows" : r.kind === "col" && r.col.name === ev.track)) ??
            tr.find((r) => r.kind === "rows")!;
          const cy = row.y - st + row.h / 2;
          if (cy < -20 || cy > H + 20) continue;
          const xa = xOf(ev.start);
          const xb = xOf(ev.end);
          if (xb < -20 || xa > W + 20) continue;
          const cx = (Math.max(xa, -10) + Math.min(xb, W + 10)) / 2;
          const annotated = anomalies.some((a) => {
            if (a.table_name !== t.name) return false;
            const s = parseMs(a.predicate.time?.start, -Infinity);
            const e = parseMs(a.predicate.time?.end, Infinity);
            return s < ev.end && e > ev.start;
          });
          g.lineWidth = annotated ? 2.5 : 0.6;
          g.strokeStyle = annotated ? "#7cfc9a" : "rgba(255,255,255,0.9)";
          let half: number;
          if (ev.kind === "gap") {
            half = 3.5;
            g.fillStyle = "#00e5ff";
            g.fillRect(cx - half, cy - half, 2 * half, 2 * half);
            g.strokeRect(cx - half, cy - half, 2 * half, 2 * half);
          } else {
            half = markerSize(ev.multiple) / 2;
            g.fillStyle = countCss(Math.min(2, Math.log10(ev.multiple)));
            g.beginPath();
            g.arc(cx, cy, half, 0, Math.PI * 2);
            g.fill();
            g.stroke();
          }
          mk.push({ x0: cx - half - 2, x1: cx + half + 2, y0: cy - half - 2, y1: cy + half + 2, kind: "event", item: { ...ev, table: t.name } });
        }
      }
    }
    markers.current = mk;

    // selection
    const drawSel = (p: Predicate, live: boolean) => {
      const t = tables.find((x) => x.name === p.table);
      if (!t) return;
      const tr = tableRows(t.name);
      if (!tr.length) return;
      const y0 = tr[0].y - st;
      const y1 = tr[tr.length - 1].y + tr[tr.length - 1].h - st;
      const s = parseMs(p.time?.start, t.x_min);
      const e = parseMs(p.time?.end, t.x_max + 1);
      const x0 = xOf(s);
      const x1 = Math.max(xOf(e), x0 + 1);
      g.fillStyle = live ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.08)";
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
      g.strokeStyle = "rgba(255,255,255,0.85)";
      g.setLineDash(live ? [4, 3] : []);
      g.lineWidth = 1;
      g.strokeRect(Math.round(x0) + 0.5, y0 + 0.5, Math.round(x1 - x0), y1 - y0 - 1);
      g.setLineDash([]);
      if (p.value) {
        const r = tr.find((x) => x.kind === "col" && x.col.name === p.value!.column) as Extract<Row, { kind: "col" }> | undefined;
        if (r) {
          const [lo, hi] = yRange(t, r.col, []);
          const ty = (val: number | null, d: number) => {
            if (val === null) return d;
            const vv = r.col.log ? slog(val) : val;
            return r.y - st + 1 + (r.h - 2) * (1 - Math.max(-0.05, Math.min(1.05, (vv - lo) / (hi - lo))));
          };
          const ya = ty(p.value.hi, r.y - st);
          const yb = ty(p.value.lo, r.y - st + r.h);
          g.fillStyle = "rgba(255,220,120,0.18)";
          g.fillRect(x0, ya, x1 - x0, yb - ya);
          g.strokeStyle = "rgba(255,220,120,0.95)";
          g.strokeRect(Math.round(x0) + 0.5, ya + 0.5, Math.round(x1 - x0), yb - ya);
        }
      }
    };
    if (selection && refWindows && refWindows.table === selection.table) {
      const t = tables.find((x) => x.name === refWindows.table);
      const tr = t ? tableRows(t.name) : [];
      if (t && tr.length) {
        const y0 = tr[0].y - st;
        const y1 = tr[tr.length - 1].y + tr[tr.length - 1].h - st;
        g.setLineDash([4, 3]);
        g.font = "10px system-ui, sans-serif";
        for (const [s, e] of refWindows.windows) {
          const x0 = xOf(s);
          const x1 = Math.max(xOf(e), x0 + 1);
          if (x1 < 0 || x0 > dataW) continue;
          g.fillStyle = "rgba(120,158,230,0.16)";
          g.fillRect(x0, y0, x1 - x0, y1 - y0);
          g.strokeStyle = "rgba(140,175,240,0.8)";
          g.strokeRect(Math.round(x0) + 0.5, y0 + 0.5, Math.round(x1 - x0), y1 - y0 - 1);
          if (x1 - x0 > 60) {
            g.fillStyle = "rgba(160,190,245,0.95)";
            g.fillText("reference", Math.max(x0, 0) + 4, y0 + 11);
          }
        }
        g.setLineDash([]);
      }
    }
    if (selection) drawSel(selection, false);
    const d = drag.current;
    if (d && (d.mode === "brush" || d.mode === "box") && d.row) {
      // snapped edges use the finding's exact time, not the pixel round trip
      const right1 = d.x >= d.x0;
      const t0 = d.o0 ? edgeMs(d.o0, !right1) : msOf(d.x0);
      const t1 = d.o1 ? edgeMs(d.o1, right1) : msOf(d.x);
      const s = Math.min(t0, t1);
      const e = Math.max(t0, t1);
      drawSel(buildPredicate(d.row, s, e, dragYs(d)), true);
      // snapped edges: a small marker at the top of the table
      const tr = tableRows(d.row.table.name);
      const top = tr[0].y - st;
      g.fillStyle = "rgba(255,255,255,0.95)";
      for (const [x, on] of [[d.x0, d.snap0], [d.x, d.snap1]] as [number, boolean | undefined][]) {
        if (!on) continue;
        g.beginPath();
        g.moveTo(x - 5, top);
        g.lineTo(x + 5, top);
        g.lineTo(x, top + 6);
        g.fill();
      }
    }

    // focus outline
    if (focus) {
      const r = rows.find((x) => x.kind === "col" && x.table.name === focus.table && x.col.name === focus.column);
      if (r) {
        g.strokeStyle = "rgba(255,210,90,0.9)";
        g.lineWidth = 1.5;
        g.strokeRect(1, r.y - st + 1, W - 2, r.h - 2);
      }
    }
  };

  const drawAxis = () => {
    const c = axisCanvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = dataW;
    const H = 24;
    c.width = Math.round(W * dpr);
    c.height = Math.round(H * dpr);
    c.style.width = `${W}px`;
    c.style.height = `${H}px`;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const v = view.current;
    if (spanLabel.current) spanLabel.current.textContent = `${fmtDuration(v.msPerPx * W)} visible`;
    const step = timeStep(v.msPerPx);
    g.fillStyle = "#8b909c";
    g.strokeStyle = "#3a3e48";
    g.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let tms = Math.ceil(v.start / step) * step; tms < msOf(W); tms += step) {
      const x = Math.round(xOf(tms)) + 0.5;
      g.beginPath();
      g.moveTo(x, H - 7);
      g.lineTo(x, H);
      g.stroke();
      g.fillText(fmtTime(tms, step), x + 4, H - 4);
    }
    findingTicks.current = visibleTicks(W);
    for (const k of findingTicks.current) {
      g.fillStyle = k.m.color;
      g.fillRect(Math.round(k.x) - 1, 0, 2, TICK_H);
    }
  };

  const shownNames = new Set(tables.map((t) => t.name));
  const visibleTicks = (W: number) => declutter(marks.filter((m) => shownNames.has(m.f.table)), xOf, W);

  /** The track a finding was found in: its column, or the row-count track. */
  const markRow = (k: Tick): Row | undefined => {
    const tr = tableRows(k.m.f.table);
    const c = k.m.f.column;
    return c ? tr.find((r) => r.kind === "col" && r.col.name === c) : tr.find((r) => r.kind === "rows");
  };

  const drawMini = () => {
    const c = miniCanvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = dataW;
    const H = 30;
    c.width = Math.round(W * dpr);
    c.height = Math.round(H * dpr);
    c.style.width = `${W}px`;
    c.style.height = `${H}px`;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#16181c";
    g.fillRect(0, 0, W, H);
    const total = span.hi - span.lo;
    const mx = (ms: number) => ((ms - span.lo) / total) * W;
    const level = Math.max(0, Math.ceil(Math.log2(total / catalog.tile_bins / catalog.base_ms)) - 1);
    const ts = tileSpan(level);
    tables.forEach((t, ti) => {
      const color = tableColor(t.name);
      const entries: QEntry[] = [];
      for (let i = Math.floor((span.lo - catalog.origin_ms) / ts); i <= Math.floor((span.hi - catalog.origin_ms) / ts); i++) {
        const e = tm.quant(t.name, level, i, 3);
        if (e?.status === "ok") entries.push(e);
      }
      let max = 0;
      entries.forEach((e) => e.tile!.count.forEach((n) => (max = Math.max(max, n))));
      g.strokeStyle = rgbCss(color, 0.85);
      g.lineWidth = 1;
      g.beginPath();
      const band = H / tables.length;
      for (const e of entries) {
        const tl = e.tile!;
        for (let i = 0; i < tl.bins; i++) {
          if (!(tl.count[i] > 0)) continue;
          const x = mx(tl.start_ms + i * tl.bin_ms);
          const y = band * (ti + 1) - 1 - (tl.count[i] / (max || 1)) * (band - 2);
          g.moveTo(x, band * (ti + 1) - 1);
          g.lineTo(x, y);
        }
      }
      g.stroke();
    });
    const v = view.current;
    const a = mx(v.start);
    const b = mx(v.start + v.msPerPx * W);
    g.fillStyle = "rgba(255,255,255,0.12)";
    g.fillRect(a, 0, Math.max(2, b - a), H);
    g.strokeStyle = "rgba(255,255,255,0.7)";
    g.strokeRect(a + 0.5, 0.5, Math.max(2, b - a), H - 1);
  };

  // ------------------------------------------------------------ selection
  const buildPredicate = (row: Row, s: number, e: number, ys: [number, number] | null): Predicate => {
    const t = row.table;
    const p: Predicate = { table: t.name, time: { column: t.x, start: isoNoZ(s), end: isoNoZ(e) } };
    if (selection && selection.table === t.name && selection.where?.length) p.where = selection.where;
    if (ys && row.kind === "col" && row.col.kind === "numeric") {
      const st = scrollRef.current?.scrollTop ?? 0;
      const [lo, hi] = yRange(t, row.col, []);
      const val = (py: number) => {
        const f = 1 - (py - (row.y - st) - 1) / (row.h - 2);
        const vv = lo + f * (hi - lo);
        return row.col.log ? unslog(vv) : vv;
      };
      const a = val(Math.max(ys[0], ys[1]));
      const b = val(Math.min(ys[0], ys[1]));
      const round = (x: number) => Number(x.toPrecision(5));
      p.value = { column: row.col.name, lo: round(a), hi: round(b) };
    }
    return p;
  };

  /** Value range of a shift+drag: only in numeric tracks, only once the drag moves vertically, clamped to the track. */
  const dragYs = (d: NonNullable<typeof drag.current>): [number, number] | null => {
    const r = d.row;
    if (!r || r.kind !== "col" || r.col.kind !== "numeric" || r.h <= FOLD_H || Math.abs(d.y - d.y0) <= 6) return null;
    const st = scrollRef.current?.scrollTop ?? 0;
    const top = r.y - st + 1;
    const bot = r.y - st + r.h - 1;
    const c = (y: number) => Math.max(top, Math.min(bot, y));
    return [c(d.y0), c(d.y)];
  };

  /** Nearest visible finding tick within SNAP_PX; null if none or alt is held. */
  const SNAP_PX = 10;
  const snapTick = (x: number, free: boolean): Tick | null => {
    if (free) return null;
    let best: Tick | null = null;
    for (const k of findingTicks.current) if (Math.abs(k.x - x) <= SNAP_PX && (!best || Math.abs(k.x - x) < Math.abs(best.x - x))) best = k;
    return best;
  };
  /** Selections are [start, end): a left edge snaps to where the finding begins, a right edge to where it
   * is over, so snapping both sides onto a tick always selects the whole finding. */
  const edgeMs = (m: Mark, right: boolean) => (right ? m.f.end : m.f.start);
  /** Updates the brush's drawn edges (x0, x) from the anchor, the pointer and any snapped findings. */
  const placeEdges = (d: NonNullable<typeof drag.current>, x: number, free: boolean) => {
    const k = snapTick(x, free);
    d.o1 = k?.m;
    const mx = k ? k.x : x;
    const moveIsRight = mx >= (d.ax ?? d.x0);
    d.x = d.o1 ? xOf(edgeMs(d.o1, moveIsRight)) : mx;
    if (d.o0) d.x0 = xOf(edgeMs(d.o0, !moveIsRight));
    d.snap1 = !!k;
  };

  const rowAt = (y: number): Row | undefined => {
    const st = scrollRef.current?.scrollTop ?? 0;
    return rows.find((r) => y + st >= r.y && y + st < r.y + r.h);
  };

  // ---------------------------------------------------------- interaction
  /** The data always fills the view: no zooming out past it, no panning into empty time beyond a small margin. */
  const EDGE_PX = 24;
  const clampView = () => {
    const v = view.current;
    const total = span.hi - span.lo;
    v.msPerPx = Math.max(0.5, Math.min(v.msPerPx, total / Math.max(dataW - 2 * EDGE_PX, 1)));
    const vis = v.msPerPx * dataW;
    const pad = EDGE_PX * v.msPerPx;
    const lo = span.lo - pad;
    const hi = span.hi + pad - vis;
    v.start = lo <= hi ? Math.max(lo, Math.min(v.start, hi)) : (span.lo + span.hi - vis) / 2;
  };

  const setView = useCallback(
    (start: number, end: number) => {
      view.current.start = start;
      view.current.msPerPx = Math.max(0.5, (end - start) / dataW);
      clampView();
      tm.clearQueue();
      requestDraw();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataW],
  );

  const capture = (pred: Predicate): string | null => {
    const glc = glCanvas.current;
    const ovc = ovCanvas.current;
    const scroll = scrollRef.current;
    if (!glc || !ovc || !scroll) return null;
    frameRef.current();
    const t = tables.find((x) => x.name === pred.table);
    if (!t) return null;
    const tr = tableRows(t.name);
    if (!tr.length) return null;
    const st = scroll.scrollTop;
    const y0 = Math.max(0, tr[0].y - st);
    const y1 = Math.min(size.h, tr[tr.length - 1].y + tr[tr.length - 1].h - st);
    if (y1 - y0 < 10) return null;
    const s = parseMs(pred.time?.start, t.x_min);
    const e = parseMs(pred.time?.end, t.x_max);
    const pad = Math.max((e - s) * 0.6, view.current.msPerPx * 40);
    const x0 = Math.max(0, xOf(s - pad));
    const x1 = Math.min(dataW, xOf(e + pad));
    const dpr = window.devicePixelRatio || 1;
    const outW = 520;
    const labelW = 90;
    const scale = (outW - labelW) / Math.max(1, x1 - x0);
    const outH = Math.min(340, Math.round((y1 - y0) * Math.min(1, scale * 1.5)));
    const sy = outH / (y1 - y0);
    const out = document.createElement("canvas");
    out.width = outW;
    out.height = outH;
    const g = out.getContext("2d")!;
    g.fillStyle = "#131418";
    g.fillRect(0, 0, outW, outH);
    g.drawImage(glc, x0 * dpr, y0 * dpr, (x1 - x0) * dpr, (y1 - y0) * dpr, labelW, 0, outW - labelW, outH);
    g.drawImage(ovc, x0 * dpr, y0 * dpr, (x1 - x0) * dpr, (y1 - y0) * dpr, labelW, 0, outW - labelW, outH);
    g.font = "10px ui-monospace, monospace";
    for (const r of tr) {
      const yy = (r.y - st - y0) * sy;
      if (yy < 0 || yy > outH) continue;
      g.fillStyle = r.kind === "group" ? rgbCss(tableColor(t.name)) : "#9aa0ab";
      const label = r.kind === "group" ? t.name : r.kind === "rows" ? "rows" : r.col.name;
      const hl = pred.value?.column === (r.kind === "col" ? r.col.name : "");
      if (hl) g.fillStyle = "#ffd36a";
      g.fillText(label.slice(0, 13), 6, yy + Math.min(r.h * sy, 14) - 3);
    }
    return out.toDataURL("image/png");
  };

  apiRef.current = { setView, capture };

  // wheel scrolls tracks · ctrl+wheel / trackpad pinch zooms time · shift+wheel / sideways swipe pans time
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const scroll = scrollRef.current!;
    const v = view.current;
    const px = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? scroll.clientHeight : 1; // lines / pages → px
    if (e.ctrlKey || e.metaKey) {
      const rect = (e.target as HTMLElement).getBoundingClientRect();
      const x = e.clientX - rect.left;
      const anchor = msOf(x);
      const d = Math.max(-50, Math.min(50, e.deltaY * px)); // pinch sends small steps, a ctrl+notch ~100
      v.msPerPx *= Math.exp(d * 0.01);
      clampView();
      v.start = anchor - x * v.msPerPx;
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * px;
      v.start += d * v.msPerPx;
    } else {
      scroll.scrollTop += e.deltaY * px;
      return;
    }
    clampView();
    requestDraw();
  };

  useEffect(() => {
    const c = ovCanvas.current;
    if (!c) return;
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  });

  const hoverInfo = (x: number, y: number): string | null => {
    const m = markers.current.find((mk) => x >= mk.x0 && x <= mk.x1 && y >= mk.y0 - 1 && y <= mk.y1 + 1);
    if (m) {
      if (m.kind === "event") {
        const ev = m.item as TableEvent;
        const c = counts[ev.table];
        const span = ev.cells > 1 ? ` → ${fmtLocal(ev.end, c.tz, c.grain)} (${ev.cells} ${c.grain}s)` : "";
        return `<b style="color:${ev.kind === "gap" ? "#00e5ff" : "#ff9800"}">${ev.kind}</b> · <b>${esc(ev.table)}</b> ${ev.track === ROWS_TRACK ? "rows" : esc(ev.track) + " (non-null)"}<br/>${fmtLocal(ev.start, c.tz, c.grain)}${span}<br/>${ev.n.toLocaleString()} vs weekday median ${fmtNum(ev.median)} · ${ev.kind === "gap" ? "nothing arrived" : `peak ×${fmtNum(ev.multiple, 3)}`}<br/><span class="muted">click to select</span>`;
      }
      if (m.kind === "anomaly") {
        const a = m.item as Anomaly;
        return `<b>${esc(a.title)}</b> <span class="badge s-${a.status}">${a.status}</span><br/>${esc(a.predicate_text)}`;
      }
      const t = m.item as TruthItem;
      return `<b>${t.id} · ${t.type}${m.kind === "decoy" ? " (decoy: legit)" : " (planted)"}</b><br/>${esc(t.description)}<br/><span class="muted">${t.columns.join(", ")}${t.rows_affected ? ` · ${t.rows_affected} rows` : ""} · click to select</span>`;
    }
    const r = rowAt(y);
    if (!r || r.kind === "group") return null;
    const ms = msOf(x);
    if (heat.on) {
      const c = counts[r.table.name];
      if (!c || !c.starts.length) return null;
      let lo = 0;
      let hi = c.starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (c.starts[mid] <= ms) lo = mid;
        else hi = mid - 1;
      }
      if (ms < c.starts[lo] || ms >= c.ends[lo]) return `<span class="muted">${fmtTime(ms)} · outside the complete ${c.grain}s</span>`;
      const tr = c.tracks[r.kind === "col" ? r.col.name : ROWS_TRACK];
      if (!tr) return null;
      const n = tr.n[lo];
      const med = tr.median[lo];
      const mult = n / Math.max(med, 1);
      const what = r.kind === "col" ? `non-null <b>${esc(r.col.name)}</b> values` : "rows";
      const rule = c.rule;
      const verdict =
        n === 0 && med >= rule.gap_baseline
          ? ' · <b style="color:#00e5ff">gap</b>'
          : n === 0
            ? ' · <span class="muted">nothing expected</span>'
            : mult > rule.multiple && n >= rule.min_rows
              ? ' · <b style="color:#ff9800">spike</b>'
              : "";
      return `<b>${fmtLocal(c.starts[lo], c.tz, c.grain)}</b> <span class="muted">${c.tz}</span><br/>${n.toLocaleString()} ${what} · weekday median ${fmtNum(med)} · <span style="color:${countCss(Math.max(-1.3, Math.min(2, Math.log10(Math.max(mult, 1e-9)))))}">×${fmtNum(mult, 3)}</span>${verdict}`;
    }
    const level = bandLevel(r.table, view.current.msPerPx);
    const ts = tileSpan(level);
    const i = Math.floor((ms - catalog.origin_ms) / ts);
    const e = tm.quant(r.table.name, level, i, 0, false);
    if (!e?.tile) return `<span class="muted">${fmtTime(ms)}</span>`;
    const tl = e.tile;
    const b = Math.floor((ms - tl.start_ms) / tl.bin_ms);
    const head = `<span class="muted">${fmtTime(tl.start_ms + b * tl.bin_ms)} · bin ${fmtDuration(tl.bin_ms)} · ${tl.count[b] ?? 0} rows</span>`;
    if (r.kind === "rows") return head;
    const f = tl.columns[r.col.name]?.fields;
    if (!f) return head;
    const n = f.n[b];
    const nulls = tl.count[b] ? (tl.count[b] - n) / tl.count[b] : 0;
    let body = "";
    if (r.col.kind === "numeric")
      body = n > 0 ? `p5 ${fmtNum(f.q0[b])} · p25 ${fmtNum(f.q1[b])} · <b>p50 ${fmtNum(f.q2[b])}</b> · p75 ${fmtNum(f.q3[b])} · p95 ${fmtNum(f.q4[b])}` : "no values";
    else if (r.col.kind === "boolean") body = `true rate ${fmtPct(f.rate[b], 1)}`;
    else {
      const parts = r.col.categories
        .map((c, j) => ({ c, s: f[`s${j}`][b] }))
        .concat([{ c: "other", s: f[`s${r.col.categories.length}`][b] }])
        .filter((p) => p.s > 0)
        .sort((a2, b2) => b2.s - a2.s)
        .slice(0, 4);
      body = parts.map((p) => `${esc(p.c)} ${fmtPct(p.s)}`).join(" · ");
    }
    return `<b>${esc(r.col.name)}</b> ${head}<br/>${body}${nulls > 0 ? ` · <span style="color:#f07178">nulls ${fmtPct(nulls, 1)}</span>` : ""}`;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const rect = (e.target as HTMLElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const m = markers.current.find((mk) => x >= mk.x0 && x <= mk.x1 && y >= mk.y0 - 1 && y <= mk.y1 + 1);
    if (m && !e.shiftKey) {
      const p =
        m.kind === "event"
          ? eventPredicate(m.item as TableEvent, tables.find((tt) => tt.name === (m.item as TableEvent).table)!)
          : m.kind === "anomaly"
            ? (m.item as Anomaly).predicate
            : (m.item as TruthItem).predicate;
      const t = tables.find((tt) => tt.name === p.table)!;
      const s = parseMs(p.time?.start, t.x_min);
      const en = parseMs(p.time?.end, t.x_max);
      const pad = Math.max((en - s) * 0.8, 60_000);
      setView(s - pad, en + pad);
      onSelect(p);
      return;
    }
    const row = rowAt(y);
    let mode: "pan" | "brush" | "box" = "pan";
    if (e.shiftKey && row) mode = "brush"; // becomes a time × value box once the drag moves vertically (numeric tracks)
    const k = mode === "brush" && row ? snapTick(x, e.altKey) : null;
    const ax = k ? k.x : x;
    drag.current = { mode, x0: ax, y0: y, x: ax, y, start: view.current.start, row, snap0: !!k, ax, o0: k?.m };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const rect = (e.target as HTMLElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const d = drag.current;
    if (d) {
      if ((d.mode === "brush" || d.mode === "box") && d.row) placeEdges(d, x, e.altKey);
      else d.x = x;
      d.y = y;
      if (d.mode === "pan") {
        view.current.start = d.start - (x - d.x0) * view.current.msPerPx;
        clampView();
      }
      requestDraw();
      setHover(null);
      return;
    }
    const html = hoverInfo(x, y);
    setHover(html ? { x: x + HEADER_W + 14, y: y + 12, html } : null);
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if ((d.mode === "brush" || d.mode === "box") && d.row && Math.abs(d.x - d.x0) > 3) {
      const s = msOf(Math.min(d.x0, d.x));
      const e = msOf(Math.max(d.x0, d.x));
      onSelect(buildPredicate(d.row, s, e, dragYs(d)));
    }
    requestDraw();
  };

  const onMini = (e: React.PointerEvent, down: boolean) => {
    if (!down && !(e.buttons & 1)) return;
    const rect = (e.target as HTMLElement).getBoundingClientRect();
    const f = (e.clientX - rect.left) / rect.width;
    const center = span.lo + f * (span.hi - span.lo);
    const vis = view.current.msPerPx * dataW;
    view.current.start = center - vis / 2;
    clampView();
    requestDraw();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      if (e.key === "Escape") onSelect(null);
      if (e.key === "f") setView(span.lo, span.hi);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onSelect, setView, span]);

  // ---------------------------------------------------------------- setup
  useLayoutEffect(() => {
    if (!glCanvas.current || glRef.current) return;
    try {
      glRef.current = new Gl(glCanvas.current);
    } catch (err) {
      setGlError(String(err));
    }
  }, []);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const initialised = useRef(false);
  useEffect(() => {
    if (!initialised.current && measured) {
      initialised.current = true;
      setView(span.lo - (span.hi - span.lo) * 0.01, span.hi + (span.hi - span.lo) * 0.01);
    }
  }, [measured, setView, span]);

  useEffect(() => {
    requestDraw();
  });

  // folding tracks: click the triangle; alt+click folds / unfolds every track of that table; alt+U all tracks
  const trackKey = (r: Row) => (r.kind === "col" ? `${r.table.name}.${r.col.name}` : `${r.table.name}:rows`);
  const foldTrack = (r: Row, wholeTable: boolean) => {
    const key = trackKey(r);
    const fold = !folded.has(key);
    const keys = wholeTable ? rows.filter((x) => x.table.name === r.table.name && x.kind !== "group").map(trackKey) : [key];
    const n = new Set(folded);
    for (const k of keys) {
      if (fold) n.add(k);
      else n.delete(k);
    }
    setFolded(n);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.altKey && e.code === "KeyU") || (e.target as HTMLElement).closest("input, textarea, select")) return;
      e.preventDefault();
      const keys = rows.filter((r) => r.kind !== "group").map(trackKey);
      const anyOpen = keys.some((k) => !folded.has(k));
      setFolded(anyOpen ? new Set([...folded, ...keys]) : new Set([...folded].filter((k) => !keys.includes(k))));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, folded]);

  // a selection in a table hidden inside a collapsed database / schema opens the way to it
  useEffect(() => {
    const t = selection && tables.find((x) => x.name === selection.table);
    if (!t || shown.includes(t)) return;
    const n = new Set(collapsed);
    n.delete(`db:${t.database ?? "default"}`);
    n.delete(`schema:${t.database ?? "default"}.${t.schema ?? "main"}`);
    setCollapsed(n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.table]);

  // ...and a selected table out of sight (opened from the findings list) scrolls into view
  useEffect(() => {
    const sc = scrollRef.current;
    const grp = selection && rows.find((r) => r.kind === "group" && r.table.name === selection.table);
    if (!sc || !grp) return;
    const last = rows.filter((r) => r.table.name === grp.table.name).pop()!;
    const top = grp.y;
    const bottom = last.y + last.h;
    if (top >= sc.scrollTop && bottom <= sc.scrollTop + sc.clientHeight) return;
    if (top < sc.scrollTop || top > sc.scrollTop + sc.clientHeight - 60) sc.scrollTop = Math.max(0, top - 8);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.table, rows]);

  const toggle = (set: Set<string>, key: string, setter: (s: Set<string>) => void) => {
    const n = new Set(set);
    if (n.has(key)) n.delete(key);
    else n.add(key);
    setter(n);
  };

  return (
    <div className="timeline">
      <div className="tl-strip">
        <div className="tl-strip-label" style={{ width: HEADER_W }}>
          overview
        </div>
        <canvas ref={miniCanvas} className="tl-mini" onPointerDown={(e) => onMini(e, true)} onPointerMove={(e) => onMini(e, false)} />
      </div>
      <div className="tl-strip">
        <div className="tl-strip-label" style={{ width: HEADER_W }} ref={spanLabel} />
        <canvas
          ref={axisCanvas}
          onMouseMove={(e) => {
            const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
            const hit = findingTicks.current.filter((k) => Math.abs(k.x - x) <= 4).sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x))[0];
            e.currentTarget.title = hit
              ? `${describe(hit)}\nshift+drag snaps to these; hold alt to place freely`
              : "";
          }}
        />
      </div>
      <div className="tl-body" ref={bodyRef}>
        <div className="tl-scroll" ref={scrollRef} onScroll={requestDraw}>
          <div style={{ height: contentH, position: "relative" }}>
            {headers.map((hd) => {
              const open = !collapsed.has(hd.key);
              const nSchemas = new Set(hd.tables.map((t) => t.schema)).size;
              const nRows = hd.tables.reduce((a, t) => a + t.rows, 0);
              return (
                <div
                  key={hd.key}
                  className={`tl-head tl-${hd.kind}`}
                  style={{ top: hd.y, height: hd.h, width: HEADER_W, paddingLeft: 6 + hd.depth * INDENT }}
                  onClick={() => toggle(collapsed, hd.key, setCollapsed)}
                  title={`${hd.kind === "db" ? "database" : "schema"} ${hd.label}: ${hd.tables.map((t) => t.name).join(", ")}\nclick to ${open ? "collapse" : "expand"}`}
                >
                  <span className="tl-collapse">{open ? "▾" : "▸"}</span>
                  <span className="tl-name">{hd.label}</span>
                  <span className="muted small">
                    {hd.kind === "db" ? `${nSchemas} schema${nSchemas > 1 ? "s" : ""} · ` : ""}
                    {hd.tables.length} table{hd.tables.length > 1 ? "s" : ""}
                    {hd.kind === "schema" ? ` · ${compact.format(nRows)}` : ""}
                  </span>
                </div>
              );
            })}
            {rows.map((r) => {
              const key = r.kind === "col" ? `${r.table.name}.${r.col.name}` : `${r.table.name}:${r.kind}`;
              const color = rgbCss(tableColor(r.table.name));
              const isFolded = r.kind !== "group" && folded.has(trackKey(r));
              const foldBtn =
                r.kind === "group" ? null : (
                  <button
                    className="tl-fold"
                    onClick={(e) => {
                      e.stopPropagation();
                      foldTrack(r, e.altKey);
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                    title={`${isFolded ? "unfold" : "fold"} this track · alt+click: every track of ${r.table.name} · alt+U: all tracks`}
                  >
                    {isFolded ? "▸" : "▾"}
                  </button>
                );
              const pad = 6 + 2 * INDENT;
              if (r.kind === "group")
                return (
                  <div key={key} className="tl-head tl-group" style={{ top: r.y, height: r.h, width: HEADER_W, borderLeftColor: color, paddingLeft: pad }}>
                    <button className="tl-collapse" onClick={() => toggle(collapsed, r.table.name, setCollapsed)}>
                      {collapsed.has(r.table.name) ? "▸" : "▾"}
                    </button>
                    <span style={{ color }}>{r.table.name}</span>
                    <span className="muted small nowrap" title={`${r.table.database ?? "default"}.${r.table.schema ?? "main"}.${r.table.name}: ${r.table.rows.toLocaleString()} rows`}>
                      {compact.format(r.table.rows)}
                    </span>
                  </div>
                );
              if (r.kind === "rows")
                return (
                  <div key={key} className={`tl-head${isFolded ? " folded" : ""}`} style={{ top: r.y, height: r.h, width: HEADER_W, borderLeftColor: color, paddingLeft: pad }}>
                    {foldBtn}
                    <span className="tl-name muted">row count</span>
                    <span className="tl-kind">#</span>
                  </div>
                );
              const c = r.col;
              const fitted = fit.has(key);
              const isFocus = focus?.table === r.table.name && focus.column === c.name;
              return (
                <div
                  key={key}
                  className={`tl-head${isFocus ? " focus" : ""}${isFolded ? " folded" : ""}`}
                  style={{ top: r.y, height: r.h, width: HEADER_W, borderLeftColor: color, paddingLeft: pad }}
                  onDoubleClick={() => toggle(fit, key, setFit)}
                  title={`${c.name} (${c.kind}${c.log ? ", log scale" : ""})\nnull rate ${fmtPct(c.null_rate, 2)}\n${c.kind === "categorical" ? "categories: " + c.categories.join(", ") + ", other" : `range p0.5–p99.5: ${fmtNum(c.lo)} … ${fmtNum(c.hi)}\nmin/max: ${fmtNum(c.min)} / ${fmtNum(c.max)}`}\ndouble-click: ${fitted ? "back to global range" : "fit y to visible data"}`}
                >
                  {foldBtn}
                  <span className="tl-name">{c.name}</span>
                  <span className="tl-kind">
                    {c.kind === "numeric" ? (c.log ? "log" : "num") : c.kind === "boolean" ? "bool" : "cat"}
                    {fitted ? " · fit" : ""}
                  </span>
                  {c.kind === "categorical" ? (
                    <span className="tl-legend">
                      {c.categories.slice(0, 5).map((cat, j) => (
                        <i key={cat} style={{ background: rgbCss(CAT_PALETTE[j]) }} title={cat} />
                      ))}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
        <canvas ref={glCanvas} className="tl-gl" style={{ left: HEADER_W }} />
        <canvas
          ref={ovCanvas}
          className="tl-ov"
          style={{ left: HEADER_W, cursor: drag.current?.mode === "pan" ? "grabbing" : "crosshair" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => setHover(null)}
        />
        {hover ? <div className="tl-tip" style={{ left: Math.min(hover.x, size.w - 380), top: hover.y }} dangerouslySetInnerHTML={{ __html: hover.html }} /> : null}
        {glError ? <div className="tl-error">WebGL2 unavailable: {glError}</div> : null}
      </div>
    </div>
  );
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
