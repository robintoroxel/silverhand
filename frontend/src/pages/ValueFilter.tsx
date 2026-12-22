// The value filter: a drawer under Value Shapes for one number column, to set wrong values to NULL. Like a band of an
// equalizer, each band is one condition on the values, dragged over their histogram: a notch on one exact value (a
// placeholder), a high or low cut at a threshold, or a band [lo, hi]; kept to a time window and a segment where
// wanted. What the bands match, the column's statistics before and after, and the rows right at each edge follow
// while dragging (POST /api/values/preview). Each band is proposed as one rule, with set_null.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type FilterBand, type Placeholder, type Predicate, type ShapeProfile, type TableInfo, type ValueAxis, type ValueHistogram, type ValuePreview, type WhereClause } from "../api";
import { fmtLocal, fmtNum, fmtPct, isoNoZ, slog, unslog } from "../format";
import { fmtDay } from "./time";
import { segText, type Segment, type Win } from "../links";
import type { Proposal } from "../shared/ProposeDialog";
import { fmtWin, segClause } from "../shared/SelectionPanel";
import { useSize } from "../shared/canvas";

export type BandKind = FilterBand["kind"];

export interface Band {
  id: number;
  kind: BandKind;
  v: number;
  lo: number;
  hi: number;
  on: boolean;
  solo: boolean;
  /** the time window, null: every day */
  win: Win | null;
  seg: Segment | null;
}

const COLORS = ["#f2a93b", "#5aa2f0", "#f07178", "#43c07a", "#c792ea", "#4fc1c6", "#ffcb6b", "#ff8a65"];
const KIND_LABEL: Record<BandKind, string> = { notch: "Notch =", high: "High cut ≥", low: "Low cut ≤", band: "Band [lo, hi]" };
/** in the order they work along the axis, low to high, as on an equalizer */
const KINDS: BandKind[] = ["low", "notch", "band", "high"];
const KIND_SHORT: Record<BandKind, string> = { low: "Low cut", notch: "Notch", band: "Band", high: "High cut" };
const KIND_HELP: Record<BandKind, string> = {
  low: "Low cut: values at or below a threshold (negatives, -1, below a physical floor)",
  notch: "Notch: one exact value (a placeholder such as -999999 or 9999)",
  band: "Band: values inside [lo, hi], between genuine ones",
  high: "High cut: values at or above a threshold (a unit ×1000, cents as euros)",
};
/** The band's curve as on the histogram: up where values pass, down where they are cut. */
export const KIND_PATH: Record<BandKind, string> = {
  low: "M2 10 L8 3 H22",
  notch: "M2 3 H9 L12 10 L15 3 H22",
  band: "M2 3 H6 L9 10 H15 L18 3 H22",
  high: "M2 3 H16 L22 10",
};

