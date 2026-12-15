// Detail view of one scan finding at the bottom of the Anomalies page: what the test measured around the
// finding against what is usual there, the same window in earlier weeks, what the finding is made of, and
// example rows. Everything comes from GET /api/scan/findings/{id}/context.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type Anomaly, type FindingContext, type Relation } from "../api";
import { isStrong, RelatedFindings } from "./RelatedFindings";
import { brief, shapeName, fmtDuration, fmtNum, unslog } from "../format";
import { fmtSeverity, STATUS_LABEL, type Mark } from "../shared/findings";
import { fmtLocal } from "../format";
import type { Group } from "./groups";

// colours: the finding's own bins are yellow (a highlight, not a status); the rest of the data is blue; usual is grey
export const C_FIND = "#e0b341";
export const C_DATA = "#5aa2f0";
export const C_USUAL = "#8b909c";
export const C_GRID = "#2c2f37";
const C_RANGE = "#f07178";

const TEST_HELP: Record<string, string> = {
  rows: "Counts new rows per bin and compares each bin with the same weekday (and hour) in the previous six weeks.",
  duplicates: "Counts rows that exactly repeat another row of the same bin.",
  nulls: "Watches the share of rows where this column is empty.",
  extremes: "Counts values more than 3 IQR outside the column's usual quartiles.",
  level: "Watches the median of the column per bin; per entity it is measured against the other entities, so what moves all of them together cancels out.",
  spread: "Watches the interquartile range (the middle 50 % of values) per bin.",
  mix: "Watches the share of rows with this value among all rows of the column.",
  "new values": "Counts rows whose value was first seen within a day, after a two-week warm-up.",
  shape: "Counts values whose shape (A capitals, a lower case, 9 digits) the column rarely has: under 5 % of its values and seen on fewer than half of its days.",
  "key reuse": "The column was unique over the first 30 % of the data; counts rows that repeat an earlier key with different content.",
  "column order": "One time column came before the other in nearly every row; counts the rows where it does not.",
  rules: "A rule learned from the data (each value of one column goes with one value of another) held almost always; counts the rows that break it.",
  references: "Nearly every value of this column also appears in the other table's column; counts the rows whose value does not (or not yet).",
  sequence: "Within each group, the order of states follows a few usual steps; counts rows that take a step the data almost never takes.",
  "column swap": "Two numeric columns live in ranges that never overlap; counts rows where each value sits in the other column's range.",
  "time precision": "Watches the share of timestamps with a given precision (whole seconds, minutes, hours, midnight).",
  digits: "Watches the share of numbers with a given number of decimals or trailing zeros.",
  "pile-up": "Watches the share of rows that take one single value (or text length) the column usually spreads out.",
  "distinct values": "Watches how many different values the column has per bin, as a share of its rows.",
  "clock shift": "Watches the hour of day the rows of one category arrive at, against all rows, per day.",
  relation: "Watches how closely two numeric columns follow each other per day (correlation of their signed logs).",
};

interface Props {
  mark: Mark;
  tz: string;
  /** show it on the page it fits (Daily Counts, Value Shapes); absent when it fits neither */
  /** The pages that show this finding, best first. */
  open: { label: string; go: () => void }[];
  /** dismiss as ordinary (with an optional reason), or withdraw the dismissal */
  onDismiss: (dismissed: boolean, comment?: string) => void;
  onClose: () => void;
  /** the recorded anomaly this finding has become (attached, or same table and overlapping time) */
  linked: Anomaly | null;
  onOpenAnomaly: (id: string) => void;
  /** promote: the propose dialog, seeded from the finding */
  onPropose: () => void;
  /** the automatic group it is in (same table, same window), if any */
  group: Group | null;
  onOpenGroup: (key: string) => void;
  /** take it out of its group (true) or put it back */
  onSolo: (on: boolean) => void;
  /** chart view from the URL (null: the finding's default) */
  view: string | null;
  onView: (v: string | null) => void;
  /** every finding of the scan (for related findings, the lane and recurrences) */
  marks: Mark[];
  anomalies: Anomaly[];
  onPick: (f: F) => void;
  onLink: (ids: string[], anomalyId: string | null) => void;
}

export function FindingDetail({ mark, tz, open, onDismiss, onClose, linked, onOpenAnomaly, onPropose, group, onOpenGroup, onSolo, view, onView, marks, anomalies, onPick, onLink }: Props) {
  const [dismissing, setDismissing] = useState<string | null>(null); // the reason being typed
  useEffect(() => setDismissing(null), [mark.f.id]);
  const [relations, setRelations] = useState<{ id: string; relations: Relation[] } | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    setChecked(new Set());
    api
      .related(mark.f.id)
      .then((r) => live && setRelations(r))
      .catch(() => live && setRelations({ id: mark.f.id, relations: [] }));
    return () => {
      live = false;
    };
  }, [mark.f.id]);
  const rels = relations && relations.id === mark.f.id ? relations.relations : null;
  const strong = useMemo(() => new Set((rels ?? []).filter(isStrong).map((r) => r.id)), [rels]);
  const others = useMemo(() => marks.filter((m) => m.f.table === mark.f.table && m.f.id !== mark.f.id && m.status !== "dismissed"), [marks, mark.f.table, mark.f.id]);
  const attachedTo = mark.f.anomaly_id ? anomalies.find((a) => a.anomaly_id === mark.f.anomaly_id) : null;
  const sortedAnomalies = [...anomalies].sort((a, b) => Number(b.table_name === mark.f.table) - Number(a.table_name === mark.f.table) || b.created_at.localeCompare(a.created_at));
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };
    navigator.clipboard?.writeText(window.location.href).then(done, () => window.prompt("Link to this finding:", window.location.href));
  };
  const f = mark.f;
  const [ctx, setCtx] = useState<FindingContext | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setErr(null);
    api
      .findingContext(f.id)
      .then((c) => live && setCtx(c))
      .catch((e) => live && setErr(String(e.message ?? e)));
    return () => {
      live = false;
    };
  }, [f.id]);
  const loaded = ctx && ctx.id === f.id ? ctx : null;
  const scope = [f.table, f.column, f.entities ? (f.entities.length === 1 ? `${f.entity_column} = ${f.entities[0]}` : `${f.entities.length} ${f.entity_column} values`) : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="detail finding-detail">
      <div className="detail-head">
        <i className="status-dot" style={{ background: mark.color }} title={STATUS_LABEL[mark.status]} />
        <b className="fd-sev">{fmtSeverity(f.severity)}</b>
        <b>{f.test_label}</b>
        <span className="mono small">{scope}</span>
        <span className="muted small">
          {fmtLocal(f.start, tz, f.grain)}
          {f.bins > 1 ? ` → ${fmtLocal(f.end - 1, tz, f.grain)}` : ""} · {fmtDuration(f.end - f.start)}
        </span>
        <span className={`badge s-${mark.status}`}>{STATUS_LABEL[mark.status]}</span>
        {linked ? (
          <span className="small attach">
            {attachedTo ? "attached to" : "overlaps"}{" "}
            <button className="link" onClick={() => onOpenAnomaly(linked.anomaly_id)} title="Open the recorded anomaly">
              “{linked.title}”
            </button>
            {attachedTo ? (
              <>
                {" · "}
                <button className="link" onClick={() => onLink([mark.f.id], null)} title="Detach this finding from the anomaly">
                  detach
                </button>
              </>
            ) : null}
          </span>
        ) : group ? (
          <span className="small attach">
            <button className="link" onClick={() => onOpenGroup(group.key)} title="The findings on this table over the same window, shown together">
              one of {group.members.length} in the same window
            </button>
            {" · "}
            <button className="link" onClick={() => onSolo(true)} title="Take it out of the group: listed on its own (kept across reruns)">
              take out
            </button>
          </span>
        ) : mark.f.solo && !linked ? (
          <span className="small muted attach">
            taken out of its group ·{" "}
            <button className="link" onClick={() => onSolo(false)}>
              put back
            </button>
          </span>
        ) : null}
        {!linked && mark.f.dismissal ? (
          <span className="small muted" title="A recorded decision, kept across reruns">
            dismissed by {mark.f.dismissal.by}
            {mark.f.dismissal.at ? `, ${new Date(mark.f.dismissal.at * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}` : ""}
            {mark.f.dismissal.comment ? ` · “${mark.f.dismissal.comment}”` : ""}
          </span>
        ) : null}
        <span className="spacer" />
        <div className="detail-actions">
          {dismissing !== null ? (
            <form
              className="dismiss-form"
              onSubmit={(e) => {
                e.preventDefault();
                onDismiss(true, dismissing.trim());
                setDismissing(null);
              }}
            >
              <input autoFocus placeholder="why is it ordinary? (optional)" value={dismissing} onChange={(e) => setDismissing(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setDismissing(null))} />
              <button type="submit">Dismiss</button>
              <button type="button" className="link" onClick={() => setDismissing(null)}>
                cancel
              </button>
            </form>
          ) : mark.status === "open" ? (
            <button onClick={() => setDismissing("")} title="Judge it ordinary: recorded with your reason, kept across reruns, hidden from the open list">
              Dismiss…
            </button>
          ) : mark.status === "dismissed" ? (
            <button onClick={() => onDismiss(false)} title="Withdraw the dismissal: the finding is open again">
              Reopen
            </button>
          ) : null}
          {!linked && dismissing === null ? (
            <button className="primary" onClick={onPropose} title="Record it as an anomaly: the predicate is the finding's">
              Propose as anomaly…
            </button>
          ) : null}
          {attachedTo || dismissing !== null ? null : anomalies.length ? (
            <select
              value=""
              onChange={(e) => e.target.value && onLink([mark.f.id, ...checked], e.target.value)}
              title="Attach this finding (and the related ones you ticked) to a recorded anomaly: your grouping, kept across reruns"
            >
              <option value="">{checked.size ? `Attach this + ${checked.size} ticked to…` : "Attach to anomaly…"}</option>
              {sortedAnomalies.map((a) => (
                <option key={a.anomaly_id} value={a.anomaly_id}>
                  {a.title} ({a.table_name}, {a.status === "rejected" ? "dismissed: rejected after review" : a.status})
                </option>
              ))}
            </select>
          ) : null}
          <button onClick={copy} title="Copy a link that opens this finding (and this chart view)">
            {copied ? "Copied ✓" : "Copy link"}
          </button>
          {open.map((o) => (
            <button key={o.label} onClick={o.go} title={`Show this finding's day on ${o.label}`}>
              {o.label} ↗
            </button>
          ))}
          <button onClick={onClose} title="Close (Esc)">
            ×
          </button>
        </div>
      </div>
      <div className="fd-summary">
        <span title={f.text}>{brief(f.text)}</span>
        {loaded ? <Counts ctx={loaded} f={f} /> : null}
        <span className="muted small">{TEST_HELP[f.test]}</span>
        {f.also.length ? (
          <span className="small">
            also flagged:{" "}
            {f.also.map((a) => (
              <span key={a.test} className="chip plain" title={a.text}>
                {a.test} {fmtSeverity(a.severity)}
              </span>
            ))}
          </span>
        ) : null}
      </div>
      {err ? <p className="err fd-pad">Could not load the context: {err}</p> : null}
      {!loaded && !err ? <p className="muted fd-pad">Loading the data around this finding…</p> : null}
      {loaded ? (
        <div className="detail-body fd-body">
          <section>
            <TimeChart ctx={loaded} f={f} tz={tz} urlView={view} onView={onView} others={others} strong={strong} onPick={onPick} />
            <HistoryChart ctx={loaded} f={f} tz={tz} />
            <Examples ctx={loaded} />
          </section>
          <section>
            <RelatedFindings f={f} tz={tz} relations={rels} marks={marks} onPick={onPick} checked={checked} setChecked={setChecked} />
            <WeeksChart ctx={loaded} tz={tz} f={f} />
            <Breakdown ctx={loaded} tz={tz} f={f} />
          </section>
        </div>
      ) : null}
    </div>
  );
}

