// The geometry of the spiral on the Duplicates page, after W. E. B. Du Bois's "City and rural population" (1900):
// every kind is a line, all at one scale; the small ones run straight, and the largest coils up where it would not fit.

type P = [number, number];

export const WIDTH = 400; // of the drawing, in its own units
export const LINE = 9; // how thick a line is
const PITCH = 15; // from one turn to the next
const INNER = 32; // room for the number in the middle
const OUTER = 112;
const LEAD = 112; // the straight piece from the last small kind into the coil
const STRAIGHT = 170; // no small kind is drawn longer
const LONGEST = LEAD + (Math.PI * (OUTER ** 2 - INNER ** 2)) / PITCH;
const TURN = 205; // where the last small kind meets the lead
const LABEL = 44; // the height of a label's two lines
const Q = Math.SQRT1_2;
const EAST: P = [1, 0];
const SE: P = [Q, Q];
const SW: P = [-Q, Q];

/** The largest kind must dwarf the next (bars compare better otherwise), and the smallest must stay long enough to see. */
export function coils(n: number[]): boolean {
  return n.length > 1 && n[0] >= 5 * n[1] && n[0] <= 300 * n[n.length - 1];
}

export interface Label {
  x: number;
  y: number;
  /** the text ends at x instead of starting there */
  end: boolean;
  /** a thin line from the label to its line, where it stands away from it */
  leader: [P, P] | null;
}

export interface Spiral {
  height: number;
  /** drawing units per row, the same for every line */
  scale: number;
  coil: { outline: string; line: string; cx: number; cy: number; r: number };
  small: { outline: string; label: Label }[];
}

const pts = (a: P[]) => a.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");

/** `n`: rows per kind, the largest first; only where coils(n). */
export function spiral(n: number[]): Spiral {
  const [big, ...small] = n;
  const k = small.length;
  const scale = Math.min(LONGEST / big, STRAIGHT / small[0]);
  // the turns of a coil fill a ring: its length is the ring's area over the pitch
  const R = Math.sqrt(((big * scale - LEAD) * PITCH) / Math.PI + INNER ** 2);

  // zigzag so that the last small kind always turns into the lead; too short a piece cannot take the sharp turn after EAST
  const dirs: P[] = small.map((_, i) => ((k - i) % 2 ? SE : SW));
  if (dirs[0] === SW || small[0] * scale > 14) dirs[0] = small[0] * scale > 14 ? EAST : SE;
  const steps = dirs.map((d, i): P => [d[0] * small[i] * scale, d[1] * small[i] * scale]);
  const top = 64 + Math.max(0, k - 2) * LABEL;
  const at: P[] = [[TURN - steps.reduce((a, s) => a + s[0], 0), top]];
  for (const s of steps) at.push([at[at.length - 1][0] + s[0], at[at.length - 1][1] + s[1]]);
  const J = at[k];
  // the lead runs down to the left and touches the circle there
  const C: P = [J[0] - LEAD * Q + R * Q, J[1] + LEAD * Q + R * Q];

  // both edges of a line at the joint where piece i starts: mitred, so that the middle of each line keeps its length
  const normals = [...dirs, SW].map((d): P => [-d[1], d[0]]);
  const joint = (i: number): P => {
    const b = normals[i];
    if (!i) return [(b[0] * LINE) / 2, (b[1] * LINE) / 2];
    const a = normals[i - 1];
    const f = LINE / 2 / (1 + a[0] * b[0] + a[1] * b[1]);
    return [(a[0] + b[0]) * f, (a[1] + b[1]) * f];
  };
  const edge = (p: P, o: P, side: 1 | -1): P => [p[0] + side * o[0], p[1] + side * o[1]];

  // going down to the left, minus the normal is the outer side of the coil's turn
  const o = joint(k);
  const outer: P[] = [edge(J, o, -1)];
  const inner: P[] = [edge(J, o, 1)];
  const line: P[] = [J];
  const turns = (R - INNER) / PITCH;
  const N = Math.max(2, Math.ceil(turns * 70));
  for (let i = 0; i <= N; i++) {
    const a = 1.25 * Math.PI - (i / N) * turns * 2 * Math.PI;
    const r = R - ((R - INNER) * i) / N;
    const on = (q: number): P => [C[0] + q * Math.cos(a), C[1] + q * Math.sin(a)];
    line.push(on(r));
    outer.push(on(r + LINE / 2));
    inner.push(on(r - LINE / 2));
  }
  if ((outer[1][0] - J[0]) * normals[k][0] + (outer[1][1] - J[1]) * normals[k][1] > 0) [outer[0], inner[0]] = [inner[0], outer[0]];

  // the first label stands above its line, the others below each other on the right
  let low = J[1] + 12;
  const right: number[] = [];
  for (let i = k - 1; i > 0; i--) {
    right[i] = Math.min(low, (at[i][1] + at[i + 1][1]) / 2 + 20);
    low = right[i] - LABEL;
  }
  const x = Math.max(...at.map((p) => p[0])) + 20;
  return {
    height: C[1] + R + 74,
    scale,
    coil: { outline: pts([...outer, ...inner.reverse()]), line: `M${pts(line).replace(/ /g, "L")}`, cx: C[0], cy: C[1], r: R },
    small: small.map((_, i) => {
      const [a, b] = [at[i], at[i + 1]];
      const mid: P = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const [p, q] = [joint(i), joint(i + 1)];
      return {
        outline: pts([edge(a, p, 1), edge(b, q, 1), edge(b, q, -1), edge(a, p, -1)]),
        label: i
          ? { x, y: right[i], end: false, leader: k > 2 ? [[x - 4, right[i] - 9], [mid[0] + LINE, mid[1]]] : null }
          : { x: k > 2 ? TURN : Math.min(a[0], 200), y: top - 28, end: k > 2, leader: null },
      };
    }),
  };
}

/** The largest round number of rows (1, 2 or 5, and tenfold) that is at most 70 units long. */
export function ruler(scale: number): number {
  const ten = 10 ** Math.floor(Math.log10(70 / scale));
  return Math.max(1, ([5, 2, 1].find((x) => x * ten * scale <= 70) ?? 1) * ten);
}
