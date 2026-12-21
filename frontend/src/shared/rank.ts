// Ranking cells among many others, most of which share a few values (a table's 5-minute cells are mostly 0).

/** Rank of x among the values, 0…1 (ties share their middle rank; the lowest value is 0). */
export function ranker(values: ArrayLike<number>): (x: number) => number {
  const count = new Map<number, number>();
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    count.set(v, (count.get(v) ?? 0) + 1);
    n++;
  }
  const a = Float64Array.from(count.keys()).sort(); // distinct values
  const below = new Float64Array(a.length + 1); // how many values are below a[i]
  for (let i = 0; i < a.length; i++) below[i + 1] = below[i] + count.get(a[i])!;
  return (x: number) => {
    if (n < 2 || !Number.isFinite(x)) return 0.5;
    if (x <= a[0]) return 0;
    if (x >= a[a.length - 1]) return 1;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (a[m] < x) lo = m + 1;
      else hi = m;
    }
    if (a[lo] === x) return (below[lo] + below[lo + 1] - 1) / 2 / (n - 1);
    return (below[lo] - 1 + (x - a[lo - 1]) / (a[lo] - a[lo - 1])) / (n - 1);
  };
}

/**
 * A rank to colour by: pulled to the middle (0.5) while x is hardly off the median of the values, by ratio or by
 * counting noise, so that a table that is level doesn't spread its noise over the whole ramp. The pull is gone at
 * 3 Poisson standard deviations and about a quarter off. An empty cell keeps its rank, and so does every cell where
 * most are empty: nothing at all is not "about usual". Keeps the order of the ranks.
 */
export function calmRanker(values: ArrayLike<number>, rank: (x: number) => number): (x: number) => number {
  const sorted = Float64Array.from(values).filter(Number.isFinite).sort();
  const med = sorted.length ? sorted[sorted.length >> 1] : 0;
  const ramp = (x: number, from: number, to: number) => Math.max(0, Math.min(1, (x - from) / (to - from)));
  return (x) => {
    const u = rank(x);
    if (!med || !x) return u;
    const noise = Math.abs(x - med) / Math.sqrt(med + 1);
    const ratio = Math.abs(Math.log2((x + 1) / (med + 1)));
    const far = Math.min(ramp(noise, 1, 3), ramp(ratio, 0.05, 0.32));
    return 0.5 + (u - 0.5) * far;
  };
}
