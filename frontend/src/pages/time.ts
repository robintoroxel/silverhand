// Calendar arithmetic in the reporting time zone, without a date library.

const offFmt = new Map<string, Intl.DateTimeFormat>();
const keyFmt = new Map<string, Intl.DateTimeFormat>();

/** Offset of the zone at instant ms: local wall clock minus UTC, in ms. */
export function tzOffset(ms: number, tz: string): number {
  let f = offFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    offFmt.set(tz, f);
  }
  const p = f.formatToParts(new Date(ms));
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second")) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time. */
export function localToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const guess = Date.UTC(y, m, d, h, min);
  const off = tzOffset(guess, tz);
  const t = guess - off;
  const off2 = tzOffset(t, tz);
  return off2 === off ? t : guess - off2;
}

/** "YYYY-MM-DD HH" of an instant in the zone (hour cells). */
export function hourKey(ms: number, tz: string): string {
  let f = keyFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" });
    keyFmt.set(tz, f);
  }
  const p = f.formatToParts(new Date(ms));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}`;
}

/** hourKey of many instants in ascending order: the zone's offset is looked up once per run of up to a day
 * between whose ends it does not change, not once per hour. */
export function hourKeys(starts: number[], tz: string): string[] {
  const out: string[] = new Array(starts.length);
  const CHUNK = 24;
  for (let i = 0; i < starts.length; i += CHUNK) {
    const j = Math.min(starts.length, i + CHUNK) - 1;
    const off = tzOffset(starts[i], tz);
    const even = starts[j] - starts[i] <= 864e5 && tzOffset(starts[j], tz) === off;
    for (let k = i; k <= j; k++) out[k] = even ? new Date(starts[k] + off).toISOString().slice(0, 13).replace("T", " ") : hourKey(starts[k], tz);
  }
  return out;
}

export const pad2 = (n: number) => String(n).padStart(2, "0");
export const dayKey = (y: number, m: number, d: number) => `${y}-${pad2(m + 1)}-${pad2(d)}`;
export const parseDay = (k: string): [number, number, number] => {
  const [y, m, d] = k.split("-").map(Number);
  return [y, m - 1, d];
};
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** Monday = 0. */
export const weekday = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7;
export const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** Dates systems write when the real one is missing; any other far-off date may be real. */
const DEFAULT_DATES: [string, string][] = [
  ["1970-01-01", "Unix epoch"],
  ["1900-01-01", "common default date"],
  ["9999-12-31", "common default date"],
];
/** What a local day is known as, if it is such a date, there or in UTC (the epoch is 1969-12-31 west of Greenwich). */
export const defaultDate = (d: { key: string; start: number; end: number }): string | null =>
  DEFAULT_DATES.find(([k]) => k === d.key || (Date.parse(k) >= d.start && Date.parse(k) < d.end))?.[1] ?? null;

/** The key of the rows whose time is empty, where a day's key would be. */
export const NO_DATE = "no-date";

export function fmtDay(k: string): string {
  if (k === NO_DATE) return "No date";
  const [y, m, d] = parseDay(k);
  return `${WEEKDAYS[weekday(y, m, d)]} ${d} ${MONTHS[m]} ${y}`;
}

/** A day whose clock was changed: the first hour that is skipped or repeated, and by how much. */
export interface ClockChange {
  hour: number;
  /** ms the clock was moved by: over 0 forward (the hour does not exist), under 0 back (it happens twice) */
  by: number;
}

export function clockChange(key: string, tz: string): ClockChange | null {
  const [y, m, d] = parseDay(key);
  let a = localToUtc(y, m, d, 0, 0, tz);
  let b = localToUtc(y, m, d + 1, 0, 0, tz);
  const before = tzOffset(a, tz);
  const by = tzOffset(b, tz) - before;
  if (!by) return null;
  // the first minute with the new offset
  while (b - a > 60_000) {
    const mid = a + Math.floor((b - a) / 120_000) * 60_000;
    if (tzOffset(mid, tz) === before) a = mid;
    else b = mid;
  }
  // what the old clock would have shown then; when it goes back, the repeated stretch starts earlier by the change
  return { hour: new Date(b + before + Math.min(0, by)).getUTCHours(), by };
}

/** "+1 h" or "−1 h", for a mark. */
export const clockShort = ({ by }: ClockChange): string => {
  const min = Math.round(Math.abs(by) / 6e4);
  return `${by > 0 ? "+" : "−"}${min % 60 ? `${min} min` : `${min / 60} h`}`;
};
/** "Clock change: 02:00 does not exist …", for a tooltip or the panel. */
export const clockText = ({ hour, by }: ClockChange): string => {
  const min = Math.abs(by) / 60_000;
  const size = min === 60 ? "an hour" : `${min} minutes`;
  return by > 0 ? `Clocks went forward ${size}: ${pad2(hour)}:00 is skipped, so that hour has few or no rows.` : `Clocks went back ${size}: ${pad2(hour)}:00 happens twice, so that hour can have twice the rows.`;
};

export const fmtMult = (x: number) => (!Number.isFinite(x) ? "–" : x >= 10 ? `${Math.round(x)}×` : x >= 0.1 ? `${x.toFixed(x >= 1 ? 1 : 2)}×` : `${x.toFixed(3)}×`);
