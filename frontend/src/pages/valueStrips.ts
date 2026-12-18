// What a column on Value Shapes shows besides its river of shapes: strips on the same periods, stacked under its name.
// Numbers get bands, timestamps their profiles (hour, day of month, precision, lag), and every column its nulls and
// distinct values. Laid out, drawn and read here; the page only places them.

import type { Bands, ShapeColumn, ShapeProfile } from "../api";
import { fmtNum, fmtPct } from "../format";

export interface Strip {
  kind: "bands" | "hours" | "days" | "precision" | "lag" | "nulls" | "distinct";
  name: string;
  /** from the top of the column, px */
  y: number;
  h: number;
  bands?: Bands;
}

const GAP = 5;
const TRACK = "#15181d";
const HOT = "#ff5252";
const BAND = { outer: "#2f3945", inner: "#55657a", mid: "#dfe6ef" };
/** Precision, fine to coarse: the coarser a time, the less of it is known, the brighter it is … */
export const COARSE = ["#282e37", "#48515f", "#7d8a9c", "#b98a3c", "#ffd060"];
/** … where it is unusual for the column; the same stepped back where it is not */
const COARSE_QUIET = ["#20252c", "#2d343e", "#3d4653", "#443d31", "#574b33"];
const DISTINCT = "#31494e";
const NULLS = "#b4bfcc";
const UNIQUE = 0.95; // distinct / values, pooled: a column that hardly repeats a value within a period
const REPEATS = 0.02; // a period misses this share more of its distinct values than usual: it repeats them …
const REPEATS_EST = 0.1; // … where distinct values are estimates
const REPEATS_MIN = 3; // … and at least this many values
const FEW = 8; // a profile of fewer values than this says little: drawn dimmer
const MIN_VALUES = 10; // fewer values say nothing about repeats

/** A column whose values hardly ever repeat within a period (an id): its usual distinct share, else null. */
export function uniqueShare(c: ShapeColumn): number | null {
  const n = c.nonnull.reduce((a, b) => a + b, 0);
  const s = n ? c.distinct.reduce((a, b) => a + b, 0) / n : 0;
  return s >= UNIQUE ? s : null;
}

/** Values that repeat another in a period where they hardly ever do (a load written twice), per period. */
export function repeatsAt(c: ShapeColumn): Map<number, number> {
  const u = uniqueShare(c);
  const out = new Map<number, number>();
  if (u === null) return out;
  // the less strictly unique a column is, the more repeats are ordinary
  const ok = 1 - Math.max(c.distinct_exact ? REPEATS : REPEATS_EST, 4 * (1 - u));
  c.nonnull.forEach((n, i) => n >= MIN_VALUES && n - c.distinct[i] >= REPEATS_MIN && c.distinct[i] < ok * n && out.set(i, n - c.distinct[i]));
  return out;
}

/** The strips of a column, from `top` down, and where they end. */
export function layStrips(c: ShapeColumn, top: number): { strips: Strip[]; h: number } {
  const strips: Strip[] = [];
  let y = top;
  const add = (s: Omit<Strip, "y">) => {
    if (y) y += GAP;
    strips.push({ ...s, y });
    y += s.h;
  };
  if (c.bands) add({ kind: "bands", name: "values", h: 56, bands: c.bands });
  if (c.times) {
    if (c.times.hours) add({ kind: "hours", name: "hour of day", h: 48 });
    if (c.times.days) add({ kind: "days", name: "day of month", h: 62 });
    add({ kind: "precision", name: "precision", h: 16 });
    for (const l of c.times.lags) add({ kind: "lag", name: `after ${l.to}`, h: 44, bands: l });
  }
  // a river shows its nulls as gaps
  if (!c.shapes.length || c.bands) if (c.rows.some((n, i) => n > c.nonnull[i])) add({ kind: "nulls", name: "null", h: 12 });
  if (c.kind !== "boolean") add({ kind: "distinct", name: "distinct", h: 16 });
  return { strips, h: y };
}

