// Cells far from usual, for Daily Counts: which days are count events, which cells get the spike or gap colour in
// the map look, and which boxes get a rim because such a cell is inside them. How many times usual a spike has to
// be is the reader's choice (the sliders), so everything that does not depend on it is worked out once per table,
// and a move of a slider only goes through the cells that can be a spike at all.

import { ROWS_TRACK, type CountEvent, type Counts } from "../api";

/** A cell (or a box around it) far from usual. */
export interface Odd {
  kind: "spike" | "gap";
  /** how far from usual, as a power of ten (1 = 10×); sets the rim's width and the list's order */
  strength: number;
}

/** The sliders' stops, about evenly spaced on a log scale. */
export const MULTIPLES = [1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100];
/** Where they start: the multiples of the backend's rules (RULES in counts.py). */
export const DAY_MULTIPLE = 10;
export const HOUR_MULTIPLE = 2.5;

/** The rest of the backend's hour rule: the grain carries counts only, so it is applied here. */
export const HOUR_RULE = { min_rows: 50, gap_baseline: 10 };
const WEEKS = 9; // as counts.py: the same slot within ±9 weeks, the cell itself included

/** Distance from usual in powers of ten, defined for empty cells and for cells where nothing is usual too. */
export const strengthOf = (n: number, usual: number) => Math.abs(Math.log10((n + 1) / (usual + 1)));

export function oddOf(n: number, usual: number, rule: { multiple: number; min_rows: number; gap_baseline: number }): Odd | null {
  if (n === 0) return usual >= rule.gap_baseline ? { kind: "gap", strength: strengthOf(n, usual) } : null;
  return n / Math.max(usual, 1) > rule.multiple && n >= rule.min_rows ? { kind: "spike", strength: strengthOf(n, usual) } : null;
}

export const stronger = (a: Odd | null | undefined, b: Odd | null | undefined): Odd | null => (!a ? (b ?? null) : !b || a.strength >= b.strength ? a : b);

/** A table's count events on its rows, as counts.py finds them, for any multiple: runs of days of one kind. */
export function rowEvents(c: Counts, multiple: number): CountEvent[] {
  const r = c.tracks[ROWS_TRACK];
  const out: CountEvent[] = [];
  if (!r) return out;
  const rule = { ...c.rule, multiple };
  for (let i = 0; i < r.n.length; i++) {
    const kind = oddOf(r.n[i], r.median[i], rule)?.kind;
    if (!kind) continue;
    const x = r.n[i] / Math.max(r.median[i], 1);
    const run = out[out.length - 1];
    if (run?.kind === kind && run.i1 === i - 1) {
      run.i1 = i;
      run.end = c.ends[i];
      run.cells++;
      run.n += r.n[i];
      run.median += r.median[i];
      run.multiple = Math.max(run.multiple, x);
    } else out.push({ track: ROWS_TRACK, kind, i0: i, i1: i, start: c.starts[i], end: c.ends[i], cells: 1, n: r.n[i], median: r.median[i], multiple: x });
  }
  return out;
}

const near = new Float64Array(2 * WEEKS + 1);
/** Median of the same slot on the same weekday within ±9 weeks; days that are not complete are left out. */
export function usualAt(n: ArrayLike<number>, slots: number, complete: Uint8Array, d: number, slot: number): number {
  let k = 0;
  for (let e = Math.max(d - 7 * WEEKS, d % 7); e <= d + 7 * WEEKS && e < complete.length; e += 7) {
    if (!complete[e]) continue;
    const v = n[e * slots + slot];
    let j = k++; // insertion sort: at most 19 values, tens of thousands of times
    for (; j > 0 && near[j - 1] > v; j--) near[j] = near[j - 1];
    near[j] = v;
  }
  const m = k >> 1;
  return !k ? 0 : k % 2 ? near[m] : (near[m - 1] + near[m]) / 2;
}

