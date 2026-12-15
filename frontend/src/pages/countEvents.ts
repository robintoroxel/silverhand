// Cells far from usual, for the map look of Daily Counts: which cells get the spike or gap colour, which boxes
// get a rim because such a cell is inside them, and the list of events in the panel.

/** A cell (or a box around it) far from usual. */
export interface Odd {
  kind: "spike" | "gap";
  /** how far from usual, as a power of ten (1 = 10×); sets the rim's width and the list's order */
  strength: number;
}

/** The backend's hour rule (RULES["hour"] in counts.py): the grain carries counts only, so it is applied here. */
export const HOUR_RULE = { multiple: 2.5, min_rows: 50, gap_baseline: 10 };
const WEEKS = 9; // as counts.py: the same slot within ±9 weeks, the cell itself included

/** Distance from usual in powers of ten, defined for empty cells and for cells where nothing is usual too. */
export const strengthOf = (n: number, usual: number) => Math.abs(Math.log10((n + 1) / (usual + 1)));

export function oddOf(n: number, usual: number, rule = HOUR_RULE): Odd | null {
  if (n === 0) return usual >= rule.gap_baseline ? { kind: "gap", strength: strengthOf(n, usual) } : null;
  return n / Math.max(usual, 1) > rule.multiple && n >= rule.min_rows ? { kind: "spike", strength: strengthOf(n, usual) } : null;
}

export const stronger = (a: Odd | null | undefined, b: Odd | null | undefined): Odd | null => (!a ? (b ?? null) : !b || a.strength >= b.strength ? a : b);

function median(a: number[]): number {
  a.sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Median of the same slot on the same weekday within ±9 weeks; days that are not complete are left out. */
export function usualAt(n: ArrayLike<number>, slots: number, days: number, complete: (d: number) => boolean, d: number, slot: number): number {
  const a: number[] = [];
  for (let w = -WEEKS; w <= WEEKS; w++) {
    const e = d + 7 * w;
    if (e >= 0 && e < days && complete(e)) a.push(n[e * slots + slot]);
  }
  return a.length ? median(a) : 0;
}

export interface OddCells {
  /** per day and hour */
  hours: Map<number, Odd>; // day · 24 + hour
  /** per cell of the grain: 0 ordinary, 1 spike, 2 gap */
  cells: Uint8Array;
}

/**
 * The odd cells of a table's grain. Hours decide, by the hour rule: finer cells are too small for one of their
 * own. Within a spike hour the finer cells that are over the multiple themselves are marked (the fullest always
 * is), within a gap hour all of them. Every cell of a day without any rows, by the day rule, is marked too.
 */
export function oddCells(n: ArrayLike<number>, step: number, days: number, complete: (d: number) => boolean, dayGap: (d: number) => boolean, hourExists: (d: number, h: number) => boolean): OddCells {
  const per = 60 / step;
  const slots = 24 * per;
  const hourly = new Float64Array(days * 24);
  for (let i = 0; i < days * slots; i++) hourly[Math.floor(i / per)] += n[i];
  const hours = new Map<number, Odd>();
  const cells = new Uint8Array(days * slots);
  for (let d = 0; d < days; d++) {
    if (!complete(d)) continue;
    if (dayGap(d)) cells.fill(2, d * slots, (d + 1) * slots);
    for (let h = 0; h < 24; h++) {
      const at = d * 24 + h;
      if (hourly[at] > 0 && hourly[at] < HOUR_RULE.min_rows) continue;
      const o = oddOf(hourly[at], usualAt(hourly, 24, days, complete, d, h));
      if (!o || (o.kind === "gap" && !hourExists(d, h))) continue; // the hour skipped when the clocks go forward
      hours.set(at, o);
      const from = at * per;
      if (o.kind === "gap") {
        cells.fill(2, from, from + per);
        continue;
      }
      let top = 0;
      for (let j = 0; j < per; j++) {
        if (n[from + j] > n[from + top]) top = j;
        if (n[from + j] >= HOUR_RULE.min_rows / per && n[from + j] > HOUR_RULE.multiple * Math.max(1, usualAt(n, slots, days, complete, d, h * per + j))) cells[from + j] = 1;
      }
      cells[from + top] = 1;
    }
  }
  return { hours, cells };
}