const slog = (v: number) => Math.sign(v) * Math.log1p(Math.abs(v));
/** Where a value lies on the scale of its bands: 0 at the bottom, 1 at the top, beyond them outside it. */
function place(b: Bands, v: number): number {
  const f = b.log ? slog : (x: number) => x;
  return (f(v) - f(b.axis[0])) / (f(b.axis[1]) - f(b.axis[0]) || 1);
}

/** Seconds as a signed duration. */
export function fmtLag(s: number | null): string {
  if (s === null) return "–";
  const a = Math.abs(s);
  const r = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ""));
  const t = a < 120 ? `${r(a)} s` : a < 7200 ? `${r(a / 60)} min` : a < 172_800 ? `${r(a / 3600)} h` : a < 2 * 365 * 86_400 ? `${r(a / 86_400)} d` : `${r(a / (365.25 * 86_400))} y`;
  return s < 0 ? `−${t}` : t;
}
export const fmtBand = (s: Pick<Strip, "kind">, v: number | null) => (s.kind === "lag" ? fmtLag(v) : fmtNum(v));

/** Share → colour of a profile cell: slate, or amber where so much is unusual. */
function heat(t: number, odd: boolean): string {
  const a = [24, 28, 34];
  const b = odd ? [255, 208, 96] : [84, 97, 115];
  return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join()})`;
}

const PILE = 0.25; // a class needs this share of a period's values to be a pile-up at all
const ALIKE = 0.8; // another period is like it with this much of its share in the same class
const OFTEN = 0.02; // a pile-up that this share of the other periods has too is ordinary
const APART = { day: 21, week: 3, month: 1 }; // periods this close don't count: a fault of some weeks must not excuse itself
const oddCells = new WeakMap<number[][], Uint8Array[]>();
/**
 * The cells of a profile that are pile-ups the column hardly ever has at other times: 1 per class and period. A load
 * at 02:00 every night is ordinary, and so is a date that moves through the month with the days. `beside`: the classes
 * next to a cell excuse it too (the 31st, which half of the months lack, and hours when the clocks change).
 */
function pileUps(p: number[][], grain: ShapeProfile["grain"], beside: boolean): Uint8Array[] {
  let out = oddCells.get(p);
  if (out) return out;
  const tot = totals(p);
  const n = tot.length;
  const apart = APART[grain];
  const full = tot.map((t) => t >= MIN_VALUES);
  out = p.map((row, k) => {
    const near = beside ? p.slice(Math.max(0, k - 1), k + 2) : [row];
    return Uint8Array.from(row, (v, i) => {
      const s = v / (tot[i] || 1);
      if (!full[i] || s < PILE) return 0;
      let others = 0;
      let alike = 0;
      for (let j = 0; j < n; j++) {
        if (!full[j] || Math.abs(j - i) <= apart) continue;
        others++;
        if (near.some((r) => r[j] >= ALIKE * s * tot[j])) alike++;
      }
      return others && alike < OFTEN * others ? 1 : 0;
    });
  });
  oddCells.set(p, out);
  return out;
}
const CAP_MIN = 0.4;
const caps = new WeakMap<number[][], number>();
/** The share drawn brightest in a profile: four times the biggest pooled share, and no less than CAP_MIN, so that the
 * few values of a small table don't glow by chance. */
function capOf(p: number[][]): number {
  let c = caps.get(p);
  if (c === undefined) {
    const sums = p.map((r) => r.reduce((a, b) => a + b, 0));
    c = Math.min(1, Math.max(CAP_MIN, (4 * Math.max(...sums)) / Math.max(1, sums.reduce((a, b) => a + b, 0))));
    caps.set(p, c);
  }
  return c;
}
const tops = new WeakMap<number[], number>();
function topOf(d: number[]): number {
  let t = tops.get(d);
  if (t === undefined) {
    const s = d.filter((v) => v > 0).sort((a, b) => a - b);
    tops.set(d, (t = s.length ? s[Math.floor((s.length - 1) * 0.98)] : 1));
  }
  return t;
}

interface Place {
  x: (i: number) => number;
  i0: number;
  i1: number;
  grain: ShapeProfile["grain"];
  /** px a period is wide, as drawn */
  w: number;
  left: number;
  width: number;
}

/** Draw a strip; `y` is the top of its column. Clipped to the plot by the caller. */
export function drawStrip(ctx: CanvasRenderingContext2D, c: ShapeColumn, s: Strip, y: number, p: Place): void {
  const top = y + s.y;
  const each = (f: (i: number, x: number) => void) => {
    for (let i = p.i0; i < p.i1; i++) if (c.rows[i]) f(i, p.x(i));
  };
  ctx.fillStyle = TRACK;
  ctx.fillRect(p.left, top, p.width, s.h);
  if (s.bands) {
    const b = s.bands;
    const at = (v: number) => top + s.h * (1 - Math.max(0, Math.min(1, place(b, v))));
    const bar = (lo: number, hi: number, x: number) => ctx.fillRect(x, at(hi), p.w, Math.max(1, at(lo) - at(hi)));
    const [q5, q25, q50, q75, q95] = b.q;
    ctx.fillStyle = BAND.outer;
    each((i, x) => q5[i] !== null && bar(q5[i]!, q95[i]!, x));
    ctx.fillStyle = BAND.inner;
    each((i, x) => q25[i] !== null && bar(q25[i]!, q75[i]!, x));
    const zero = place(b, 0);
    if (s.kind === "lag" && zero > 0 && zero < 1) {
      ctx.fillStyle = "rgba(255,255,255,0.35)"; // at the same time: below it, the order is reversed
      ctx.fillRect(p.left, at(0), p.width, 1);
    }
    ctx.fillStyle = BAND.mid;
    each((i, x) => q50[i] !== null && ctx.fillRect(x, at(q50[i]!) - 1, p.w, 2));
    ctx.fillStyle = HOT;
    // a median off the scale, and for a lag (which has no lane) the values far outside its usual range
    each((i, x) => {
      if (q50[i] === null) return;
      const m = place(b, q50[i]!);
      if (m > 1) ctx.fillRect(x, top, p.w, 3);
      if (m < 0) ctx.fillRect(x, top + s.h - 3, p.w, 3);
    });
    if (s.kind === "lag") {
      const w = Math.max(3, p.w);
      const len = (n: number) => Math.min(s.h / 3, 3 + 2 * Math.log10(n));
      for (const [i, n] of b.above) if (i >= p.i0 && i < p.i1) ctx.fillRect(p.x(i), top, w, len(n));
      for (const [i, n] of b.below) if (i >= p.i0 && i < p.i1) ctx.fillRect(p.x(i), top + s.h - len(n), w, len(n));
    }
    return;
  }
  if (s.kind === "hours" || s.kind === "days") {
    const prof = s.kind === "hours" ? c.times!.hours! : c.times!.days!;
    const cap = capOf(prof);
    const rh = s.h / prof.length;
    const tot = totals(prof);
    const odd = pileUps(prof, p.grain, true);
    prof.forEach((row, k) => {
      each((i, x) => {
        if (!row[i]) return;
        ctx.fillStyle = heat(Math.sqrt(Math.min(1, row[i] / (tot[i] + FEW) / cap)), !!odd[k][i]);
        ctx.fillRect(x, top + k * rh, p.w, rh);
      });
    });
    return;
  }
  if (s.kind === "precision") {
    const prof = c.times!.precision;
    const tot = totals(prof);
    const odd = pileUps(prof, p.grain, false);
    each((i, x) => {
      let yy = top + s.h;
      prof.forEach((row, k) => {
        if (!row[i]) return;
        const h = (row[i] / tot[i]) * s.h;
        ctx.fillStyle = (odd[k][i] ? COARSE : COARSE_QUIET)[k];
        ctx.fillRect(x, yy - h, p.w, h);
        yy -= h;
      });
    });
    return;
  }
  if (s.kind === "nulls") {
    ctx.fillStyle = NULLS;
    each((i, x) => {
      const n = c.rows[i] - c.nonnull[i];
      if (n > 0) ctx.fillRect(x, top, p.w, Math.max(1, (n / c.rows[i]) * s.h));
    });
    return;
  }
  const unique = uniqueShare(c) !== null;
  const odd = unique ? repeatsAt(c) : null;
  const max = topOf(c.distinct);
  each((i, x) => {
    if (!c.nonnull[i]) return;
    const h = Math.max(1, Math.min(1, unique ? c.distinct[i] / c.nonnull[i] : c.distinct[i] / max) * s.h);
    if (odd?.has(i)) {
      ctx.fillStyle = HOT;
      ctx.fillRect(x, top, Math.max(3, p.w), s.h - h);
    }
    ctx.fillStyle = DISTINCT;
    ctx.fillRect(x, top + s.h - h, p.w, h);
  });
}

const sums = new WeakMap<number[][], number[]>();
/** Values per period of a profile. */
export function totals(p: number[][]): number[] {
  let t = sums.get(p);
  if (!t) sums.set(p, (t = p[0].map((_, i) => p.reduce((a, r) => a + r[i], 0))));
  return t;
}

/** The ends of a strip's scale, top and bottom, as written beside it. */
export function scaleOf(c: ShapeColumn, s: Strip): [string, string] | null {
  if (s.bands) return [fmtBand(s, s.bands.axis[1]), fmtBand(s, s.bands.axis[0])];
  if (s.kind === "hours") return ["0 h", "23 h"];
  if (s.kind === "days") return ["1st", "31st"];
  return null;
}

/** What a strip says about a period; with `f` (0 top … 1 bottom) also about the profile row under the pointer. */
export function readStrip(c: ShapeColumn, s: Strip, i: number, precisions: string[], f?: number): [string, string][] {
  const n = c.nonnull[i];
  if (s.bands) {
    const v = (k: number) => fmtBand(s, s.bands!.q[k][i]);
    const what = s.kind === "lag" ? `${s.name}: ` : "";
    const out: [string, string][] = [[`${what}median`, v(2)], ["middle 50 %", `${v(1)} … ${v(3)}`], ["middle 90 %", `${v(0)} … ${v(4)}`]];
    for (const [side, cells] of [["far below", s.bands.below], ["far above", s.bands.above]] as const) {
      const hit = cells.find((x) => x[0] === i);
      if (hit) out.push([`${side} the usual range`, `${fmtNum(hit[1])}, farthest ${fmtBand(s, hit[2])}`]);
    }
    return out;
  }
  if (s.kind === "hours" || s.kind === "days") {
    const prof = s.kind === "hours" ? c.times!.hours! : c.times!.days!;
    const tot = totals(prof)[i];
    if (!tot) return [];
    const top = prof.reduce((a, r, k) => (r[i] > prof[a][i] ? k : a), 0);
    const name = (k: number) => (s.kind === "hours" ? `${String(k).padStart(2, "0")}:00–${String(k).padStart(2, "0")}:59` : `day ${k + 1} of the month`);
    const say = (k: number) => `${fmtNum(prof[k][i])} (${fmtPct(prof[k][i] / tot, 1)})`;
    const out: [string, string][] = [];
    if (f !== undefined) {
      const k = Math.max(0, Math.min(prof.length - 1, Math.floor(f * prof.length)));
      if (k !== top) out.push([name(k), say(k)]);
    }
    return [...out, [`most: ${name(top)}`, say(top)]];
  }
  if (s.kind === "precision") {
    const tot = totals(c.times!.precision)[i];
    return c.times!.precision.flatMap((r, k): [string, string][] => (r[i] ? [[precisions[k], `${fmtNum(r[i])} (${fmtPct(r[i] / tot, 1)})`]] : []));
  }
  if (s.kind === "nulls") return [["null", `${fmtNum(c.rows[i] - n)} (${fmtPct((c.rows[i] - n) / Math.max(1, c.rows[i]), 1)})`]];
  return [["distinct values", `${c.distinct_exact ? "" : "≈"}${fmtNum(c.distinct[i])} of ${fmtNum(n)}`]];
}