export type F = Mark["f"];

// ------------------------------------------------------------------ helpers
export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export const fin = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);

function niceStep(span: number, n: number): number {
  const raw = span / Math.max(n, 1);
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
}

function linTicks(lo: number, hi: number, n = 4): number[] {
  if (!(hi > lo)) return [lo];
  const s = niceStep(hi - lo, n);
  const out = [];
  for (let v = Math.ceil(lo / s) * s; v <= hi + s * 1e-9; v += s) out.push(Math.abs(v) < s * 1e-9 ? 0 : v);
  return out;
}

/** "Log around the usual": distance from the usual level c in units of the usual spread u, on a log scale.
 * The context's normal wiggle keeps about one unit of height while a jump of 10,000 spreads takes ~9. A plain
 * log axis measures from zero: it helps counts near zero but flattens a level like 1,013 hPa ± 3. */
const symlog = (c: number, u: number) => (v: number) => Math.sign(v - c) * Math.log1p(Math.abs(v - c) / u);

/** Ticks for that axis: round numbers, coarse ones first (they span the range), finer ones near the usual
 * level where they fit, at least `gap` px apart. */
function symlogTicks(c: number, u: number, lo: number, hi: number, py: (v: number) => number, gap = 22): number[] {
  const maxAbs = Math.max(Math.abs(lo), Math.abs(hi), u);
  const cands: { v: number; g: number }[] = [];
  for (let k = Math.ceil(Math.log10(maxAbs)) + 1; k >= Math.floor(Math.log10(u)) - 1; k--)
    for (const m of [5, 2, 1]) {
      const g = m * Math.pow(10, k);
      for (const v of [Math.floor(c / g) * g, Math.ceil(c / g) * g, Math.floor(c / g) * g - g, Math.ceil(c / g) * g + g, g, -g, 0])
        if (v >= lo && v <= hi) cands.push({ v: Number(v.toPrecision(12)), g });
    }
  cands.sort((p, q) => q.g - p.g || Math.abs(p.v - c) - Math.abs(q.v - c));
  const kept: number[] = [];
  for (const { v } of cands) if (kept.every((k) => Math.abs(py(k) - py(v)) >= gap)) kept.push(v);
  return kept.sort((p, q) => p - q);
}

export const median = (a: (number | null | undefined)[]) => {
  const v = a.filter(fin).sort((p, q) => p - q);
  return v.length ? v[Math.floor(v.length / 2)] : NaN;
};

export const fmtCount = (v: number) => (Math.abs(v) >= 10_000 ? fmtCompact(v) : Math.round(v).toLocaleString("en-US"));

/** Axis and label numbers: 12K, 3.5M, 2B rather than exponents. */
export function fmtCompact(v: number): string {
  const a = Math.abs(v);
  for (const [d, u] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) if (a >= d * 10 || (a >= d && u !== "K")) return `${Number((v / d).toPrecision(3))}${u}`;
  return fmtNum(v);
}

/** A cell of the example rows: integers as they are (ids), other numbers to 6 significant digits. */
const fmtCell = (v: number) => (Number.isInteger(v) ? String(v) : Number(v.toPrecision(6)).toString());
function fmtShare(v: number): string {
  const p = v * 100;
  if (p === 0) return "0%";
  if (Math.abs(p) >= 10) return `${p.toFixed(0)}%`;
  if (Math.abs(p) >= 1) return `${p.toFixed(1)}%`;
  return `${Number(p.toPrecision(2))}%`;
}
export const fmtUnit = (unit: string) => (v: number | null | undefined) => (!fin(v) ? "–" : unit === "rows" ? fmtCount(v) : unit === "share" ? fmtShare(v) : fmtCompact(v));

