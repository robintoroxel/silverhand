export const isoNoZ = (ms: number) => new Date(ms).toISOString().replace("Z", "");

export function fmtTime(ms: number, spanMs = 0): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (!spanMs) return `${date} ${time}:${pad(d.getUTCSeconds())}`;
  if (spanMs < 1000) return `${time}:${pad(d.getUTCSeconds())}.${String(d.getUTCMilliseconds()).padStart(3, "0")}`;
  if (spanMs < 60_000) return `${time}:${pad(d.getUTCSeconds())}`;
  if (spanMs < 86_400_000) return time === "00:00" ? date : time;
  return date;
}

export function fmtNum(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(2);
  if (a >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return Number(v.toPrecision(digits)).toString();
}

// Numbers with a long tail of decimals (36.596000000000004: what arithmetic leaves behind) are hard to read. On
// screen they are rounded, with a ≈ as they are stored otherwise; the full value belongs in the element's title.
const LONG = /-?\d+\.\d{7,}/g;
const LONG_SHAPE = /^-?9+\.(9{7,})$/;

/** A value or sentence with its long decimals rounded: "≈36.596". A shape in brackets says how many there are. */
export const brief = (text: string): string =>
  text
    .replace(/\(-?9+\.(9{7,})\)/g, (_, d: string) => `(${d.length} decimals)`)
    .replace(LONG, (x) => `≈${Number(Math.abs(Number(x)) < 0.001 ? Number(x).toPrecision(3) : Number(x).toFixed(3))}`);

/** How many decimals a number has, when they are too many to read; else 0. */
export const longDecimals = (v: string): number => (/^-?\d+\.\d{7,}$/.test(v) ? v.length - v.indexOf(".") - 1 : 0);

/** A value's shape (99.999999999999999), in words where it is a number with many decimals. */
export const shapeName = (shape: string): string => {
  const d = LONG_SHAPE.exec(shape)?.[1].length;
  return d ? `${shape.slice(0, shape.indexOf(".") + 2)}…, ${d} decimals` : shape;
};

export const fmtPct = (v: number | null | undefined, digits = 0) =>
  v === null || v === undefined || !Number.isFinite(v) ? "–" : `${(v * 100).toFixed(digits)}%`;

export function fmtDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 120) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = s / 60;
  if (m < 120) return `${m.toFixed(0)} min`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} d`;
}

/** "Nice" tick step for a time axis given ms per pixel. */
const STEPS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 2 * 3600e3, 3 * 3600e3,
  6 * 3600e3, 12 * 3600e3, 86400e3, 2 * 86400e3, 7 * 86400e3, 14 * 86400e3, 30 * 86400e3,
];
export function timeStep(msPerPx: number, minPx = 110): number {
  for (const s of STEPS) if (s / msPerPx >= minPx) return s;
  return STEPS[STEPS.length - 1];
}

export const slog = (v: number) => Math.sign(v) * Math.log1p(Math.abs(v));
export const unslog = (v: number) => Math.sign(v) * Math.expm1(Math.abs(v));

const formatters = new Map<string, Intl.DateTimeFormat>();
/** A date formatter, kept: making one costs far more than using it, and pages format thousands of dates. */
export function dateFormat(locale: string, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = locale + JSON.stringify(o);
  let f = formatters.get(k);
  if (!f) formatters.set(k, (f = new Intl.DateTimeFormat(locale, o)));
  return f;
}

/** A time in the reporting time zone, "Mon, 03/11/2026" or with the hour. */
export function fmtLocal(ms: number, tz: string, grain: "day" | "hour"): string {
  const o: Intl.DateTimeFormatOptions = { timeZone: tz, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" };
  if (grain === "hour") Object.assign(o, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return dateFormat("en-GB", o).format(new Date(ms));
}
