// What a cell is compared with, the same on every diagram page and in the selection panel. One choice for all of
// them, carried in the URL (`ref`) from page to page:
//
// - earlier (the default, not in the URL): the same slot in the 6 weeks before, the next ones while there are fewer
//   than 3 (the scan's baseline);
// - prev (`ref=prev`): the same slot the day before: day-to-day change, for snapshot and versioned tables;
// - a picked window (`ref=start~end`): the average of the same slot of the day in that window (an hour against
//   that hour's average there, a day against the average day).
//
// Colours, ratios, spikes and gaps, the usual in tips and lists, and the contrast in the panel all follow it.

import { dateFormat } from "../format";
import type { Win } from "../links";

export type Ref = { kind: "earlier" } | { kind: "prev" } | { kind: "win"; win: Win };
export const EARLIER: Ref = { kind: "earlier" };
export const EARLIER_WEEKS = 6;
export const EARLIER_MIN = 3;

export function parseRef(v: string | null): Ref {
  if (v === "prev") return { kind: "prev" };
  const [a, b] = (v ?? "").split("~").map(Number);
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? { kind: "win", win: [a, b] } : EARLIER;
}
/** The reference as the URL has it; null for the default. */
export const fmtRef = (r: Ref): string | null => (r.kind === "prev" ? "prev" : r.kind === "win" ? `${Math.round(r.win[0])}~${Math.round(r.win[1])}` : null);
export const sameRef = (a: Ref, b: Ref) => fmtRef(a) === fmtRef(b);

/** The reference in a few words, for "usual" in a heading or a tip. */
export function refText(r: Ref, tz: string): string {
  if (r.kind === "earlier") return `the same slot in the ${EARLIER_WEEKS} weeks before`;
  if (r.kind === "prev") return "the day before";
  const d = (ms: number) => dateFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", year: "numeric" }).format(new Date(ms));
  const a = d(r.win[0]);
  const b = d(r.win[1] - 1);
  return `the average in ${a === b ? a : `${a} – ${b}`}`;
}
/** Short, for a column heading. */
export const refShort = (r: Ref) => (r.kind === "earlier" ? "earlier weeks" : r.kind === "prev" ? "day before" : "picked window");

/** The reference as POST /api/contrast takes it. */
export const refApi = (r: Ref): { ref: string; ref_win?: Win } => (r.kind === "win" ? { ref: "window", ref_win: r.win } : { ref: r.kind === "prev" ? "prev" : "earlier" });

const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Usual for the cells of a regular series: `per` cells a day, cell i at day ⌊i / per⌋, slot i % per of it. Cells
 * outside [lo, hi] or not `known` are not data (the edges of the data, partial days). `inWin` tells which cells lie in
 * a picked window. Returns, per cell, what is usual there and the values it was taken from (whose spread says how much
 * the slot varies by itself); null where nothing is usual (no earlier week, no day before, a slot the window lacks).
 */
export function usualSeries(
  n: ArrayLike<number>,
  per: number,
  ref: Ref,
  o: { lo?: number; hi?: number; known?: (i: number) => boolean; inWin?: (i: number) => boolean } = {},
): { usual: (i: number) => number | null; refs: (i: number) => number[] } {
  const lo = o.lo ?? 0;
  const hi = o.hi ?? n.length - 1;
  const ok = (i: number) => i >= lo && i <= hi && (!o.known || o.known(i));
  if (ref.kind === "prev") {
    const refs = (i: number) => (ok(i - per) ? [n[i - per]] : []);
    return { usual: (i) => (ok(i - per) ? n[i - per] : null), refs };
  }
  if (ref.kind === "win") {
    const sum = new Float64Array(per);
    const cnt = new Float64Array(per);
    for (let i = lo; i <= hi; i++)
      if (ok(i) && o.inWin?.(i)) {
        sum[i % per] += n[i];
        cnt[i % per]++;
      }
    const vals = (i: number) => {
      const out: number[] = [];
      for (let j = lo + ((((i - lo) % per) + per) % per); j <= hi; j += per) if (ok(j) && o.inWin?.(j)) out.push(n[j]);
      return out;
    };
    return { usual: (i) => (cnt[i % per] ? sum[i % per] / cnt[i % per] : null), refs: vals };
  }
  const week = 7 * per;
  const refs = (i: number) => {
    const take = (dir: 1 | -1) => {
      const out: number[] = [];
      for (let k = 1; k <= EARLIER_WEEKS; k++) if (ok(i + dir * k * week)) out.push(n[i + dir * k * week]);
      return out;
    };
    const past = take(-1);
    return past.length >= EARLIER_MIN ? past : take(1);
  };
  return {
    usual: (i) => {
      const r = refs(i);
      return r.length ? median(r) : null;
    },
    refs,
  };
}