/** SVG path through defined points; a gap breaks the line. */
export function linePath(xs: number[], ys: (number | null)[]): string {
  let d = "";
  let pen = false;
  for (let i = 0; i < xs.length; i++) {
    const y = ys[i];
    if (!fin(y)) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${xs[i].toFixed(1)},${y.toFixed(1)}`;
    pen = true;
  }
  return d;
}

export function timeTicks(t0: number, t1: number, W: number, tz: string, grain: string): { t: number; label: string }[] {
  const days = (t1 - t0) / 86_400_000;
  const stepDays = [1, 2, 7, 14, 28, 56, 91].find((s) => (days / s) * 70 <= W) ?? 182;
  const hourly = grain === "hour" && days <= 3;
  const step = hourly ? 6 * 3_600_000 : stepDays * 86_400_000;
  const fmt = new Intl.DateTimeFormat("en-GB", hourly ? { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : { timeZone: tz, day: "2-digit", month: "short" });
  const out = [];
  // align to local midnight (approx.: tz offset of the first tick)
  const off = tzOffset(t0, tz);
  let t = Math.ceil((t0 + off) / step) * step - off;
  if (stepDays === 7 || stepDays === 14) {
    // weekly ticks on Mondays
    while (new Date(t + off).getUTCDay() !== 1) t += 86_400_000;
  }
  for (; t <= t1; t += step) out.push({ t, label: fmt.format(new Date(t)) });
  return out;
}

function tzOffset(ms: number, tz: string): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms));
  const g = (k: string) => Number(p.find((x) => x.type === k)?.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - Math.floor(ms / 60_000) * 60_000;
}

export function Legend({ items }: { items: { color: string; label: string; kind: "line" | "band" | "dot" }[] }) {
  return (
    <span className="fd-legend">
      {items.map((it) => (
        <span key={it.label}>
          <i className={`sw ${it.kind}`} style={{ background: it.kind === "band" ? `${it.color}40` : it.color, borderColor: it.color }} />
          {it.label}
        </span>
      ))}
    </span>
  );
}

// ------------------------------------------------------------------ the context timeline
// One number per bin (the one the test watches) against its usual range. Two views: "vs usual" plots the
// distance from the usual value in units of the usual range, so the band is a flat strip and only one line
// moves; "absolute" plots the number itself. An overview of the whole context sits above a zoom on the
// finding, so a one-hour finding is not a one-pixel sliver; both time axes stay linear.
export const M = { l: 58, r: 12, t: 10, b: 22 };
const H_MAIN = 210;
const H_OVER = 46;
const FAR = 3; // dots: bins more than 3 usual ranges away from the usual value

type View = "vs" | "abs" | "values";

interface Prep {
  tm: number[]; // bin centres
  v: (number | null)[]; // the watched number
  c: (number | null)[]; // its usual value
  lo: (number | null)[]; // usual 10–90 % range
  hi: (number | null)[];
  z: (number | null)[]; // distance from usual in usual ranges: ±1 is the edge of the band
  unit: "rows" | "share" | "value";
  label: string;
}

export function prepare(ctx: FindingContext, f: F): Prep {
  const s = ctx.series;
  const d = ctx.dev ?? s;
  const unit: Prep["unit"] = s && !ctx.dev ? s.unit : "value";
  const label = ctx.dev ? `${ctx.dev.label} of ${f.column}` : metricName(f);
  const n = ctx.t.length;
  const tm = ctx.t.map((t, i) => (t + ctx.t_end[i]) / 2);
  const v = d?.value ?? new Array(n).fill(null);
  const c = d?.usual ?? new Array(n).fill(null);
  const lo = d?.lo ?? new Array(n).fill(null);
  const hi = d?.hi ?? new Array(n).fill(null);
  // a band of zero width (a share that is always 0) would make every move infinite: floor the half-width
  const hws: number[] = [];
  for (let i = 0; i < n; i++) if (fin(c[i]) && fin(lo[i]) && fin(hi[i])) hws.push((hi[i] as number) - (lo[i] as number));
  let floor = median(hws.filter((w) => w > 0)) / 2 / 4;
  if (!(floor > 0)) {
    if (unit === "share") floor = 1 / Math.max(1, median(s?.n ?? []) || 1);
    else if (unit === "rows") floor = 1;
    else floor = Math.max(Math.abs(median(c)) * 0.01, 1e-9);
  }
  if (unit === "rows") floor = Math.max(floor, 1);
  const z = v.map((x, i) => {
    const ci = c[i];
    if (!fin(x) || !fin(ci)) return null;
    const up = fin(hi[i]) ? (hi[i] as number) - ci : 0;
    const dn = fin(lo[i]) ? ci - (lo[i] as number) : 0;
    return x >= ci ? (x - ci) / Math.max(up, floor) : -(ci - x) / Math.max(dn, floor);
  });
  return { tm, v, c, lo, hi, z, unit, label };
}

/** Stepped band: one flat segment per bin, since the range is set per bin, not interpolated between bins. */
export function stepBand(x0: number[], x1: number[], lo: (number | null)[], hi: (number | null)[]): string {
  let d = "";
  let i = 0;
  const n = x0.length;
  while (i < n) {
    if (!fin(lo[i]) || !fin(hi[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && fin(lo[j]) && fin(hi[j])) j++;
    const top: string[] = [];
    const bot: string[] = [];
    for (let k = i; k < j; k++) {
      top.push(`${x0[k].toFixed(1)},${(hi[k] as number).toFixed(1)}`, `${x1[k].toFixed(1)},${(hi[k] as number).toFixed(1)}`);
      bot.push(`${x0[k].toFixed(1)},${(lo[k] as number).toFixed(1)}`, `${x1[k].toFixed(1)},${(lo[k] as number).toFixed(1)}`);
    }
    d += `M${top.join("L")}L${bot.reverse().join("L")}Z`;
    i = j;
  }
  return d;
}

export const fmtZ = (v: number) => (v === 0 ? "usual" : `${v > 0 ? "+" : "−"}${fmtCompact(Math.abs(v))}`);

function TimeChart({ ctx, f, tz, urlView, onView, others, strong, onPick }: { ctx: FindingContext; f: F; tz: string; urlView: string | null; onView: (v: string | null) => void; others: Mark[]; strong: Set<string>; onPick: (f: F) => void }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const p = useMemo(() => prepare(ctx, f), [ctx, f]);
  // "vs usual" needs a usual range with some width: a number that is usually exactly 0 (new values,
  // duplicates, a column that is never null) has none, and its distance in "ranges" would mean nothing
  const defView: View = useMemo(() => (median(p.lo.map((l, i) => (fin(l) && fin(p.hi[i]) ? (p.hi[i] as number) - l : null))) > 0 ? "vs" : "abs"), [p]);
  // the view lives in the URL when it differs from the finding's default, so a shared link shows the same chart
  const view: View = urlView === "vs" || urlView === "abs" || (urlView === "values" && ctx.fan) ? (urlView as View) : defView;
  const setView = (v: View) => onView(v === defView ? null : v);
  const n = ctx.t.length;
  const full: [number, number] = [ctx.t[0], ctx.t_end[n - 1]];

  // the zoom: the finding and as much again on each side (at least 12 bins); no overview when that is most of it
  const defZoom = useMemo((): [number, number] => {
    const pad = Math.max(f.end - f.start, 12 * ctx.bin_ms);
    return [Math.max(full[0], f.start - pad), Math.min(full[1], f.end + pad)];
  }, [ctx, f]); // eslint-disable-line react-hooks/exhaustive-deps
  const [zoom, setZoom] = useState(defZoom);
  useEffect(() => setZoom(defZoom), [defZoom]);
  const overview = (defZoom[1] - defZoom[0]) / (full[1] - full[0]) < 0.7;

  // the usual level and spread of the absolute number: what its log axis centres on
  const [center, spread] = useMemo(() => {
    let c = median(p.c);
    let w = median(p.lo.map((l, i) => (fin(l) && fin(p.hi[i]) ? (p.hi[i] as number) - l : null)));
    if (!fin(c)) c = median(p.v);
    if (!fin(c)) c = 0;
    if (!(w > 0)) w = median(p.v.map((x) => (fin(x) ? Math.abs(x - c) : null))) * 2;
    if (!(w > 0)) w = Math.max(Math.abs(c) * 0.02, 1e-6);
    if (p.unit === "rows") w = Math.max(w, 2);
    return [c, w / 2];
  }, [p]);

  const isValues = view === "values" && !!ctx.fan;
  const [aCenter, aSpread] = useMemo((): [number, number] => {
    if (!ctx.fan) return [center, spread];
    const c = median(ctx.fan.p50 ?? []);
    const w = median((ctx.fan.p25 ?? []).map((v, i) => (fin(v) && fin(ctx.fan?.p75?.[i]) ? (ctx.fan?.p75?.[i] as number) - v : null)));
    return [fin(c) ? c : 0, w > 0 ? w / 2 : Math.max(Math.abs(c) * 0.01, 1e-6)];
  }, [ctx, center, spread]);
  const vis = (i: number) => ctx.t_end[i] > zoom[0] && ctx.t[i] < zoom[1];
  const autoLog = useMemo(() => {
    const idx = [...Array(n).keys()].filter(vis);
    if (view === "vs") return Math.max(0, ...idx.map((i) => Math.abs(p.z[i] ?? 0))) > 8;
    if (isValues) {
      const ks = f.test === "extremes" ? ["lo", "hi", "p05", "p95"] : ["p05", "p95"];
      return Math.max(0, ...idx.flatMap((i) => ks.map((k) => ctx.fan?.[k]?.[i])).filter(fin).map((x) => Math.abs(x - aCenter))) / aSpread > 40;
    }
    if (p.unit === "share") return false;
    return Math.max(0, ...idx.map((i) => p.v[i]).filter(fin).map((x) => Math.abs(x - center))) / spread > 40;
  }, [view, zoom, p, center, spread, isValues, aCenter, aSpread]); // eslint-disable-line react-hooks/exhaustive-deps
  const [logY, setLogY] = useState(autoLog);
  useEffect(() => setLogY(autoLog), [autoLog]);

  const legend: { color: string; label: string; kind: "line" | "band" | "dot" }[] = [
    { color: C_DATA, label: view === "vs" ? `${p.label}, distance from usual` : p.label, kind: "line" },
    {
      color: C_USUAL,
      label: p.unit === "share" ? "usual range for that many rows (10–90 %)" : ctx.dev?.label.includes("other") ? "usual range given the other entities (10–90 %)" : "usual range: same slot in earlier weeks (10–90 %)",
      kind: "band",
    },
    { color: C_FIND, label: `in the finding, more than ${FAR}× the usual range away`, kind: "dot" },
    { color: C_FIND, label: "finding", kind: "band" },
  ];
  if (isValues) {
    const peers = !!ctx.fan?.peer_p50;
    legend.splice(
      0,
      3,
      { color: C_DATA, label: `median of ${f.column}${f.entities ? (f.entities.length === 1 ? ` (${f.entities[0]})` : " (flagged)") : ""}`, kind: "line" },
      { color: C_DATA, label: f.test === "extremes" ? "middle 50 % · 90 % of values · min and max" : "middle 50 % · 90 % of values", kind: "band" },
      { color: C_USUAL, label: peers ? "other entities' medians (middle 50 %)" : "usual middle 50 % (same slot, earlier weeks)", kind: "band" },
      ...(f.test === "extremes" ? [{ color: C_RANGE, label: "edge of the usual range", kind: "line" as const }] : []),
    );
  }

  const common = { ctx, f, p, view: isValues ? ("values" as View) : view === "values" ? ("abs" as View) : view, logY, center: isValues ? aCenter : center, spread: isValues ? aSpread : spread };
  return (
    <div className="fd-chart" ref={ref}>
      <div className="section-head">
        <h4>
          {isValues ? `Values of ${f.column}` : capital(p.label)} per {ctx.grain} <span className="muted small">around the finding · {tz}</span>
        </h4>
        <span className="fd-controls small">
          <span className="seg">
            <button className={view === "vs" ? "active" : ""} onClick={() => setView("vs")} title="Distance from the usual value, in units of the usual range: the band is a flat strip, only the data moves">
              vs usual
            </button>
            <button className={view === "abs" ? "active" : ""} onClick={() => setView("abs")} title="The number itself, with its usual range">
              absolute
            </button>
            {ctx.fan ? (
              <button className={view === "values" ? "active" : ""} onClick={() => setView("values")} title={`The values of ${f.column} per ${ctx.grain}: median, middle 50 % and 90 %${f.test === "extremes" ? ", min and max" : ""}, against the usual`}>
                values
              </button>
            ) : null}
          </span>
          <label className="toggle" title="Log scale around the usual value: the normal wiggle and a ×1000 jump both stay visible">
            <input type="checkbox" checked={logY} onChange={(e) => setLogY(e.target.checked)} /> log
          </label>
        </span>
      </div>
      <Legend items={legend} />
      {overview ? (
        <Overview {...common} W={W} full={full} zoom={zoom} setZoom={setZoom} reset={() => setZoom(defZoom)} />
      ) : null}
      <OthersLane others={others} strong={strong} range={zoom} W={W} tz={tz} onPick={onPick} />
      <Plot {...common} W={W} H={H_MAIN} range={zoom} hover={hover} onHover={setHover} />
      {p.unit === "share" && ctx.series ? <RowStrip ctx={ctx} f={f} range={zoom} W={W} hover={hover} onHover={setHover} /> : null}
      {hover !== null ? <Tip ctx={ctx} f={f} p={p} i={hover} tz={tz} W={W} range={zoom} /> : null}
    </div>
  );
}

interface PlotBase {
  ctx: FindingContext;
  f: F;
  p: Prep;
  view: View;
  logY: boolean;
  center: number;
  spread: number;
}

/** Scales and shapes shared by the zoom and the overview. */
function geometry({ ctx, f, p, view, logY, center, spread }: PlotBase, W: number, H: number, range: [number, number], m: typeof M) {
  const n = ctx.t.length;
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const x = (t: number) => m.l + ((t - range[0]) / (range[1] - range[0])) * iw;
  const idx = [...Array(n).keys()].filter((i) => ctx.t_end[i] > range[0] && ctx.t[i] < range[1]);
  let line: (number | null)[];
  let lo: (number | null)[];
  let hi: (number | null)[];
  let tf: (v: number) => number;
  if (view === "vs") {
    line = p.z;
    lo = p.z.map((zz) => (zz === null ? null : -1));
    hi = p.z.map((zz) => (zz === null ? null : 1));
    tf = logY ? symlog(0, 1) : (v) => v;
  } else if (view === "values" && ctx.fan) {
    const fan = ctx.fan;
    const peers = !!fan.peer_p50;
    line = fan.p50 ?? [];
    lo = (peers ? fan.peer_p25 : fan.usual_p25) ?? [];
    hi = (peers ? fan.peer_p75 : fan.usual_p75) ?? [];
    tf = logY ? symlog(center, spread) : (v) => v;
  } else {
    line = p.v;
    lo = p.lo;
    hi = p.hi;
    tf = logY ? symlog(center, spread) : (v) => v;
  }
  const isValues = view === "values" && !!ctx.fan;
  const vals: number[] = [];
  for (const i of idx) {
    for (const a of [line, lo, hi]) if (fin(a[i])) vals.push(a[i] as number);
    if (isValues) for (const k of f.test === "extremes" ? ["lo", "hi", "p05", "p95"] : ["p05", "p95"]) if (fin(ctx.fan?.[k]?.[i])) vals.push(ctx.fan?.[k]?.[i] as number);
  }
  if (isValues && f.test === "extremes" && ctx.range) vals.push(...ctx.range);
  const unit = isValues ? "value" : p.unit;
  if (view === "vs") vals.push(-1.5, 1.5);
  else if (unit !== "value") vals.push(0);
  let vlo = vals.length ? Math.min(...vals) : 0;
  let vhi = vals.length ? Math.max(...vals) : 1;
  if (vhi === vlo) vhi = vlo + 1;
  const pad = (tf(vhi) - tf(vlo)) * 0.06;
  const zeroFloor = view === "abs" && unit !== "value" && vlo >= 0;
  const ylo = zeroFloor ? tf(vlo) : tf(vlo) - pad;
  const yhi = tf(vhi) + pad;
  const y = (v: number) => m.t + ih - ((tf(v) - ylo) / (yhi - ylo)) * ih;
  const ys = (a: (number | null)[] | undefined) => idx.map((i) => (fin(a?.[i]) ? y(a?.[i] as number) : null));
  const x0 = idx.map((i) => Math.max(m.l, x(ctx.t[i])));
  const x1 = idx.map((i) => Math.min(W - m.r, x(ctx.t_end[i])));
  const xc = idx.map((i) => x(p.tm[i]));
  const fx0 = Math.max(m.l, x(f.start));
  const fx1 = Math.min(W - m.r, x(f.end));
  return { iw, ih, x, y, ys, idx, line, lo, hi, vlo, vhi, x0, x1, xc, fx0, fx1, unit };
}

function Plot(props: PlotBase & { W: number; H: number; range: [number, number]; hover: number | null; onHover: (i: number | null) => void }) {
  const { ctx, f, p, view, logY, center, spread, W, H, range, hover, onHover } = props;
  const isValues = view === "values" && !!ctx.fan;
  const g = geometry(props, W, H, range, M);
  const { ih, x, y, ys, idx, xc, x0, x1, fx0, fx1 } = g;
  const ticks =
    view === "vs"
      ? logY
        ? symlogTicks(0, 1, g.vlo, g.vhi, y)
        : linTicks(g.vlo, g.vhi, 4)
      : logY
        ? symlogTicks(center, spread, g.vlo, g.vhi, y)
        : linTicks(g.unit === "value" ? g.vlo : 0, g.vhi, 4);
  const fy = view === "vs" ? fmtZ : g.unit === "share" ? fmtShare : g.unit === "rows" ? fmtCount : fmtCompact;
  const tt = timeTicks(range[0], range[1], g.iw, ctx.tz, ctx.grain);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const px = e.clientX - (e.currentTarget as SVGSVGElement).getBoundingClientRect().left;
    if (px < M.l || px > W - M.r || !idx.length) return onHover(null);
    let best = 0;
    for (let k = 1; k < idx.length; k++) if (Math.abs(xc[k] - px) < Math.abs(xc[best] - px)) best = k;
    onHover(idx[best]);
  };
  // dots mark the finding's bins that are far out; elsewhere a 10–90 % band is left by 1 bin in 5 by design,
  // and a long finding is told by its shading, not by a row of dots
  const inF = idx.filter((i) => ctx.t_end[i] > f.start && ctx.t[i] < f.end).length;
  const far = (inF <= 24 ? idx.map((i, k) => (ctx.t_end[i] > f.start && ctx.t[i] < f.end && fin(p.z[i]) && Math.abs(p.z[i] as number) >= FAR && fin(g.line[i]) ? { k, inside: true } : null)) : []).filter(Boolean) as { k: number; inside: boolean }[];
  const ly = ys(g.line);
  const clip = `pc-${f.id}`;
  // the finding's most extreme bin, labelled with its real value: readable in every view without hovering
  const peak = (() => {
    let best: number | null = null;
    idx.forEach((i, k) => {
      if (!(ctx.t_end[i] > f.start && ctx.t[i] < f.end) || !fin(p.z[i])) return;
      if (best === null || Math.abs(p.z[i] as number) > Math.abs(p.z[idx[best]] as number)) best = k;
    });
    if (best === null) return null;
    const i = idx[best];
    let v: number | null | undefined;
    let text: string;
    if (isValues) {
      const useMax = f.test === "extremes";
      const up = (p.z[i] as number) >= 0;
      v = useMax ? (up ? ctx.fan?.hi?.[i] : ctx.fan?.lo?.[i]) : ctx.fan?.p50?.[i];
      text = fin(v) ? `${useMax ? (up ? "max " : "min ") : "median "}${fmtCompact(v)}` : "";
    } else {
      v = g.line[i];
      const real = p.v[i];
      text = fin(real) ? (p.unit === "rows" ? `${fmtCount(real)} rows` : fmtUnit(p.unit)(real)) : "";
    }
    if (!fin(v) || !text) return null;
    const px = xc[best];
    const py = y(v);
    const below = py < M.t + 18;
    return { px, py: below ? py + 16 : py - 9, text, anchor: px > W - M.r - 60 ? "end" : px < M.l + 60 ? "start" : "middle" };
  })();
  return (
    <svg width={W} height={H} className="fd-svg" onMouseMove={onMove} onMouseLeave={() => onHover(null)}>
      <defs>
        <clipPath id={clip}>
          <rect x={M.l} y={0} width={W - M.l - M.r} height={H} />
        </clipPath>
      </defs>
      <rect x={fx0} y={M.t} width={Math.max(fx1 - fx0, 2)} height={ih} fill={C_FIND} opacity={0.13} />
      {ticks.map((v) => (
        <g key={v}>
          <line x1={M.l} x2={W - M.r} y1={y(v)} y2={y(v)} stroke={C_GRID} />
          <text x={M.l - 6} y={y(v) + 3.5} textAnchor="end" className="fd-axis">
            {fy(v)}
          </text>
        </g>
      ))}
      {tt.map((k) => (
        <text key={k.t} x={x(k.t)} y={H - 6} textAnchor="middle" className="fd-axis">
          {k.label}
        </text>
      ))}
      <g clipPath={`url(#${clip})`}>
        {isValues && ctx.fan ? (
          <>
            <path d={stepBand(x0, x1, ys(g.lo), ys(g.hi))} fill={C_USUAL} opacity={0.28} />
            <path d={stepBand(x0, x1, ys(ctx.fan.p05), ys(ctx.fan.p95))} fill={C_DATA} opacity={0.14} />
            <path d={stepBand(x0, x1, ys(ctx.fan.p25), ys(ctx.fan.p75))} fill={C_DATA} opacity={0.32} />
            {f.test === "extremes" ? (
              <>
                <path d={linePath(xc, ys(ctx.fan.lo))} stroke={C_DATA} strokeWidth={1} strokeOpacity={0.7} fill="none" />
                <path d={linePath(xc, ys(ctx.fan.hi))} stroke={C_DATA} strokeWidth={1} strokeOpacity={0.7} fill="none" />
                {(ctx.range ?? []).map((v) => (v >= g.vlo && v <= g.vhi ? <line key={v} x1={M.l} x2={W - M.r} y1={y(v)} y2={y(v)} stroke={C_RANGE} strokeOpacity={0.8} /> : null))}
              </>
            ) : null}
            <path d={linePath(xc, ly)} stroke={C_DATA} strokeWidth={2} fill="none" strokeLinejoin="round" />
          </>
        ) : (
          <>
            <path d={stepBand(x0, x1, ys(g.lo), ys(g.hi))} fill={C_USUAL} opacity={0.28} />
            <path d={linePath(xc, ly)} stroke={C_DATA} strokeWidth={2} fill="none" strokeLinejoin="round" />
            {far.map(({ k, inside }) => (
              <circle key={k} cx={xc[k]} cy={ly[k] as number} r={inside ? 4.5 : 3.5} fill={inside ? C_FIND : "#131418"} stroke={inside ? "#131418" : C_FIND} strokeWidth={inside ? 2 : 1.5} />
            ))}
          </>
        )}
      </g>
      {peak ? (
        <text x={peak.px} y={peak.py} textAnchor={peak.anchor as "start" | "middle" | "end"} className="fd-peak">
          {peak.text}
        </text>
      ) : null}
      {hover !== null && idx.includes(hover) ? <line x1={x(p.tm[hover])} x2={x(p.tm[hover])} y1={M.t} y2={M.t + ih} stroke="#d9dce3" strokeOpacity={0.35} /> : null}
    </svg>
  );
}

/** Other findings on the same table in the visible stretch: one bar each in its status colour, stacked when
 * they overlap; click one to open it. Those with a measured tie (shared rows, or leaving rows out changes a
 * verdict) are drawn solid; those that merely overlap in time are faint. */
function OthersLane({ others, strong, range, W, tz, onPick }: { others: Mark[]; strong: Set<string>; range: [number, number]; W: number; tz: string; onPick: (f: F) => void }) {
  const iw = W - M.l - M.r;
  const x = (t: number) => M.l + ((t - range[0]) / (range[1] - range[0])) * iw;
  const vis = others.filter((m) => m.f.end > range[0] && m.f.start < range[1]).sort((a, b) => a.f.start - b.f.start);
  if (!vis.length) return null;
  const rows: number[] = []; // right end (px) of the last bar in each row
  const placed = vis.map((m) => {
    const a = Math.max(M.l, x(m.f.start));
    const b = Math.max(a + 3, Math.min(W - M.r, x(m.f.end)));
    const label = `${m.f.test_label}${m.f.column ? ` · ${m.f.column}` : ""} ${fmtSeverity(m.f.severity)}`;
    const tw = label.length * 6 + 4;
    const tx = Math.max(M.l, Math.min(a + 6, W - M.r - tw)); // near the right edge the label moves left of its bar
    const start = Math.min(a, tx);
    const end = Math.max(b, tx + tw);
    let r = rows.findIndex((e) => e + 6 < start);
    if (r < 0) {
      r = rows.length;
      rows.push(end);
    } else rows[r] = end;
    return { m, a, b, r, label, tx };
  });
  const RH = 15;
  return (
    <svg width={W} height={rows.length * RH + 2} className="fd-svg fd-lane">
      <text x={M.l - 6} y={11} textAnchor="end" className="fd-axis">
        also here
      </text>
      {placed.map(({ m, a, b, r, label, tx }) => (
        <g key={m.f.id} className={`fd-lane-item${strong.has(m.f.id) ? "" : " faint"}`} onClick={() => onPick(m.f)}>
          <title>{`${m.f.test_label} ${fmtSeverity(m.f.severity)} — ${STATUS_LABEL[m.status]}\n${m.f.text}\n${fmtLocal(m.f.start, tz, m.f.grain)} → ${fmtLocal(m.f.end - 1, tz, m.f.grain)}\n${strong.has(m.f.id) ? "measured tie: see Related findings" : "overlaps in time only"}\nclick to open it`}</title>
          <rect x={a} y={r * RH + 1} width={Math.max(b - a, 3)} height={RH - 3} rx={2} fill={m.color} opacity={0.35} />
          <rect x={a} y={r * RH + 1} width={3} height={RH - 3} rx={1} fill={m.color} />
          <text x={tx} y={r * RH + 11} className="fd-axis fd-lane-label">
            {label}
          </text>
        </g>
      ))}
    </svg>
  );
}

/** The whole context, small, with the zoom marked: drag to choose another stretch, click to move it, double-click to reset. */
function Overview(props: PlotBase & { W: number; full: [number, number]; zoom: [number, number]; setZoom: (z: [number, number]) => void; reset: () => void }) {
  const { ctx, W, full, zoom, setZoom, reset } = props;
  const m = { l: M.l, r: M.r, t: 3, b: 3 };
  const g = geometry({ ...props, logY: props.view === "vs" ? true : props.logY }, W, H_OVER, full, m);
  const [drag, setDrag] = useState<number | null>(null);
  const [cur, setCur] = useState<number | null>(null);
  const tOf = (px: number) => full[0] + ((px - m.l) / g.iw) * (full[1] - full[0]);
  const pos = (e: React.MouseEvent) => e.clientX - (e.currentTarget as SVGSVGElement).getBoundingClientRect().left;
  const minW = 6 * ctx.bin_ms;
  const up = (e: React.MouseEvent) => {
    if (drag === null) return;
    const a = tOf(Math.min(drag, pos(e)));
    const b = tOf(Math.max(drag, pos(e)));
    setDrag(null);
    setCur(null);
    if (Math.abs(pos(e) - drag) < 4) {
      const w = zoom[1] - zoom[0];
      const c = Math.min(Math.max(a, full[0] + w / 2), full[1] - w / 2);
      return setZoom([c - w / 2, c + w / 2]);
    }
    const mid = (a + b) / 2;
    const w = Math.max(b - a, minW);
    setZoom([Math.max(full[0], mid - w / 2), Math.min(full[1], mid + w / 2)]);
  };
  const zx0 = g.x(zoom[0]);
  const zx1 = g.x(zoom[1]);
  return (
    <svg
      width={W}
      height={H_OVER}
      className="fd-svg fd-over"
      onMouseDown={(e) => setDrag(pos(e))}
      onMouseMove={(e) => drag !== null && setCur(pos(e))}
      onMouseUp={up}
      onMouseLeave={() => {
        setDrag(null);
        setCur(null);
      }}
      onDoubleClick={reset}
    >
      <title>The whole context: drag to zoom to another stretch, click to move the zoom, double-click to reset</title>
      <text x={m.l - 6} y={H_OVER / 2 + 3} textAnchor="end" className="fd-axis">
        overview
      </text>
      <rect x={m.l} y={m.t} width={g.iw} height={g.ih} fill="#191b20" />
      <rect x={g.fx0} y={m.t} width={Math.max(g.fx1 - g.fx0, 2)} height={g.ih} fill={C_FIND} opacity={0.35} />
      {props.view === "values" && ctx.fan ? (
        <>
          <path d={stepBand(g.x0, g.x1, g.ys(ctx.fan.p25), g.ys(ctx.fan.p75))} fill={C_DATA} opacity={0.3} />
          <path d={linePath(g.xc, g.ys(g.line))} stroke={C_DATA} strokeWidth={1.2} fill="none" />
        </>
      ) : (
        <>
          <path d={stepBand(g.x0, g.x1, g.ys(g.lo), g.ys(g.hi))} fill={C_USUAL} opacity={0.25} />
          <path d={linePath(g.xc, g.ys(g.line))} stroke={C_DATA} strokeWidth={1.2} fill="none" />
        </>
      )}
      {/* outside the zoom: dimmed */}
      <rect x={m.l} y={m.t} width={Math.max(zx0 - m.l, 0)} height={g.ih} fill="#131418" opacity={0.6} />
      <rect x={zx1} y={m.t} width={Math.max(W - m.r - zx1, 0)} height={g.ih} fill="#131418" opacity={0.6} />
      <rect x={zx0} y={m.t} width={Math.max(zx1 - zx0, 1)} height={g.ih} fill="none" stroke="#d9dce3" strokeOpacity={0.6} rx={2} />
      {drag !== null && cur !== null ? <rect x={Math.min(drag, cur)} y={m.t} width={Math.abs(cur - drag)} height={g.ih} fill="#d9dce3" opacity={0.15} /> : null}
    </svg>
  );
}

/** Rows per bin under a share chart: how much weight each bin's share carries. A share from 40 rows wanders;
 * one from 40,000 does not, so a dip in a huge bin is decisive even when it looks like the others. */
function RowStrip({ ctx, f, range, W, hover, onHover }: { ctx: FindingContext; f: F; range: [number, number]; W: number; hover: number | null; onHover: (i: number | null) => void }) {
  const n = ctx.series?.n ?? [];
  const SH = 36;
  const top = 4;
  const iw = W - M.l - M.r;
  const x = (t: number) => M.l + ((t - range[0]) / (range[1] - range[0])) * iw;
  const idx = [...Array(n.length).keys()].filter((i) => ctx.t_end[i] > range[0] && ctx.t[i] < range[1]);
  const max = Math.max(1, ...idx.map((i) => n[i]).filter(fin));
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const px = e.clientX - (e.currentTarget as SVGSVGElement).getBoundingClientRect().left;
    const i = idx.find((k) => x(ctx.t[k]) <= px && px < x(ctx.t_end[k]));
    onHover(i ?? null);
  };
  return (
    <svg width={W} height={SH + 6} className="fd-svg" onMouseMove={onMove} onMouseLeave={() => onHover(null)}>
      <text x={M.l - 6} y={top + 9} textAnchor="end" className="fd-axis">
        {fmtCount(max)}
      </text>
      <text x={M.l - 6} y={top + SH - 2} textAnchor="end" className="fd-axis">
        rows
      </text>
      <line x1={M.l} x2={W - M.r} y1={top + SH} y2={top + SH} stroke={C_GRID} />
      {idx.map((i) => {
        const v = n[i];
        if (!fin(v) || v <= 0) return null;
        const a = Math.max(M.l, x(ctx.t[i]));
        const b = Math.min(W - M.r, x(ctx.t_end[i]));
        const h = Math.max(1, (v / max) * SH);
        const inside = ctx.t_end[i] > f.start && ctx.t[i] < f.end;
        return <rect key={i} x={a + 0.5} y={top + SH - h} width={Math.max(b - a - 1, 1)} height={h} fill={inside ? C_FIND : C_DATA} opacity={hover === i ? 1 : inside ? 0.95 : 0.5} />;
      })}
    </svg>
  );
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function metricName(f: F): string {
  switch (f.test) {
    case "rows":
      return "rows";
    case "new values":
      return "rows with new values";
    case "duplicates":
      return "duplicate share";
    case "nulls":
      return `null share of ${f.column}`;
    case "extremes":
      return `share of far-out ${f.column}`;
    case "mix":
      return `share of ${f.column} = ${f.value}`;
    case "time precision":
    case "digits":
      return `share of ${f.column} with ${f.value}`;
    case "pile-up":
      return `share of ${f.column} at ${f.value}`;
    case "distinct values":
      return `distinct ${f.column} per row`;
    case "clock shift":
      return `hours later than all rows${f.entities?.length ? ` (${f.entities.join(", ")})` : ""}`;
    case "relation":
      return `correlation of ${f.column}`;
    case "key reuse":
    case "column order":
    case "rules":
    case "references":
    case "sequence":
    case "column swap":
      return `share breaking ${f.rule?.text ?? f.column}`;
    default:
      return f.column ?? f.test;
  }
}

function Tip({ ctx, f, p, i, tz, W, range }: { ctx: FindingContext; f: F; p: Prep; i: number; tz: string; W: number; range: [number, number] }) {
  const fu = fmtUnit(p.unit);
  const rows: [string, string][] = [[p.label, fu(p.v[i])]];
  if (ctx.series && !ctx.dev && ctx.series.unit === "share") rows.push(["rows", `${fmtCount(ctx.series.k[i] ?? 0)} of ${fmtCount(ctx.series.n[i] ?? 0)}`]);
  rows.push(["usual", `${fu(p.c[i])} (${fu(p.lo[i])} … ${fu(p.hi[i])})`]);
  const z = p.z[i];
  if (fin(z)) rows.push(["vs usual", Math.abs(z) <= 1 ? "within the usual range" : `${fmtCompact(Math.abs(z))}× the usual range ${z > 0 ? "above" : "below"}`]);
  if (ctx.fan && f.test === "extremes") rows.push([`${f.column} min … max`, `${fmtNum(ctx.fan.lo?.[i])} … ${fmtNum(ctx.fan.hi?.[i])}`]);
  if (ctx.dev?.label.includes("other") && ctx.fan?.peer_p50) rows.push(["other entities' median", fmtNum(ctx.fan.peer_p50[i])]);
  const inside = ctx.t_end[i] > f.start && ctx.t[i] < f.end;
  const left = M.l + ((p.tm[i] - range[0]) / (range[1] - range[0])) * (W - M.l - M.r);
  return (
    <div className="fd-tip" style={{ left: left > W / 2 ? left - 262 : left + 14, top: 60 }}>
      <div>
        <b>{fmtLocal(ctx.t[i], tz, ctx.grain)}</b> {inside ? <span style={{ color: C_FIND }}>· in the finding</span> : null}
      </div>
      {rows.map(([k, v]) => (
        <div key={k} className="fd-tip-row">
          <span className="muted">{k}</span>
          <span>{v}</span>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ the same window in earlier weeks
function weekLabel(k: number, stepWeeks: number): string {
  if (k === 0) return "this finding";
  const w = Math.abs(k) * stepWeeks;
  return `${w} week${w === 1 ? "" : "s"} ${k < 0 ? "earlier" : "later"}`;
}

function WeeksChart({ ctx, tz, f }: { ctx: FindingContext; tz: string; f: F }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const wins = ctx.weeks.windows;
  const unit = ctx.weeks.unit;
  const fu = fmtUnit(unit === "IQR" ? "value" : unit);
  const stepWeeks = Math.max(1, Math.round((f.end - f.start) / (7 * 86_400_000) + 0.4999));
  const relative = unit === "median" && wins.some((w) => fin(w.peers));
  const val = (w: (typeof wins)[number]) => (relative ? (fin(w.value) && fin(w.peers) ? w.value - w.peers : null) : w.value);
  const vs = wins.map(val).filter(fin);
  const LW = 118;
  const VW = 62;
  const bw = W - LW - VW;
  const rowH = 20;
  const zeroBased = unit !== "median";
  let lo = zeroBased ? 0 : Math.min(...vs);
  let hi = Math.max(...vs, zeroBased ? 0 : -Infinity);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (relative) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  if (hi === lo) hi = lo + 1;
  const padv = zeroBased ? 0 : (hi - lo) * 0.1;
  const xs = (v: number) => LW + ((v - (lo - padv)) / (hi + padv - (lo - padv))) * bw;
  const earlier = wins.filter((w) => w.k < 0).map(val).filter(fin);
  const med = earlier.length ? [...earlier].sort((a, b) => a - b)[Math.floor(earlier.length / 2)] : null;
  const cur = val(wins.find((w) => w.k === 0) ?? wins[0]);
  const title =
    unit === "rows"
      ? f.test === "rows"
        ? "Rows"
        : "Rows with new values"
      : unit === "share"
        ? capital(metricName(f))
        : relative
          ? `Median of ${f.column} minus the other entities' median`
          : `${unit === "median" ? "Median" : "Middle 50 % width (IQR)"} of ${f.column}`;
  return (
    <div ref={ref} className="fd-weeks">
      <div className="section-head">
        <h4>
          Same window in other weeks <span className="muted small">{title.toLowerCase()}</span>
        </h4>
      </div>
      <p className="muted small fd-note">
        {fin(cur) && fin(med) ? (
          <>
            This finding: <b className="fd-hl">{fu(cur)}</b>, the earlier weeks' median: <b>{fu(med)}</b>
            {zeroBased && med > 0 && cur > 0 ? (cur >= med ? ` (×${fmtCompact(cur / med)})` : ` (÷${fmtCompact(med / cur)})`) : ""}.
          </>
        ) : (
          "The same weekday and time, shifted by whole weeks."
        )}
      </p>
      <svg width={W} height={wins.length * rowH + 4} className="fd-svg">
        {!zeroBased && fin(med) ? <line x1={xs(med)} x2={xs(med)} y1={0} y2={wins.length * rowH} stroke={C_USUAL} strokeOpacity={0.5} /> : null}
        {relative ? <line x1={xs(0)} x2={xs(0)} y1={0} y2={wins.length * rowH} stroke={C_GRID} /> : null}
        {wins.map((w, r) => {
          const v = val(w);
          const yy = r * rowH + rowH / 2;
          const col = w.k === 0 ? C_FIND : C_DATA;
          return (
            <g key={w.k}>
              <title>
                {`${weekLabel(w.k, stepWeeks)}: ${fmtLocal(w.start, tz, ctx.grain)} → ${fmtLocal(w.end - 1, tz, ctx.grain)}\n${fu(w.value)}` +
                  (fin(w.peers) ? `, other entities ${fu(w.peers)}` : "") +
                  (w.count !== null && unit === "share" ? `\n${fmtCount(w.count)} of ${fmtCount(w.n ?? 0)} rows` : "") +
                  (w.partial ? "\npartly outside the data" : "")}
              </title>
              <rect x={0} y={r * rowH} width={W} height={rowH} fill="transparent" />
              <text x={0} y={yy + 4} className={`fd-axis${w.k === 0 ? " fd-strong" : ""}`}>
                {weekLabel(w.k, stepWeeks)}
                {w.partial ? " *" : ""}
              </text>
              {fin(v) ? (
                zeroBased ? (
                  <rect x={xs(0)} y={yy - 5} width={Math.max(xs(v) - xs(0), 1.5)} height={10} rx={2} fill={col} opacity={w.k === 0 ? 1 : 0.55} />
                ) : (
                  <>
                    {relative ? <line x1={xs(0)} x2={xs(v)} y1={yy} y2={yy} stroke={col} strokeOpacity={0.5} strokeWidth={2} /> : null}
                    <circle cx={xs(v)} cy={yy} r={4.5} fill={col} stroke="#131418" strokeWidth={2} />
                  </>
                )
              ) : null}
              <text x={W - 2} y={yy + 4} textAnchor="end" className={`fd-axis${w.k === 0 ? " fd-strong" : ""}`}>
                {fin(v) ? (relative && v > 0 ? "+" : "") + fu(v) : "–"}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ------------------------------------------------------------------ what the finding is made of
function Breakdown({ ctx, tz, f }: { ctx: FindingContext; tz: string; f: F }) {
  const b = ctx.breakdown;
  if (!b) return null;
  if (b.kind === "hist") return <Hist b={b} f={f} />;
  if (b.kind === "new")
    return (
      <div className="fd-break">
        <div className="section-head">
          <h4>
            New values <span className="muted small">{b.distinct.toLocaleString()} distinct, in {b.rows.toLocaleString()} rows</span>
          </h4>
        </div>
        <table className="grid small fd-table">
          <thead>
            <tr>
              <th>{f.column}</th>
              <th className="num">rows</th>
              <th>first seen</th>
            </tr>
          </thead>
          <tbody>
            {b.values.map((v) => (
              <tr key={v.value}>
                <td className="mono">{v.value}</td>
                <td className="num">{v.rows.toLocaleString()}</td>
                <td className="muted">{fmtLocal(v.first, tz, ctx.grain)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return <Paired b={b} f={f} />;
}

export function Paired({ b, f }: { b: Extract<NonNullable<FindingContext["breakdown"]>, { kind: "cats" | "entities" }>; f: F }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const fu = fmtUnit(b.unit);
  const max = Math.max(...b.items.flatMap((it) => [it.during, it.before]), 1e-12);
  const LW = Math.min(150, Math.max(70, W * 0.3));
  const VW = 104;
  const bw = W - LW - VW;
  const rowH = 24;
  const title = b.title ?? (b.kind === "cats" ? `Values of ${f.column}` : `By ${b.column}`);
  const sub = b.what
    ? b.what
    : b.kind === "cats"
      ? "share of rows"
      : b.unit === "rows"
        ? "rows per window"
        : f.test === "nulls"
          ? `null share of ${f.column}`
          : "duplicate share";
  return (
    <div ref={ref} className="fd-break">
      <div className="section-head">
        <h4>
          {title} <span className="muted small">{sub}</span>
        </h4>
      </div>
      <Legend
        items={[
          { color: C_FIND, label: "during the finding", kind: "dot" },
          { color: C_USUAL, label: `same window, ${b.weeks} earlier week${b.weeks === 1 ? "" : "s"}`, kind: "dot" },
        ]}
      />
      <svg width={W} height={b.items.length * rowH + 2} className="fd-svg">
        {b.items.map((it, r) => {
          const name = brief(shapeName(it.label));
          const y0 = r * rowH;
          const w1 = (it.during / max) * bw;
          const w0 = (it.before / max) * bw;
          return (
            <g key={it.label}>
              <title>{`${it.label}\nduring: ${fu(it.during)}\nearlier weeks: ${fu(it.before)}`}</title>
              <rect x={0} y={y0} width={W} height={rowH} fill={it.flagged ? "rgba(224,179,65,0.08)" : "transparent"} />
              <text x={LW - 8} y={y0 + 15} textAnchor="end" className={`fd-axis${it.flagged ? " fd-strong" : ""}`}>
                {name.length > 22 ? name.slice(0, 21) + "…" : name}
              </text>
              <rect x={LW} y={y0 + 5} width={Math.max(w1, it.during > 0 ? 1.5 : 0)} height={6} rx={2} fill={C_FIND} />
              <rect x={LW} y={y0 + 13} width={Math.max(w0, it.before > 0 ? 1.5 : 0)} height={6} rx={2} fill={C_USUAL} opacity={0.8} />
              <text x={W - 2} y={y0 + 15} textAnchor="end" className="fd-axis">
                <tspan className="fd-strong">{fu(it.during)}</tspan> <tspan>vs {fu(it.before)}</tspan>
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Hist({ b, f }: { b: Extract<NonNullable<FindingContext["breakdown"]>, { kind: "hist" }>; f: F }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const Hh = 150;
  const m = { l: 10, r: 10, t: 8, b: 22 };
  const nb = b.edges.length - 1;
  const norm = (arr: number[]) => {
    const tot = arr.reduce((a, c) => a + c, 0) || 1;
    return arr.map((c) => c / tot);
  };
  const dur = norm(b.during);
  const bef = norm(b.before);
  const inner = (a: number[]) => a.slice(1, nb + 1);
  const ymax = Math.max(...inner(dur), ...inner(bef), 1e-9);
  const lo = b.edges[0];
  const hi = b.edges[nb];
  const iw = W - m.l - m.r;
  const xs = (v: number) => m.l + ((v - lo) / (hi - lo)) * iw;
  const ys = (p: number) => m.t + (Hh - m.t - m.b) * (1 - p / ymax);
  const step = (a: number[]) => {
    let d = `M${xs(lo)},${ys(0)}`;
    for (let i = 0; i < nb; i++) d += `L${xs(b.edges[i])},${ys(a[i + 1])}L${xs(b.edges[i + 1])},${ys(a[i + 1])}`;
    return d + `L${xs(hi)},${ys(0)}Z`;
  };
  const show = (v: number) => fmtCompact(b.log ? unslog(v) : v);
  const ticks = linTicks(lo, hi, Math.max(2, Math.floor(iw / 90)));
  const below = [b.during[0], b.before[0]];
  const above = [b.during[nb + 1], b.before[nb + 1]];
  const sd = b.stats.during;
  const sb = b.stats.before;
  return (
    <div ref={ref} className="fd-break">
      <div className="section-head">
        <h4>
          Values of {f.column} <span className="muted small">share of values{b.log ? " · log scale" : ""}</span>
        </h4>
      </div>
      <Legend
        items={[
          { color: C_FIND, label: `during the finding${sd ? ` · median ${show(sd.median ?? NaN)}` : ""}`, kind: "band" },
          { color: C_USUAL, label: `same window, ${b.weeks} earlier week${b.weeks === 1 ? "" : "s"}${sb ? ` · median ${show(sb.median ?? NaN)}` : ""}`, kind: "band" },
        ]}
      />
      <svg width={W} height={Hh} className="fd-svg">
        {b.range
          ? b.range.map((v, i) =>
              v > lo && v < hi ? (
                <g key={i}>
                  <rect x={i === 0 ? m.l : xs(v)} y={m.t} width={i === 0 ? xs(v) - m.l : W - m.r - xs(v)} height={Hh - m.t - m.b} fill={C_RANGE} opacity={0.07} />
                  <line x1={xs(v)} x2={xs(v)} y1={m.t} y2={Hh - m.b} stroke={C_RANGE} strokeOpacity={0.7} />
                </g>
              ) : null,
            )
          : null}
        <path d={step(bef)} fill={C_USUAL} fillOpacity={0.25} stroke={C_USUAL} strokeWidth={1.5} />
        <path d={step(dur)} fill={C_FIND} fillOpacity={0.18} stroke={C_FIND} strokeWidth={2} />
        {sd && fin(sd.median) ? <line x1={xs(sd.median)} x2={xs(sd.median)} y1={m.t} y2={Hh - m.b} stroke={C_FIND} strokeDasharray="0" strokeWidth={1} /> : null}
        {sb && fin(sb.median) ? <line x1={xs(sb.median)} x2={xs(sb.median)} y1={m.t} y2={Hh - m.b} stroke={C_USUAL} strokeWidth={1} /> : null}
        <line x1={m.l} x2={W - m.r} y1={Hh - m.b} y2={Hh - m.b} stroke={C_GRID} />
        {ticks.map((v) => (
          <text key={v} x={xs(v)} y={Hh - 6} textAnchor="middle" className="fd-axis">
            {show(v)}
          </text>
        ))}
      </svg>
      {below[0] + below[1] + above[0] + above[1] > 0 ? (
        <p className="muted small fd-note">
          {below[0] + below[1] > 0 ? `below ${show(lo)}: ${below[0].toLocaleString()} during, ${below[1].toLocaleString()} earlier. ` : ""}
          {above[0] + above[1] > 0 ? `above ${show(hi)}: ${above[0].toLocaleString()} during, ${above[1].toLocaleString()} earlier.` : ""}
        </p>
      ) : null}
      {b.range ? <p className="muted small fd-note">Red: beyond the usual range (3 IQR outside the quartiles of the whole table).</p> : null}
    </div>
  );
}

// ------------------------------------------------------------------ example rows
export function Examples({ ctx, bare }: { ctx: FindingContext; /** without its own heading */ bare?: boolean }) {
  const ex = ctx.examples;
  return (
    <div className="fd-examples">
      {bare ? null : (
        <div className="section-head">
          <h4>
            Example rows <span className="muted small">{ex.note}</span>
          </h4>
        </div>
      )}
      {ex.rows.length === 0 ? (
        <p className="muted small">No rows: the table has no data in the finding's window{ctx.series?.unit === "rows" ? " (a gap)" : ""}.</p>
      ) : (
        <div className="fd-table-wrap">
          <table className="grid small fd-table">
            <thead>
              <tr>
                {ex.columns.map((c) => (
                  <th key={c} className={c === ex.highlight ? "fd-hl" : ""}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ex.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((v, j) => (
                    <td key={j} className={`${typeof v === "number" ? "num" : ""}${ex.columns[j] === ex.highlight ? " fd-hl" : ""}${v === null ? " muted" : ""}`}>
                      {v === null ? "null" : typeof v === "number" ? fmtCell(v) : String(v)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Share findings: the counts behind the share, and how many rows the finding's bins hold against the bins
 * around it. A share can move because a bulk load of different rows arrived: then the row count tells. */
function Counts({ ctx, f }: { ctx: FindingContext; f: F }) {
  const s = ctx.series;
  if (!s || s.unit !== "share") return null;
  let k = 0;
  let n = 0;
  const around: number[] = [];
  ctx.t.forEach((t, i) => {
    const inside = ctx.t_end[i] > f.start && t < f.end;
    if (inside) {
      k += s.k[i] ?? 0;
      n += s.n[i] ?? 0;
    } else if (fin(s.n[i])) around.push(s.n[i] as number);
  });
  const usual = median(around);
  const ratio = usual > 0 ? n / ctx.t.filter((t, i) => ctx.t_end[i] > f.start && t < f.end).length / usual : null;
  const per = ctx.grain === "hour" ? "hour" : "day";
  return (
    <span className="small fd-counts" title="The rows behind the share: the finding's bins, and the typical bin in the window around it">
      <b>{fmtCount(k)}</b> of {fmtCount(n)} rows
      {ratio !== null && (ratio >= 3 || ratio <= 1 / 3) ? (
        <span className="warn">
          {" "}
          · {ratio >= 1 ? `${fmtCompact(ratio)}×` : `1/${fmtCompact(1 / ratio)} of`} the rows per {per} around it (~{fmtCount(usual)})
        </span>
      ) : usual > 0 ? (
        <span className="muted"> · ~{fmtCount(usual)} rows per {per} around it</span>
      ) : null}
    </span>
  );
}

/** The finding's number over all the data, one point per week (aligned on the finding's start): a one-off,
 * the start of something that stays, or a habit. */
function HistoryChart({ ctx, f, tz }: { ctx: FindingContext; f: F; tz: string }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const h = ctx.history;
  if (!h || h.windows.length < 3) return <div ref={ref} />;
  const unit = h.unit;
  const relative = unit === "median" && h.windows.some((w) => fin(w.peers));
  const val = (w: (typeof h.windows)[number]) => (relative ? (fin(w.value) && fin(w.peers) ? w.value - w.peers : null) : w.value);
  const vs = h.windows.map(val);
  const ok = vs.filter(fin);
  if (!ok.length) return <div ref={ref} />;
  const bars = unit === "rows" || unit === "share";
  let lo = bars ? 0 : Math.min(...ok);
  let hi = Math.max(...ok, bars ? 0 : -Infinity);
  if (hi === lo) hi = lo + (Math.abs(lo) || 1);
  const pad = bars ? 0 : (hi - lo) * 0.1;
  lo -= pad;
  hi += pad;
  const H = 70;
  const m = { ...M, t: 6, b: 18 };
  const iw = W - m.l - m.r;
  const n = h.windows.length;
  const x0 = (i: number) => m.l + (i / n) * iw;
  const y = (v: number) => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b);
  const fu = fmtUnit(unit === "rows" || unit === "share" ? unit : "value");
  const weeks = Math.round(h.step_ms / (7 * 86_400_000));
  const isFinding = (w: (typeof h.windows)[number]) => w.end > f.start && w.start < f.end;
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70))));
  const pts = h.windows.map((w, i) => ({ x: (x0(i) + x0(i + 1)) / 2, v: vs[i] }));
  const fmtDay = (t: number) => new Date(t).toLocaleDateString("en-GB", { timeZone: tz, day: "numeric", month: "short" });
  return (
    <div ref={ref} className="fd-chart fd-history">
      <h4>
        Over all the data{" "}
        <span className="muted small">
          {metricName(f).toLowerCase()}
          {relative ? " vs the other entities" : ""} per {weeks > 1 ? `${weeks} weeks` : "week"}, the finding's {weeks > 1 ? "span" : "week"} in yellow
        </span>
      </h4>
      <svg width={W} height={H} className="fd-svg">
        <text x={m.l - 6} y={y(hi - pad) + 4} textAnchor="end" className="fd-axis">
          {fu(hi - pad)}
        </text>
        <text x={m.l - 6} y={y(bars ? 0 : lo + pad) + 3} textAnchor="end" className="fd-axis">
          {fu(bars ? 0 : lo + pad)}
        </text>
        <line x1={m.l} x2={W - m.r} y1={y(bars ? 0 : lo + pad)} y2={y(bars ? 0 : lo + pad)} stroke={C_GRID} />
        {bars
          ? h.windows.map((w, i) => {
              const v = vs[i];
              if (!fin(v)) return null;
              const a = x0(i) + 1;
              const b = x0(i + 1) - 1;
              const yy = y(v);
              return (
                <rect key={w.k} x={a} width={Math.max(1, b - a)} y={Math.min(yy, y(0) - (v > 0 ? 1 : 0))} height={Math.max(v > 0 ? 1 : 0, y(0) - yy)} fill={isFinding(w) ? C_FIND : C_DATA} opacity={w.partial ? 0.35 : isFinding(w) ? 1 : 0.7}>
                  <title>{`${fmtDay(w.start)} → ${fmtDay(w.end - 1)}${w.partial ? " (partly outside the data)" : ""}\n${fu(v)}${unit === "share" && fin(w.count) && fin(w.n) ? ` · ${fmtCount(w.count)} of ${fmtCount(w.n)} rows` : ""}`}</title>
                </rect>
              );
            })
          : (
            <>
              <path d={linePath(pts.map((p) => p.x), pts.map((p) => p.v))} fill="none" stroke={C_DATA} strokeWidth={1.5} />
              {h.windows.map((w, i) =>
                fin(vs[i]) ? (
                  <circle key={w.k} cx={pts[i].x} cy={y(vs[i] as number)} r={isFinding(w) ? 3.5 : 2} fill={isFinding(w) ? C_FIND : C_DATA} opacity={w.partial ? 0.4 : 1}>
                    <title>{`${fmtDay(w.start)} → ${fmtDay(w.end - 1)}\n${fu(vs[i])}`}</title>
                  </circle>
                ) : null,
              )}
            </>
          )}
        {h.windows.map((w, i) =>
          i % labelEvery === 0 ? (
            <text key={w.k} x={x0(i)} y={H - 4} className="fd-axis">
              {fmtDay(w.start)}
            </text>
          ) : null,
        )}
      </svg>
    </div>
  );
}