export function KindIcon({ kind }: { kind: BandKind }) {
  return (
    <svg className="vf-icon" width={24} height={13} viewBox="0 0 24 13" aria-hidden="true">
      <path d={KIND_PATH[kind]} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
const MAX_BANDS = 8;
const DEBOUNCE = 90; // ms between previews while dragging
const H = 230; // histogram height
const TOP = 46; // room for the nodes above the bars
const AXIS_H = 22;
const NULL_W = 58;
const STRIP_LABEL = 18; // room above the selected band's lane for its largest period
const STRIP_GUT = 26; // band numbers left of the lanes
const MAIN_H = 44;
const THIN_H = 8;
const SNAP_PX = 8;

export const colorOf = (b: Band) => COLORS[(b.id - 1) % COLORS.length];

// ------------------------------------------------------------------ axis
const g = (ax: ValueAxis, v: number) => (ax.log ? slog(v) : v);
const gInv = (ax: ValueAxis, v: number) => (ax.log ? unslog(v) : v);

/** A value's place on the axis, 0 to 1 (as the server bins it). */
function toU(ax: ValueAxis, v: number): number {
  if (v < ax.lo) return ax.tl ? ax.tl * (1 - Math.log1p(ax.lo - v) / Math.log1p(ax.lo - ax.min)) : 0;
  if (v > ax.hi) return ax.tr ? 1 - ax.tr + (ax.tr * Math.log1p(v - ax.hi)) / Math.log1p(ax.max - ax.hi) : 1;
  return ax.tl + ((1 - ax.tl - ax.tr) * (g(ax, v) - g(ax, ax.lo))) / (g(ax, ax.hi) - g(ax, ax.lo));
}

export function fromU(ax: ValueAxis, u: number): number {
  if (u < ax.tl) return ax.lo - Math.expm1((1 - u / ax.tl) * Math.log1p(ax.lo - ax.min));
  if (u > 1 - ax.tr) return ax.hi + Math.expm1(((u - (1 - ax.tr)) / ax.tr) * Math.log1p(ax.max - ax.hi));
  return gInv(ax, g(ax, ax.lo) + ((u - ax.tl) / (1 - ax.tl - ax.tr)) * (g(ax, ax.hi) - g(ax, ax.lo)));
}

/** Three significant digits, without float dust. */
const nice = (v: number) => (v === 0 ? 0 : Number(v.toPrecision(3)));

/** Round numbers: ±1, 2, 5 × 10^k, and steps of the usual range on a linear axis. */
function roundNumbers(ax: ValueAxis): number[] {
  const out = [0];
  for (let e = -3; e <= 9; e++) for (const m of [1, 2, 5]) out.push(m * 10 ** e, -m * 10 ** e);
  if (!ax.log) {
    const raw = (ax.hi - ax.lo) / 6;
    const p = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
    for (let v = Math.ceil(ax.lo / step) * step; v <= ax.hi; v += step) out.push(Number(v.toPrecision(12)));
  }
  return out.filter((v) => v >= ax.min && v <= ax.max);
}

export const fmtV = (v: number | null | undefined) => (v === null || v === undefined ? "–" : Math.abs(v) >= 1e6 && Number.isInteger(v) ? v.toLocaleString("en-US") : fmtNum(v, 6));
const parseV = (s: string) => {
  const v = Number(s.replace(/[,\s]/g, "").replace("−", "-"));
  return s.trim() !== "" && Number.isFinite(v) ? v : null;
};

function condText(b: Band): string {
  if (b.kind === "notch") return `= ${fmtV(b.v)}`;
  if (b.kind === "high") return `≥ ${fmtV(b.v)}`;
  if (b.kind === "low") return `≤ ${fmtV(b.v)}`;
  return `in [${fmtV(Math.min(b.lo, b.hi))}, ${fmtV(Math.max(b.lo, b.hi))}]`;
}

/** A band's name and condition in one line. */
export const bandText = (b: Band) => `${KIND_SHORT[b.kind]} ${condText(b)}`;
/** Where a band takes values, on the axis from 0 to 1; a notch is a point. */
export function bandZone(ax: ValueAxis, b: Band): [number, number] {
  if (b.kind === "high") return [toU(ax, b.v), 1];
  if (b.kind === "low") return [0, toU(ax, b.v)];
  if (b.kind === "band") return [toU(ax, Math.min(b.lo, b.hi)), toU(ax, Math.max(b.lo, b.hi))];
  return [toU(ax, b.v), toU(ax, b.v)];
}
/** Whether a band counts: on, and not silenced by another one's solo. */
export const shownIn = (bands: Band[], b: Band) => b.on && (b.solo || !bands.some((z) => z.solo && z.on));

interface Props {
  table: TableInfo;
  column: string;
  prof: ShapeProfile;
  tz: string;
  /** the column's rows per period, behind the day strip */
  rows: number[];
  placeholders: Placeholder[];
  /** the page's selection: offered as a band's time window */
  win: Win | null;
  seg: Segment | null;
  /** a band to add (a placeholder row's notch); n tells two requests for the same band apart */
  start: { kind: BandKind; value: number; n: number } | null;
  /** the column's bands: the page keeps them, so closing the filter doesn't lose them */
  bands: Band[];
  onBands: (to: (b: Band[]) => Band[]) => void;
  onPropose: (p: Proposal) => void;
  onClose: () => void;
}

export function ValueFilter({ table, column, prof, tz, rows, placeholders, win, seg, start, bands, onBands: setBands, onPropose, onClose }: Props) {
  const [hist, setHist] = useState<ValueHistogram | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [selId, setSelId] = useState<number | null>(() => bands[bands.length - 1]?.id ?? null);
  const [view, setView] = useState<[number, number]>([0, 1]);
  const [after, setAfter] = useState(false);
  const [prev, setPrev] = useState<{ key: string; ids: number[]; focus: number | null; p: ValuePreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [readout, setReadout] = useState("");
  const [stripShare, setStripShare] = useState(true);
  const [stripHover, setStripHover] = useState<number | null>(null);
  const next = useRef(1 + Math.max(0, ...bands.map((b) => b.id)));
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const W = useSize(box).w;
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ kind: "node"; id: number; part: "v" | "lo" | "hi" } | { kind: "pan"; x: number; view: [number, number] } | { kind: "days"; id: number; a: number } | null>(null);

  useEffect(() => {
    let live = true;
    setHist(null);
    setErr(null);
    api.values(table.name, column).then((h) => live && setHist(h), (e) => live && setErr(String((e as Error).message ?? e)));
    return () => {
      live = false;
    };
  }, [table.name, column]);
  const ax = hist?.axis ?? null;

  // the page's selection, on the same axis: its values are what one band over all of them takes in that window
  const [picked, setPicked] = useState<{ key: string; n: number; bins: [number, number][] } | null>(null);
  const pickKey = win ? JSON.stringify([win, seg]) : null;
  useEffect(() => {
    if (!ax || !win || !pickKey) return;
    const ac = new AbortController();
    const every: FilterBand = { kind: "low", value: Math.abs(ax.max) * 2 + 1, start: isoNoZ(win[0]), end: isoNoZ(win[1]), where: seg ? [segClause(table, seg)] : [], on: true };
    const t = setTimeout(() => {
      api
        .valuePreview({ table: table.name, column, bands: [every], focus: null }, ac.signal)
        .then((p) => setPicked({ key: pickKey, n: p.matches[0], bins: p.hist.map(([b, , c]) => [b, c]) }))
        .catch((e) => (e as Error).name !== "AbortError" && setErr(String((e as Error).message ?? e)));
    }, DEBOUNCE);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [ax, pickKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = picked && picked.key === pickKey ? picked : null;

  /** numbers among the placeholders, and the most frequent values: what a notch snaps to */
  const holds = useMemo(() => placeholders.map((p) => Number(p.value)).filter((v) => Number.isFinite(v)), [placeholders]);
  const snapValues = useMemo(() => [...new Set([...holds, ...(hist?.top ?? []).map(([v]) => v)])].sort((a, b) => a - b), [holds, hist]);

  const add = (kind: BandKind, value?: number) => {
    if (!ax || bands.length >= MAX_BANDS) return;
    const id = next.current++;
    const taken = bands.flatMap((b) => (b.kind === "band" ? [b.lo, b.hi] : [b.v])).map((v) => toU(ax, v));
    const free = (u: number) => taken.every((t) => Math.abs(t - u) > 0.04);
    const spot = (prefer: number[]) => prefer.find((v) => toU(ax, v) >= view[0] && toU(ax, v) <= view[1] && free(toU(ax, v))) ?? fromU(ax, [0.5, 0.65, 0.35, 0.8, 0.2, 0.9, 0.1].map((f) => view[0] + f * (view[1] - view[0])).find(free) ?? (view[0] + view[1]) / 2);
    let v = value ?? 0;
    let lo = ax.hi;
    let hi = ax.max;
    if (value === undefined) {
      if (kind === "notch") v = holds.find((h) => !bands.some((b) => b.kind === "notch" && b.v === h)) ?? nearestValue(spot([]));
      else if (kind === "high") v = nice(spot([ax.hi, ...roundNumbers(ax).filter((r) => r > ax.hi)]));
      else if (kind === "low") v = nice(spot([ax.lo, 0, ...roundNumbers(ax).filter((r) => r < ax.lo).reverse()]));
      else {
        lo = nice(spot([ax.hi]));
        hi = nice(fromU(ax, Math.min(view[1], toU(ax, lo) + (view[1] - view[0]) * 0.12)));
        if (hi <= lo) hi = nice(lo + Math.abs(lo) + 1);
      }
    }
    setBands((bs) => [...bs, { id, kind, v, lo, hi, on: true, solo: false, win: null, seg }]);
    setSelId(id);
  };
  // the band a placeholder row asked for, once the axis is there; one already there is selected instead
  const started = useRef<number | null>(null);
  useEffect(() => {
    if (!ax || !start || started.current === start.n) return;
    started.current = start.n;
    const there = bands.find((b) => b.kind === start.kind && b.v === start.value);
    if (there) setSelId(there.id);
    else add(start.kind, start.value);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const nearestValue = (v: number) => {
    if (!ax || !snapValues.length) return v;
    const u = toU(ax, v);
    return snapValues.reduce((best, x) => (Math.abs(toU(ax, x) - u) < Math.abs(toU(ax, best) - u) ? x : best), snapValues[0]);
  };
  /** move a notch at v onto the column's closest value, unless it has moved on meanwhile */
  const land = (id: number, v: number) => {
    api
      .valueNearest(table.name, column, v)
      .then(({ value }) => value !== null && value !== v && setBands((bs) => bs.map((b) => (b.id === id && b.kind === "notch" && b.v === v ? { ...b, v: value } : b))))
      .catch(() => undefined);
  };
  const update = (id: number, f: Partial<Band>) => setBands((bs) => bs.map((b) => (b.id === id ? { ...b, ...f } : b)));
  const selIdx = bands.findIndex((b) => b.id === selId);
  const selBand = selIdx >= 0 ? bands[selIdx] : null;

  // ------------------------------------------------------------ preview
  const spec = (b: Band): FilterBand => ({
    kind: b.kind,
    ...(b.kind === "band" ? { lo: Math.min(b.lo, b.hi), hi: Math.max(b.lo, b.hi) } : { value: b.v }),
    start: b.win ? isoNoZ(b.win[0]) : null,
    end: b.win ? isoNoZ(b.win[1]) : null,
    where: b.seg ? [segClause(table, b.seg)] : [],
    on: b.on,
  });
  const body = { table: table.name, column, bands: bands.map(spec), focus: selIdx >= 0 ? selIdx : null };
  const key = JSON.stringify(body);
  useEffect(() => {
    if (!ax) return;
    const ac = new AbortController();
    const ids = bands.map((b) => b.id);
    const focus = selIdx >= 0 ? bands[selIdx].id : null;
    const t = setTimeout(() => {
      setBusy(true);
      api
        .valuePreview(body, ac.signal)
        .then((p) => setPrev({ key, ids, focus, p }))
        .catch((e) => (e as Error).name !== "AbortError" && setErr(String((e as Error).message ?? e)))
        .finally(() => !ac.signal.aborted && setBusy(false));
    }, DEBOUNCE);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [key, ax]); // eslint-disable-line react-hooks/exhaustive-deps
  const fresh = prev?.key === key;
  // a band added since the last preview reads as nothing yet
  const P = prev?.p ?? null;
  const pIdx = (b: Band) => (prev ? prev.ids.indexOf(b.id) : -1);
  const bandOfP = (k: number) => (prev ? bands.find((b) => b.id === prev.ids[k]) : undefined);

  // ------------------------------------------------------------ geometry
  const x0 = 10;
  const x1 = Math.max(x0 + 40, W - NULL_W - 14);
  const pw = x1 - x0;
  const base = H - AXIS_H;
  const ph = base - TOP;
  const X = (u: number) => x0 + ((u - view[0]) / (view[1] - view[0])) * pw;
  const U = (x: number) => view[0] + ((x - x0) / pw) * (view[1] - view[0]);
  const Xv = (v: number) => (ax ? X(toU(ax, v)) : 0);

  const snap = (b: Band, v: number, alt: boolean): number => {
    if (!ax) return v;
    if (alt) return nice(v);
    if (b.kind === "notch") {
      // a placeholder or a frequent value when close by; elsewhere anywhere, landing on a real value on release
      const near = nearestValue(v);
      return Math.abs(Xv(near) - Xv(v)) < SNAP_PX ? near : nice(v);
    }
    const px = Xv(v);
    let best: number | null = null;
    let bd = SNAP_PX;
    for (const c of [ax.lo, ax.hi, ...roundNumbers(ax)]) {
      const d = Math.abs(Xv(c) - px);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best ?? nice(v);
  };

  const ptX = (e: React.PointerEvent | WheelEvent, el: Element) => {
    const r = el.getBoundingClientRect();
    return e.clientX - r.left;
  };
  const onDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const h = (e.target as Element).closest("[data-h]");
    e.currentTarget.setPointerCapture(e.pointerId);
    if (h) {
      const [id, part] = (h as HTMLElement).dataset.h!.split(":");
      setSelId(Number(id));
      drag.current = { kind: "node", id: Number(id), part: part as "v" | "lo" | "hi" };
    } else drag.current = { kind: "pan", x: ptX(e, e.currentTarget), view };
  };
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!ax) return;
    const x = ptX(e, e.currentTarget);
    const d = drag.current;
    if (!d || d.kind === "days") {
      setReadout(x >= x0 && x <= x1 ? `cursor ${fmtV(nice(fromU(ax, Math.max(0, Math.min(1, U(x))))))}` : "");
      return;
    }
    if (d.kind === "node") {
      const b = bands.find((z) => z.id === d.id);
      if (!b) return;
      const v = snap(b, fromU(ax, Math.max(0, Math.min(1, U(Math.max(x0, Math.min(x1, x)))))), e.altKey);
      update(b.id, d.part === "lo" ? { lo: v } : d.part === "hi" ? { hi: v } : { v });
      setReadout(`band ${b.id}: ${fmtV(v)}`);
    } else {
      const w = d.view[1] - d.view[0];
      const shift = ((x - d.x) / pw) * w;
      const a = Math.max(0, Math.min(1 - w, d.view[0] - shift));
      setView([a, a + w]);
    }
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.kind !== "node") return;
    const b = bands.find((z) => z.id === d.id);
    if (b?.kind === "notch") land(b.id, b.v);
  };
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const u = U(ptX(e, el));
      const f = Math.exp(e.deltaY * 0.003);
      const w = Math.max(0.01, Math.min(1, (view[1] - view[0]) * f));
      const a = Math.max(0, Math.min(1 - w, u - ((u - view[0]) / (view[1] - view[0])) * w));
      setView([a, a + w]);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // ------------------------------------------------------------ histogram
  const solo = bands.find((b) => b.solo && b.on) ?? null;
  const shownBand = (b: Band) => b.on && (!solo || solo === b);
  const histSvg = useMemo(() => {
    if (!ax || !hist || W < 80) return null;
    const nb = hist.bins;
    const matched = new Map<number, { n: number; k: number; best: number }>();
    if (P) {
      for (const [bin, k, n] of P.hist) {
        const m = matched.get(bin) ?? { n: 0, k, best: 0 };
        m.n += n;
        if (n > m.best) {
          m.best = n;
          m.k = k;
        }
        matched.set(bin, m);
      }
    }
    let mx = 1;
    for (let i = 0; i < nb; i++) if ((i + 1) / nb >= view[0] && i / nb <= view[1]) mx = Math.max(mx, hist.hist[i]);
    const hy = (c: number) => (c > 0 ? Math.max(2, (Math.log1p(c) / Math.log1p(mx)) * ph) : 0);
    const els: React.ReactNode[] = [];
    els.push(<rect key="bg" x={x0} y={TOP} width={pw} height={ph} fill="#16171b" />);
    // ticks
    const cands = [...roundNumbers(ax), ax.min, ax.max].map((v) => ({ v, x: Xv(v) })).filter((t) => t.x >= x0 && t.x <= x1);
    cands.sort((a, b) => a.x - b.x);
    let last = -1e9;
    for (const t of cands) {
      const lx = Math.max(x0 + 26, Math.min(x1 - 26, t.x)); // labels at the ends stay inside the plot
      if (lx - last < 58) continue;
      last = lx;
      els.push(<line key={`t${t.v}`} x1={t.x} x2={t.x} y1={TOP} y2={base} stroke="#262930" />, <text key={`l${t.v}`} x={lx} y={base + 15} className="vf-tick">{fmtV(t.v)}</text>);
    }
    // the usual range, where tails begin
    for (const [v, on] of [[ax.lo, ax.tl], [ax.hi, ax.tr]] as const) {
      const x = Xv(v);
      if (on && x > x0 && x < x1) els.push(<line key={`r${v}`} x1={x} x2={x} y1={TOP} y2={base} stroke="#8b909c" strokeDasharray="2 4" />);
    }
    // cut zones
    for (const b of bands.filter(shownBand)) {
      let a: number, z: number;
      if (b.kind === "high") [a, z] = [Xv(b.v), x1];
      else if (b.kind === "low") [a, z] = [x0, Xv(b.v)];
      else if (b.kind === "band") [a, z] = [Xv(Math.min(b.lo, b.hi)), Xv(Math.max(b.lo, b.hi))];
      else [a, z] = [Xv(b.v) - 3, Xv(b.v) + 3];
      a = Math.max(x0, a);
      z = Math.min(x1, z);
      if (z > a) els.push(<rect key={`z${b.id}`} x={a} y={TOP} width={z - a} height={ph} fill={colorOf(b)} opacity={0.1} />);
    }
    // bars
    for (let i = 0; i < nb; i++) {
      const c = hist.hist[i];
      if (!c) continue;
      const a = X(i / nb);
      const z = X((i + 1) / nb);
      if (z < x0 || a > x1) continue;
      const w = Math.max(1, z - a - 0.6);
      const m = matched.get(i);
      const mb = m ? bandOfP(m.k) : undefined;
      const show = m && mb && shownBand(mb);
      if (after) {
        const keep = c - (m?.n ?? 0);
        if (keep > 0) els.push(<rect key={`b${i}`} x={a} y={base - hy(keep)} width={w} height={hy(keep)} fill="#7a7f8c" />);
        if (show) els.push(<rect key={`m${i}`} x={a + 0.5} y={base - hy(m.n)} width={Math.max(1, w - 1)} height={hy(m.n)} fill="none" stroke={colorOf(mb)} strokeDasharray="2 2" opacity={0.7} />);
      } else {
        els.push(<rect key={`b${i}`} x={a} y={base - hy(c)} width={w} height={hy(c)} fill="#5b606c" />);
        if (show) els.push(<rect key={`m${i}`} x={a} y={base - hy(m.n)} width={w} height={hy(m.n)} fill={colorOf(mb)} />);
      }
    }
    // the page's selection: its share of each bar, lighter, on the same scale
    for (const [i, c] of pick?.bins ?? []) {
      const a = X(i / nb);
      const z = X((i + 1) / nb);
      if (z >= x0 && a <= x1) els.push(<rect key={`p${i}`} x={a} y={base - hy(c)} width={Math.max(1, z - a - 0.6)} height={hy(c)} fill="#fff" opacity={0.45} />);
    }
    // the curve: flat where values pass, down where a band takes them
    let d = "";
    for (let px = x0; px <= x1; px += 2) {
      let att = 0;
      for (const b of bands.filter(shownBand)) {
        const ramp = (dd: number, w: number) => Math.max(0, Math.min(1, dd / w));
        let a = 0;
        if (b.kind === "high") a = ramp(px - Xv(b.v) + 10, 10);
        else if (b.kind === "low") a = ramp(Xv(b.v) - px + 10, 10);
        else if (b.kind === "band") a = Math.min(ramp(px - Xv(Math.min(b.lo, b.hi)) + 8, 8), ramp(Xv(Math.max(b.lo, b.hi)) - px + 8, 8));
        else a = Math.max(0, 1 - Math.abs(px - Xv(b.v)) / 7);
        att = Math.max(att, a);
      }
      d += `${d ? "L" : "M"}${px} ${(TOP + 6 + att * (ph - 12)).toFixed(1)}`;
    }
    els.push(<path key="curve" d={d} fill="none" stroke="#d9dce3" strokeWidth={1.6} opacity={0.85} />);
    // nodes: pinned to the edge (with an arrow) outside the view; close ones on separate rows
    type N = { b: Band; part: "v" | "lo" | "hi"; v: number; j: number; cx: number; out: number; cy: number };
    const ns: N[] = [];
    for (const b of bands) {
      if (!b.on && b.id !== selId) continue;
      const parts: ["v" | "lo" | "hi", number][] = b.kind === "band" ? [["lo", Math.min(b.lo, b.hi)], ["hi", Math.max(b.lo, b.hi)]] : [["v", b.v]];
      parts.forEach(([part, v], j) => {
        const x = Xv(v);
        ns.push({ b, part, v, j, cx: Math.max(x0, Math.min(x1, x)), out: x < x0 ? -1 : x > x1 ? 1 : 0, cy: 0 });
      });
    }
    ns.sort((a, b) => a.cx - b.cx);
    const lanes: number[] = [];
    for (const n of ns) {
      let l = 0;
      while (lanes[l] !== undefined && n.cx - lanes[l] < 26) l++;
      lanes[l] = n.cx;
      n.cy = 22 + Math.min(l, 4) * 24;
    }
    ns.sort((a, b) => Number(a.b.id === selId) - Number(b.b.id === selId));
    for (const n of ns) {
      const c = colorOf(n.b);
      const sel = n.b.id === selId;
      const k = `${n.b.id}:${n.part}`;
      if (!n.out) els.push(<line key={`nl${k}`} x1={n.cx} x2={n.cx} y1={n.cy + 10} y2={base} stroke={c} strokeWidth={sel ? 1.5 : 1} opacity={n.b.on ? 0.9 : 0.35} strokeDasharray={n.b.kind === "notch" ? undefined : "4 3"} />);
      else els.push(<path key={`na${k}`} d={`M${n.cx + n.out * 16} ${n.cy} l${-n.out * 6} -6 v12 z`} fill={c} />);
      els.push(
        <g key={`n${k}`} data-h={k} className="vf-node">
          <circle cx={n.cx} cy={n.cy} r={18} fill="transparent" />
          <circle cx={n.cx} cy={n.cy} r={sel ? 12 : 10} fill={n.b.on ? c : "#3a3d45"} stroke={sel ? "#fff" : "#111"} strokeWidth={sel ? 2 : 1} />
          <text x={n.cx} y={n.cy + 4.5} textAnchor="middle" className="vf-node-n">
            {n.b.id}
          </text>
        </g>,
      );
      if (sel) {
        const lab = (n.b.kind === "high" || n.part === "lo" ? "≥ " : n.b.kind === "low" || n.part === "hi" ? "≤ " : "= ") + fmtV(n.v) + (n.out ? " (off view)" : "");
        const right = n.cx < x1 - 150;
        els.push(<text key={`nt${k}`} x={n.cx + (right ? 18 : -18)} y={n.cy + 4} fill={c} className="vf-node-t" textAnchor={right ? "start" : "end"}>{lab}</text>);
      }
    }
    // nulls: those there are, and those the bands add
    const total = P ? P.hist.reduce((a, [, , n]) => a + n, 0) : 0;
    const nx = x1 + 14;
    const nw = W - nx - 8;
    const sh = (c: number) => (c ? Math.min(ph, Math.max(2, (Math.log1p(c) / Math.log1p(Math.max(hist.rows, 1))) * ph)) : 0);
    els.push(<rect key="nb" x={nx} y={TOP} width={nw} height={ph} fill="#16171b" stroke="#2c2f37" />);
    if (total) els.push(<rect key="na" x={nx + 3} y={base - sh(hist.nulls + total)} width={nw - 6} height={sh(hist.nulls + total)} fill={after ? "var(--accent)" : "none"} stroke="var(--accent)" strokeDasharray={after ? undefined : "3 2"} />);
    els.push(<rect key="n0" x={nx + 3} y={base - sh(hist.nulls)} width={nw - 6} height={sh(hist.nulls)} fill="#5b606c" />);
    els.push(<text key="nt" x={nx + nw / 2} y={base + 15} className="vf-tick" fill="#d9dce3">NULL</text>);
    els.push(<text key="nn" x={nx + nw / 2} y={TOP - 6} className="vf-tick" fill="var(--accent)">+{fmtNum(total)}</text>);
    return els;
  }, [ax, hist, W, view, bands, selId, P, after, pick]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------ day strip
  const n = prof.starts.length;
  const periodOf = (ms: number) => {
    let a = 0;
    let z = n - 1;
    while (a < z) {
      const m = (a + z + 1) >> 1;
      if (prof.starts[m] <= ms) a = m;
      else z = m - 1;
    }
    return a;
  };
  // One lane per band: the selected band's tall, on a linear scale with its largest period named; the others thin,
  // each in its own colour, so that none hides another. Share: of the values the band judges among that period (its
  // window and segment); a burst on a quiet day then stands out, and a busy day with the usual rate does not.
  const sx0 = STRIP_GUT;
  const sx1 = Math.max(sx0 + 40, W - 10);
  const bw = (sx1 - sx0) / Math.max(1, n);
  const main = selBand && shownBand(selBand) ? selBand : (bands.find(shownBand) ?? null);
  const thin = bands.filter((b) => shownBand(b) && b !== main);
  const laneTop = STRIP_LABEL;
  const thinTop = laneTop + MAIN_H + 6;
  const stripH = thinTop + thin.length * (THIN_H + 3) + 18;
  const ofPeriod = (b: Band, i: number) => {
    const k = pIdx(b);
    if (k < 0 || !P) return 0;
    const m = P.periods[k][i];
    return stripShare ? (P.among[k][i] ? m / P.among[k][i] : 0) : m;
  };
  const fmtOf = (v: number) => (stripShare ? fmtPct(v, v < 0.01 ? 2 : v < 0.1 ? 1 : 0) : fmtNum(v));
  const periodName = (i: number) => (prof.grain === "day" ? fmtDay(prof.labels[i]) : `${prof.grain} of ${fmtDay(prof.labels[i])}`);
  const stripSvg = useMemo(() => {
    if (W < 80 || !n) return null;
    const els: React.ReactNode[] = [];
    const bottom = stripH - 18;
    els.push(<rect key="bg" x={sx0} y={laneTop} width={sx1 - sx0} height={MAIN_H} fill="#16171b" />);
    if (main) {
      let mx = 0;
      let at = -1;
      for (let i = 0; i < n; i++) {
        const v = ofPeriod(main, i);
        if (v > mx) [mx, at] = [v, i];
      }
      const c = colorOf(main);
      els.push(<text key="mn" x={sx0 - 8} y={laneTop + MAIN_H / 2 + 4} fill={c} className="vf-lane-n">{main.id}</text>);
      for (let i = 0; i < n; i++) {
        const v = ofPeriod(main, i);
        if (!v) continue;
        const h = Math.max(1.5, (v / mx) * MAIN_H);
        els.push(<rect key={`m${i}`} x={sx0 + i * bw} y={laneTop + MAIN_H - h} width={Math.max(1.2, bw - 0.5)} height={h} fill={c} />);
      }
      if (at >= 0) {
        const x = Math.max(sx0 + 70, Math.min(sx1 - 70, sx0 + (at + 0.5) * bw));
        els.push(<text key="max" x={x} y={laneTop - 4} textAnchor="middle" fill={c} className="vf-lane-max">{`${fmtOf(mx)} on ${prof.grain === "day" ? fmtDay(prof.labels[at]).replace(/^\w+ /, "") : periodName(at)}`}</text>);
      } else els.push(<text key="none" x={(sx0 + sx1) / 2} y={laneTop + MAIN_H / 2 + 4} textAnchor="middle" className="vf-tick">no matches</text>);
      if (main.win) {
        const a = sx0 + periodOf(main.win[0]) * bw;
        const z = sx0 + (periodOf(main.win[1] - 1) + 1) * bw;
        els.push(<rect key="da" x={sx0} y={laneTop} width={Math.max(0, a - sx0)} height={MAIN_H} fill="#0b0c0f" opacity={0.7} />, <rect key="dz" x={z} y={laneTop} width={Math.max(0, sx1 - z)} height={MAIN_H} fill="#0b0c0f" opacity={0.7} />);
        els.push(<path key="db" d={`M${a + 5} ${laneTop} H${a} V${laneTop + MAIN_H} H${a + 5} M${z - 5} ${laneTop} H${z} V${laneTop + MAIN_H} H${z - 5}`} fill="none" stroke={c} strokeWidth={2.5} />);
      }
    }
    thin.forEach((b, j) => {
      const y = thinTop + j * (THIN_H + 3);
      const c = colorOf(b);
      let mx = 0;
      for (let i = 0; i < n; i++) mx = Math.max(mx, ofPeriod(b, i));
      els.push(<rect key={`tb${b.id}`} x={sx0} y={y} width={sx1 - sx0} height={THIN_H} fill="#16171b" />, <text key={`tn${b.id}`} x={sx0 - 8} y={y + THIN_H - 1} fill={c} className="vf-lane-n vf-lane-thin">{b.id}</text>);
      for (let i = 0; i < n; i++) {
        const v = ofPeriod(b, i);
        if (v) els.push(<rect key={`t${b.id}-${i}`} x={sx0 + i * bw} y={y} width={Math.max(1.2, bw - 0.5)} height={THIN_H} fill={c} opacity={0.35 + (0.65 * v) / mx} />);
      }
    });
    let lastLab = -1e9;
    prof.labels.forEach((l, i) => {
      const x = sx0 + i * bw;
      const first = prof.grain === "month" ? l.endsWith("-01-01") : l.endsWith("-01") || (prof.grain === "week" && Number(l.slice(8)) <= 7);
      if (!first || x - lastLab < 40) return;
      lastLab = x;
      els.push(<line key={`ml${i}`} x1={x} x2={x} y1={laneTop} y2={bottom + 4} stroke="#2c2f37" />, <text key={`mt${i}`} x={x + 3} y={bottom + 14} className="vf-tick-s">{prof.grain === "month" ? l.slice(0, 4) : new Date(`${l}T12:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}</text>);
    });
    // the page's selection, outlined as on the river above
    if (win) {
      const a = sx0 + periodOf(win[0]) * bw;
      const w = Math.max(3, (periodOf(win[1] - 1) + 1) * bw + sx0 - a);
      els.push(<rect key="sel" x={a - 1} y={laneTop - 1} width={w + 1.5} height={bottom - laneTop + 2} fill="#fff" fillOpacity={0.12} stroke="#fff" strokeWidth={1.5} pointerEvents="none" />);
    }
    if (stripHover !== null) {
      const x = sx0 + (stripHover + 0.5) * bw;
      els.push(<line key="hv" x1={x} x2={x} y1={laneTop} y2={bottom} stroke="#d9dce3" opacity={0.5} />);
    }
    return els;
  }, [W, n, P, bands, selId, prof, stripShare, stripHover, stripH, win?.[0], win?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  const periodAt = (e: React.PointerEvent) => Math.max(0, Math.min(n - 1, Math.floor((ptX(e, e.currentTarget) - sx0) / bw)));
  const onStripDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!main) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const i = periodAt(e);
    setSelId(main.id);
    drag.current = { kind: "days", id: main.id, a: i };
    update(main.id, { win: [prof.starts[i], prof.ends[i]] });
  };
  const onStripMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const i = periodAt(e);
    setStripHover(i);
    const d = drag.current;
    if (!d || d.kind !== "days") return;
    const [a, b] = [Math.min(d.a, i), Math.max(d.a, i)];
    update(d.id, { win: [prof.starts[a], prof.ends[b]] });
  };
  const hoverRows = stripHover === null || !P ? [] : [main, ...thin].filter((b): b is Band => !!b).map((b) => {
    const k = pIdx(b);
    return { b, m: k >= 0 ? P.periods[k][stripHover] : 0, of: k >= 0 ? P.among[k][stripHover] : 0 };
  });

  // ------------------------------------------------------------ reading
  const periodsWith = (b: Band) => {
    const k = pIdx(b);
    return k >= 0 && P ? P.periods[k].filter((c) => c > 0).length : 0;
  };
  const spanOf = (b: Band) => (b.win ? periodOf(b.win[1] - 1) - periodOf(b.win[0]) + 1 : n);
  const scopeOf = (b: Band): "standing" | "one-off" | null => {
    const k = pIdx(b);
    if (k < 0 || !P || !P.matches[k]) return null;
    const days = periodsWith(b);
    const span = spanOf(b);
    return days / span >= 0.15 && days >= Math.min(14, Math.ceil(span / 4)) ? "standing" : "one-off";
  };
  const winText = (w: Win | null) => (w ? fmtWin(w, tz) : "every day");

  const propose = (b: Band) => {
    const k = pIdx(b);
    if (!P || k < 0 || !fresh) return;
    const nMatch = P.matches[k];
    const scope = b.win ? "one-off" : (scopeOf(b) ?? "standing");
    onPropose({
      table: table.name,
      predicate: P.predicates[k],
      title: `${table.name}.${column}: ${fmtNum(nMatch)} ${nMatch === 1 ? "value" : "values"} ${condText(b)}${b.seg ? ` (${segText(b.seg)})` : ""}${b.win ? ` on ${fmtWin(b.win, tz)}` : ""} set to NULL`,
      columns: [column],
      scope,
      countermeasure: { kind: "set_null", params: { columns: [column] } },
      snapshot: { source: "value-filter", band: spec(b), matches: nMatch, periods: periodsWith(b), grain: prof.grain, stats: P.stats },
    });
  };

  // ------------------------------------------------------------ several bands, one proposal
  /** the bands that are on and match something: what Propose together… files, if they share a time and a segment */
  const group = P && fresh ? bands.filter((b) => b.on && pIdx(b) >= 0 && P.matches[pIdx(b)] > 0) : [];
  const sameScope = group.every((b) => JSON.stringify([spec(b).start, spec(b).end, spec(b).where]) === JSON.stringify([spec(group[0]).start, spec(group[0]).end, spec(group[0]).where]));
  const nRules = (group.some((b) => b.kind === "notch") ? 1 : 0) + group.filter((b) => b.kind !== "notch").length;
  const togetherWhy =
    group.length < 2 ? "Turn on two or more bands that match values to propose them together." : !sameScope ? "The bands that are on differ in their time or segment: propose them one by one, or give them the same." : null;
  const proposeTogether = () => {
    if (!P || togetherWhy) return;
    const isEq = (w: WhereClause) => w.column === column && w.op === "eq";
    const preds = group.map((b) => P.predicates[pIdx(b)]);
    // what they share: the time window and the segment, without the condition on the values
    const { value: _v, ...rest } = preds[0];
    const shared: Predicate = { ...rest, where: (preds[0].where ?? []).filter((w) => !isEq(w)) };
    if (!shared.where?.length) delete shared.where;
    // the notches as one rule on a list of values, the other bands one rule each
    const notches = group.filter((b) => b.kind === "notch");
    const parts: { title: string; predicate: Predicate; bands: Band[] }[] = [];
    if (notches.length) {
      const vals = [...new Set(notches.map((b) => b.v))].sort((a, b) => a - b);
      const clause: WhereClause = vals.length === 1 ? { column, op: "eq", value: vals[0] } : { column, op: "in", values: vals };
      parts.push({ title: `${column} = ${vals.map(fmtV).join(" or ")}`, predicate: { ...shared, where: [...(shared.where ?? []), clause] }, bands: notches });
    }
    for (const b of group) if (b.kind !== "notch") parts.push({ title: `${column} ${condText(b)}`, predicate: P.predicates[pIdx(b)], bands: [b] });
    const ks = new Set(group.map(pIdx));
    const nMatch = P.hist.reduce((a, [, o, c]) => (ks.has(o) ? a + c : a), 0); // each value once, by the first band that takes it
    const b0 = group[0];
    const scope = b0.win || !group.every((b) => scopeOf(b) === "standing") ? "one-off" : "standing";
    const where = `${b0.seg ? ` (${segText(b0.seg)})` : ""}${b0.win ? ` on ${fmtWin(b0.win, tz)}` : ""}`;
    const title = `${table.name}.${column}: ${fmtNum(nMatch)} ${nMatch === 1 ? "value" : "values"} ${parts.map((x) => x.title.slice(column.length + 1)).join(", ")}${where} set to NULL`;
    onPropose({
      table: table.name,
      predicate: parts.length === 1 ? parts[0].predicate : shared,
      parts: parts.length === 1 ? undefined : parts.map(({ title, predicate }) => ({ title, predicate })),
      title,
      columns: [column],
      scope,
      countermeasure: { kind: "set_null", params: { columns: [column] } },
      snapshot: { source: "value-filter", bands: group.map(spec), matches: nMatch, grain: prof.grain, stats: P.stats },
    });
  };

  const total = P ? P.hist.reduce((a, [, , c]) => a + c, 0) : 0;
  const st = P?.stats;
  /** the band the last preview's edges are of: they stay, dimmed, while the next preview is on its way */
  const nearOf = prev?.focus ?? null;
  const edgeTitle = (e: ValuePreview["near"][number]) =>
    e.side === "eq" ? (e.inside ? `Inside: exactly ${fmtV(e.edge)}` : "Outside: the nearest other values") : `${e.inside ? "Just inside" : "Just outside"} ${e.side === "ge" ? "≥" : "≤"} ${fmtV(e.edge)}`;
  const holdChips = holds.filter((h) => !bands.some((b) => b.kind === "notch" && b.v === h));

  return (
    <section className="vf" aria-label={`Clean values of ${table.name}.${column}`}>
      <div className="vf-head">
        <h3>
          Clean values · <span className="mono">{table.name}.{column}</span> <span className="muted small">set_null</span>
        </h3>
        <span className="vf-add">
          {KINDS.map((k) => (
            <button key={k} onClick={() => add(k)} disabled={!ax || bands.length >= MAX_BANDS} title={`Add a band. ${KIND_HELP[k]}`}>
              <KindIcon kind={k} /> {KIND_SHORT[k]}
            </button>
          ))}
        </span>
        {holdChips.map((h) => (
          <button key={h} className="hold-chip vf-hold" onClick={() => add("notch", h)} title="Add a notch on this likely placeholder">
            placeholder? {fmtV(h)}
          </button>
        ))}
        <span className="vf-ab">
          <button className={after ? "" : "on"} onClick={() => setAfter(false)}>
            A · before
          </button>
          <button className={after ? "on" : ""} onClick={() => setAfter(true)}>
            B · after
          </button>
        </span>
        <button onClick={() => setView([0, 1])} title="Show every value">
          Fit
        </button>
        <span className="muted small vf-readout">{busy ? "…" : readout}</span>
        <button className="vf-close" onClick={onClose} title="Close the value filter" aria-label="Close the value filter">
          ✕
        </button>
      </div>
      {err ? <div className="error small">{err}</div> : null}
      <div className="vf-body">
        <div className="vf-plot" ref={setBox}>
          {!hist ? <p className="muted small">Reading {column}'s values…</p> : !ax ? <p className="muted small">{column} has no values.</p> : null}
          <svg ref={svg} width={W} height={H} className="vf-hist" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onPointerLeave={() => !drag.current && setReadout("")} onDoubleClick={(e) => !(e.target as Element).closest("[data-h]") && setView([0, 1])}>
            {histSvg}
          </svg>
          {win ? (
            <div className="vf-picked small" title="The selection on the river above: outlined on the strip below, its values light on the histogram">
              <i /> {fmtWin(win, tz)}
              {seg ? `, ${segText(seg)}` : ""}: {pick ? `${fmtNum(pick.n)} values` : "…"}
            </div>
          ) : null}
          <div className="vf-strip-head small">
            <span className="muted">
              {main ? (
                <>
                  Band {main.id} per {prof.grain}
                  {main.win ? `, ${winText(main.win)}` : ""}
                </>
              ) : (
                `Matches per ${prof.grain}`
              )}
            </span>
            <span className="vf-ab">
              <button className={stripShare ? "on" : ""} onClick={() => setStripShare(true)} title={`Matches as a share of the values the band judges among that ${prof.grain}: its time window and segment`}>
                share of the {prof.grain}'s values
              </button>
              <button className={stripShare ? "" : "on"} onClick={() => setStripShare(false)}>
                values
              </button>
            </span>
          </div>
          <div className="vf-strip-wrap">
            <svg width={W} height={stripH} className="vf-strip" onPointerDown={onStripDown} onPointerMove={onStripMove} onPointerUp={onUp} onPointerCancel={onUp} onPointerLeave={() => setStripHover(null)} onDoubleClick={() => main && update(main.id, { win: null })}>
              {stripSvg}
            </svg>
            {stripHover !== null && hoverRows.length ? (
              <div className="vf-strip-tip small" style={{ left: Math.max(4, Math.min(W - 230, sx0 + (stripHover + 0.5) * bw + 10)) }}>
                <b>{periodName(stripHover)}</b>
                {hoverRows.map(({ b, m, of }) => (
                  <div key={b.id}>
                    <span style={{ color: colorOf(b) }}>● {b.id}</span> {fmtNum(m)} of {fmtNum(of)} values{of && m ? ` · ${fmtPct(m / of, m / of < 0.01 && m ? 2 : 1)}` : ""}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          <p className="muted small vf-help">
            {ax && (ax.tl || ax.tr) ? "The dotted lines are the column's usual range; beyond them the scale is the log of the distance, so extremes fit. " : ""}
            Drag a node along the values; hold Alt to drag without snapping. A notch snaps to the likely placeholders and frequent values close by and lands on the closest value in the column when let go. Drag across the strip for the selected band's time window, double-click it for every day; hover it to read a {prof.grain}. Ctrl+scroll or pinch zooms the values, drag the background to pan, double-click to fit.
          </p>
        </div>
        <div className="vf-side">
          {!bands.length ? <p className="muted small">Add a band above, or click a placeholder, to choose which values become NULL.</p> : null}
          {bands.map((b) => {
            const k = pIdx(b);
            const m = k >= 0 && P ? P.matches[k] : null;
            const days = periodsWith(b);
            const scope = scopeOf(b);
            const sel = b.id === selId;
            return (
              <div key={b.id} className={`vf-card${sel ? " sel" : ""}${b.on ? "" : " off"}`} style={{ "--c": colorOf(b) } as React.CSSProperties} onClick={() => setSelId(b.id)}>
                <div className="vf-row">
                  <span className="vf-num">{b.id}</span>
                  <span className="vf-kind" title={KIND_HELP[b.kind]}>
                    <KindIcon kind={b.kind} />
                  </span>
                  <select
                    value={b.kind}
                    aria-label="Band type"
                    onChange={(e) => {
                      const kind = e.target.value as BandKind;
                      const f: Partial<Band> = { kind };
                      if (kind === "band" && b.kind !== "band") Object.assign(f, b.kind === "low" ? { lo: ax?.lo ?? b.v, hi: b.v } : { lo: b.v, hi: ax ? Math.max(b.v, ax.max) : b.v });
                      if (kind !== "band" && b.kind === "band") f.v = kind === "low" ? Math.max(b.lo, b.hi) : Math.min(b.lo, b.hi);
                      update(b.id, f);
                      if (kind === "notch") land(b.id, f.v ?? b.v);
                    }}
                  >
                    {KINDS.map((t) => (
                      <option key={t} value={t}>
                        {KIND_LABEL[t]}
                      </option>
                    ))}
                  </select>
                  {(b.kind === "band" ? (["lo", "hi"] as const) : (["v"] as const)).map((f) => (
                    <input
                      key={`${f}${b[f]}`}
                      className="mono"
                      defaultValue={String(b[f])}
                      aria-label={f === "lo" ? "Low edge" : f === "hi" ? "High edge" : "Value"}
                      inputMode="decimal"
                      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                      onBlur={(e) => {
                        const v = parseV(e.target.value);
                        if (v === null) e.target.value = String(b[f]);
                        else update(b.id, { [f]: v });
                      }}
                    />
                  ))}
                  <span className="vf-btns">
                    <button className={b.on ? "on" : ""} onClick={(e) => (e.stopPropagation(), update(b.id, { on: !b.on }))} title="Band on or off">
                      {b.on ? "On" : "Off"}
                    </button>
                    <button className={b.solo ? "on" : ""} onClick={(e) => (e.stopPropagation(), setBands((bs) => bs.map((z) => ({ ...z, solo: z.id === b.id ? !b.solo : false }))))} title="Show only this band">
                      Solo
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setBands((bs) => bs.filter((z) => z.id !== b.id));
                        if (sel) setSelId(null);
                      }}
                      title="Remove the band"
                      aria-label="Remove the band"
                    >
                      ✕
                    </button>
                  </span>
                </div>
                <div className="vf-row">
                  <select
                    value={b.win ? "band" : "all"}
                    aria-label="Time window"
                    onChange={(e) => update(b.id, { win: e.target.value === "all" ? null : e.target.value === "sel" ? win : b.win })}
                  >
                    <option value="all">every day</option>
                    {b.win ? <option value="band">{winText(b.win)}</option> : null}
                    {win && !(b.win && b.win[0] === win[0] && b.win[1] === win[1]) ? <option value="sel">the selection: {winText(win)}</option> : null}
                  </select>
                  {seg || b.seg ? (
                    <label className="check small">
                      <input type="checkbox" checked={!!b.seg} onChange={(e) => update(b.id, { seg: e.target.checked ? (b.seg ?? seg) : null })} /> only {segText((b.seg ?? seg)!)}
                    </label>
                  ) : null}
                  <button className="primary vf-propose" disabled={!fresh || !m || !b.on} onClick={(e) => (e.stopPropagation(), propose(b))} title={m ? "Propose this band as a rule: set_null" : "This band matches no value"}>
                    Propose…
                  </button>
                </div>
                <div className="small muted vf-stat">
                  {m === null ? (
                    "…"
                  ) : (
                    <>
                      <b>{fmtNum(m)}</b> {m === 1 ? "value" : "values"} → NULL · on <b>{days}</b> {prof.grain}
                      {days === 1 ? "" : "s"}
                      {scope ? <span className={`vf-scope ${scope}`}>looks {scope}</span> : null}
                    </>
                  )}
                </div>
                {scope === "one-off" && !b.win ? <div className="vf-tip small">The matches bunch on {days === 1 ? `one ${prof.grain}` : `${days} ${prof.grain}s`}: drag across the strip to keep this band to the incident, so its rule can't catch genuine values later.</div> : null}
                {scope === "standing" && b.win && b.kind === "notch" ? <div className="vf-tip small">This value turns up all the time: a rule for every day fits better.</div> : null}
              </div>
            );
          })}
          {st ? (
            <div className="vf-effect">
              <h4>Effect of all bands</h4>
              <div className="vf-big">
                {fmtNum(total)}
                <small> values → NULL · {st.before.values ? ((total / st.before.values) * 100).toFixed(total / st.before.values < 0.01 ? 2 : 1) : 0} % of {column}</small>
              </div>
              <p className="muted small">Every row stays: set_null changes sums, averages and extremes, not row counts.</p>
              <div className="vf-together">
                <button className="primary" onClick={proposeTogether} disabled={!!togetherWhy} title={togetherWhy ?? "One proposal for the bands that are on: the notches as one rule on their values, the other bands a rule each, in one pull request"}>
                  Propose together…
                </button>
                <span className="muted small">{togetherWhy ?? `The ${group.length} bands that are on: one issue, ${nRules === 1 ? "one rule (the notches' values as a list)" : `${nRules} rules in one pull request`}.`}</span>
              </div>
              <table className="grid small vf-stats">
                <thead>
                  <tr>
                    <th />
                    <th className="num">before</th>
                    <th className="num">after</th>
                  </tr>
                </thead>
                <tbody>
                  {(["mean", "median", "p99", "min", "max"] as const).map((f) => (
                    <tr key={f}>
                      <td>{f}</td>
                      <td className="num">{fmtV(st.before[f])}</td>
                      <td className={`num${st.before[f] !== st.after[f] ? " vf-chg" : ""}`}>{fmtV(st.after[f])}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>nulls</td>
                    <td className="num">{fmtNum(st.rows - st.before.values)}</td>
                    <td className={`num${total ? " vf-chg" : ""}`}>{fmtNum(st.rows - st.after.values)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          ) : null}
          {selBand && P?.near.length && nearOf === selBand.id ? (
            <div className={`vf-near${fresh ? "" : " stale"}`} style={{ "--c": colorOf(selBand) } as React.CSSProperties}>
              <h4>Edges of band {selBand.id}</h4>
              {P.near.map((e, i) => (
                <div key={i}>
                  <div className="small muted">{edgeTitle(e)}</div>
                  {e.rows.length ? (
                    <table className="grid small">
                      <tbody>
                        {e.rows.map(([v, x], j) => (
                          <tr key={j} className={e.inside ? "in" : ""}>
                            <td className="num mono">{fmtV(v)}</td>
                            <td>{e.counts ? `${fmtNum(x)} rows` : fmtLocal(x, tz, "hour")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="small muted">none</div>
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
