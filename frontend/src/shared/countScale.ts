// Colour scale and marker sizes for row-count cells.
// Cell value = log10(n / baseline), clamped to [-1.3, 2.0] (0.05× … 100×).

type RGB = [number, number, number];

const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;

/** (log10 multiple, colour) stops. 1× is nearly the background, so normal days recede. */
export const COUNT_STOPS: [number, string][] = [
  [-1.3, "#00e5ff"], // gap / near-empty
  [-1.0, "#1e88e5"], // 0.1×
  [-0.52, "#1f4a73"], // 0.3×
  [-0.3, "#283640"], // 0.5×
  [0.0, "#2b3035"], // 1×
  [0.3, "#3a3630"], // 2×
  [0.48, "#8a6a1e"], // 3×
  [1.0, "#ff9800"], // 10× spike threshold (day)
  [1.48, "#ff2a2a"], // 30×
  [2.0, "#ff6b6b"], // ≥ 100×
];
const STOPS = COUNT_STOPS.map(([v, h]) => [v, hex(h)] as [number, RGB]);
export const GAP_COLOR = hex("#00e5ff");

export function countColor(v: number): RGB {
  if (v <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) {
    const [v1, c1] = STOPS[i];
    if (v <= v1) {
      const [v0, c0] = STOPS[i - 1];
      const t = (v - v0) / (v1 - v0);
      return [c0[0] + (c1[0] - c0[0]) * t, c0[1] + (c1[1] - c0[1]) * t, c0[2] + (c1[2] - c0[2]) * t];
    }
  }
  return STOPS[STOPS.length - 1][1];
}

export const countCss = (v: number) => {
  const c = countColor(v);
  return `rgb(${c.map((x) => Math.round(x * 255)).join(",")})`;
};

/** Spike marker diameter: log-scaled, capped (≈5.5 px at 10×, 21 px at 100×, 40 px from 1000×). */
export function markerSize(multiple: number): number {
  const L = Math.min(3, Math.max(1, Math.log10(Math.max(multiple, 1e-9)))) - 1;
  return Math.sqrt(30 + 400 * L * L);
}

export const legendGradient = () => {
  const lo = COUNT_STOPS[0][0];
  const hi = COUNT_STOPS[COUNT_STOPS.length - 1][0];
  return `linear-gradient(90deg, ${COUNT_STOPS.map(([v, h]) => `${h} ${(((v - lo) / (hi - lo)) * 100).toFixed(1)}%`).join(", ")})`;
};
export const legendPos = (multiple: number) => {
  const lo = COUNT_STOPS[0][0];
  const hi = COUNT_STOPS[COUNT_STOPS.length - 1][0];
  return ((Math.log10(multiple) - lo) / (hi - lo)) * 100;
};