/** An hour that is a spike for some position of the slider. */
interface Candidate {
  at: number; // day · 24 + hour
  multiple: number;
  odd: Odd;
  /** per finer cell its own multiple (0: too few rows; the fullest cell: Infinity, it always counts); made when first needed */
  cells?: Float64Array;
}

export interface OddCells {
  /** the multiple the marks below are for */
  multiple: number;
  /** per day and hour */
  hours: Map<number, Odd>; // day · 24 + hour
  /** per cell of the grain: 0 ordinary, 1 spike, 2 gap */
  cells: Uint8Array;
  /** rows per day and hour */
  hourly: Float64Array;
  /** Marks the spikes for another multiple; returns the hours with a cell that changed. */
  mark: (multiple: number) => number[];
}

/**
 * The odd cells of a table's grain. Hours decide, by the hour rule: finer cells are too small for one of their
 * own. Within a spike hour the finer cells that are over the multiple themselves are marked (the fullest always
 * is), within a gap hour all of them. Every cell of a day without any rows, by the day rule, is marked too.
 * Only the gaps are marked at first; `mark` adds the spikes.
 */
export function oddCells(n: ArrayLike<number>, step: number, complete: Uint8Array, dayGap: (d: number) => boolean, hourExists: (d: number, h: number) => boolean): OddCells {
  const days = complete.length;
  const per = 60 / step;
  const slots = 24 * per;
  const hourly = new Float64Array(days * 24);
  for (let at = 0, i = 0; at < hourly.length; at++) for (let j = 0; j < per; j++) hourly[at] += n[i++];
  const hours = new Map<number, Odd>();
  const cells = new Uint8Array(days * slots);
  const spikes: Candidate[] = []; // most extreme first
  const rule = { ...HOUR_RULE, multiple: MULTIPLES[0] };
  for (let d = 0; d < days; d++) {
    if (!complete[d]) continue;
    if (dayGap(d)) cells.fill(2, d * slots, (d + 1) * slots);
    for (let h = 0; h < 24; h++) {
      const at = d * 24 + h;
      if (hourly[at] > 0 && hourly[at] < HOUR_RULE.min_rows) continue;
      const usual = usualAt(hourly, 24, complete, d, h);
      const odd = oddOf(hourly[at], usual, rule);
      if (odd?.kind === "spike") spikes.push({ at, multiple: hourly[at] / Math.max(usual, 1), odd });
      else if (odd && hourExists(d, h)) {
        // not the hour skipped when the clocks go forward
        hours.set(at, odd);
        cells.fill(2, at * per, (at + 1) * per);
      }
    }
  }
  spikes.sort((a, b) => b.multiple - a.multiple);
  const cellsOf = (s: Candidate): Float64Array => {
    if (s.cells) return s.cells;
    const own = (s.cells = new Float64Array(per));
    const from = s.at * per;
    const d = Math.floor(s.at / 24);
    let top = 0;
    for (let j = 0; j < per; j++) {
      const k = n[from + j];
      if (k > n[from + top]) top = j;
      if (k >= HOUR_RULE.min_rows / per) own[j] = k / Math.max(1, usualAt(n, slots, complete, d, (s.at % 24) * per + j));
    }
    own[top] = Infinity;
    return own;
  };
  const out: OddCells = {
    multiple: Infinity,
    hours,
    cells,
    hourly,
    mark: (multiple) => {
      const changed: number[] = [];
      const least = Math.min(multiple, out.multiple); // hours below both are unmarked before and after
      for (const s of spikes) {
        if (s.multiple <= least) break;
        const on = s.multiple > multiple;
        if (on) hours.set(s.at, s.odd);
        else hours.delete(s.at);
        const own = cellsOf(s);
        const from = s.at * per;
        let moved = false;
        for (let j = 0; j < per; j++) {
          const c = on && own[j] > multiple ? 1 : 0;
          if (cells[from + j] !== c) {
            cells[from + j] = c;
            moved = true;
          }
        }
        if (moved) changed.push(s.at);
      }
      out.multiple = multiple;
      return changed;
    },
  };
  return out;
}
