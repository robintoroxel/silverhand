// Detail view of an automatic group: findings on one table over the same window, i.e. the same rows.
// Top: one sentence of what was measured, and every finding on one shared axis (× its usual value).
// Then the findings on one time axis (strongest first, the mild ones folded), with a shared crosshair, the
// rows per bin, lanes for what overlaps, and example rows of any bin you click. On the side: what the
// window's rows are made of, what is measured between the findings, and the contrast table.
// Nothing beyond rows and time is claimed; deciding is the person's (propose, dismiss, take one out).

import { useEffect, useMemo, useState } from "react";
import { api, type Contrast, type FindingContext, type Relation } from "../api";
import { ContrastTable } from "../shared/ContrastTable";
import { fmtSeverity, STATUS_LABEL, type Mark } from "../shared/findings";
import { fmtLocal } from "../format";
import { fmtDuration } from "../format";
import {
  C_DATA,
  C_FIND,
  C_GRID,
  C_USUAL,
  Examples,
  fin,
  fmtCompact,
  fmtCount,
  fmtUnit,
  Legend,
  linePath,
  median,
  Paired,
  prepare,
  timeTicks,
  useWidth,
  type F,
} from "./FindingDetail";
import { groupPredicate, overlapping, type Group } from "./groups";
import { isStrong, withoutVerdict } from "./RelatedFindings";

const C_QUIET = "#5d6270"; // the data outside the window: context, not the subject

interface Props {
  g: Group;
  /** every finding of the scan (for the ones overlapping the window) */
  marks: Mark[];
  tz: string;
  onPick: (f: F) => void;
  onDismissAll: (comment: string) => void;
  onReopenAll: () => void;
  /** one anomaly for the whole window, with every member attached */
  onPropose: () => void;
  onOpen: () => void;
  /** the window's first hour on Weekday Patterns */
  onOpenLoom: () => void;
  onSolo: (f: F) => void;
  onClose: () => void;
}

// ------------------------------------------------------------------ the numbers per member
/** A member's number in the window next to the same window in earlier weeks, and whether it is mild. */
interface Stat {
  m: Mark;
  unit: FindingContext["weeks"]["unit"];
  now: number | null;
  usual: number | null;
  lo: number | null;
  hi: number | null;
  /** now ÷ usual; Infinity: never in earlier weeks; 0: none now; null: not a ratio (a relative median) */
  ratio: number | null;
  /** no more unusual than ordinary bins around it */
  mild: boolean;
}

function statOf(m: Mark, ctx: FindingContext | undefined): Stat | null {
  if (!ctx) return null;
  const wins = ctx.weeks.windows;
  const rel = ctx.weeks.unit === "median" && wins.some((w) => fin(w.peers));
  const val = (w: (typeof wins)[number]) => (rel ? (fin(w.value) && fin(w.peers) ? w.value - w.peers : null) : w.value);
  const now = val(wins.find((w) => w.k === 0) ?? wins[0]);
  const earlier = wins.filter((w) => w.k < 0).map(val).filter(fin);
  const usual = earlier.length ? median(earlier) : null;
  const lo = earlier.length ? Math.min(...earlier) : null;
  const hi = earlier.length ? Math.max(...earlier) : null;
  let ratio: number | null = null;
  if (!rel && fin(now) && fin(usual) && now >= 0 && usual >= 0) ratio = usual > 0 ? now / usual : now > 0 ? Infinity : 1;
  // mild: its strongest bin in the finding is no further from usual than the strongest bin around it
  const p = prepare(ctx, m.f);
  let inside = 0;
  let outside = 0;
  p.z.forEach((z, i) => {
    if (!fin(z)) return;
    if (ctx.t_end[i] > m.f.start && ctx.t[i] < m.f.end) inside = Math.max(inside, Math.abs(z));
    else outside = Math.max(outside, Math.abs(z));
  });
  return { m, unit: ctx.weeks.unit, now, usual, lo, hi, ratio, mild: m.f.test !== "rows" && inside <= outside };
}

const fmtStat = (unit: Stat["unit"]) => fmtUnit(unit === "rows" || unit === "share" ? unit : "value");

/** What the member watches, in a few words: "source_system = app", "is_express null", "rows". */
function subject(f: F): string {
  const c = f.column ?? "";
  switch (f.test) {
    case "rows":
      return "rows";
    case "mix":
      return `${c} = ${f.value}`;
    case "nulls":
      return `${c} null`;
    case "extremes":
      return `${c} far out`;
    case "duplicates":
      return "duplicate rows";
    case "new values":
      return `new ${c} values`;
    case "level":
      return `median ${c}`;
    case "spread":
      return `IQR of ${c}`;
    default:
      return f.test_label;
  }
}

/** "0.03% (usually 34%)" */
function measured(s: Stat): string {
  const fu = fmtStat(s.unit);
  const was = !fin(s.usual) ? "" : s.usual === 0 ? " (none in the same window of earlier weeks)" : ` (usually ${fu(s.usual)})`;
  return `${fu(s.now)}${was}`;
}

// ------------------------------------------------------------------ the view
export function GroupDetail({ g, marks, tz, onPick, onDismissAll, onReopenAll, onPropose, onOpen, onOpenLoom, onSolo, onClose }: Props) {
  const ids = g.members.map((m) => m.f.id).join(",");
  const [ctxs, setCtxs] = useState<Record<string, FindingContext>>({});
  const [rels, setRels] = useState<Record<string, Relation[]>>({});
  const [contrast, setContrast] = useState<Contrast | null>(null);
  const [cErr, setCErr] = useState<string | null>(null);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // the bin whose rows are listed (null: the whole window)
  const [pickedBin, setPickedBin] = useState<[number, number] | null>(null);
  useEffect(() => {
    let live = true;
    setCtxs({});
    setRels({});
    setPickedBin(null);
    for (const m of g.members) {
      api.findingContext(m.f.id).then((c) => live && setCtxs((x) => ({ ...x, [m.f.id]: c }))).catch(() => {});
      api.related(m.f.id).then((r) => live && setRels((x) => ({ ...x, [m.f.id]: r.relations }))).catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps
  const pred = useMemo(() => groupPredicate(g), [g]);
  useEffect(() => {
    let live = true;
    setContrast(null);
    setCErr(null);
    api
      .contrast(pred)
      .then((c) => live && setContrast(c))
      .catch((e) => live && setCErr(String(e.message ?? e)));
    return () => {
      live = false;
    };
  }, [JSON.stringify(pred)]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setDismissing(null), [g.key]);

  // strongest first: the row count (the volume behind the rest), then by severity; mild ones last
  const stats = useMemo(() => {
    const out = g.members.map((m) => statOf(m, ctxs[m.f.id]) ?? ({ m, unit: "rows", now: null, usual: null, lo: null, hi: null, ratio: null, mild: false } as Stat));
    const rank = (s: Stat) => (s.m.f.test === "rows" ? 0 : s.mild ? 2 : 1);
    return out.sort((a, b) => rank(a) - rank(b) || b.m.f.severity - a.m.f.severity);
  }, [g, ctxs]);
  const allLoaded = g.members.every((m) => ctxs[m.f.id]);
  const over = useMemo(() => overlapping(g, marks).sort((p, q) => q.f.severity - p.f.severity), [g, marks]);
  const flagged = useMemo(() => {
    const out = new Map<string, string>();
    for (const m of g.members) if (m.f.column) out.set(m.f.column, `${m.f.test_label} ${fmtSeverity(m.f.severity)}`);
    const r = g.members.find((m) => m.f.test === "rows");
    if (r) out.set("(row rate / h)", `row count ${fmtSeverity(r.f.severity)}`);
    return out;
  }, [g]);
  const copy = () => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };
    navigator.clipboard?.writeText(window.location.href).then(done, () => window.prompt("Link to this group:", window.location.href));
  };
  const open = g.members.filter((m) => m.status === "open").length;

  return (
    <div className="detail finding-detail group-detail">
      <div className="detail-head">
        <i className="status-dot" style={{ background: g.members[0].color }} />
        <b className="fd-sev">{fmtSeverity(g.severity)}</b>
        <b>{g.members.length} findings</b>
        <span className="mono small">{g.table}</span>
        <span className="muted small">
          {fmtLocal(g.start, tz, g.grain)} → {fmtLocal(g.end - 1, tz, g.grain)} · {fmtDuration(g.end - g.start)}
        </span>
        <span className={`badge s-${g.status}`}>{STATUS_LABEL[g.status]}</span>
        <span className="spacer" />
        <div className="detail-actions">
          {dismissing !== null ? (
            <form
              className="dismiss-form"
              onSubmit={(e) => {
                e.preventDefault();
                onDismissAll(dismissing.trim());
                setDismissing(null);
              }}
            >
              <input autoFocus placeholder={`why are these ${open} ordinary? (optional)`} value={dismissing} onChange={(e) => setDismissing(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setDismissing(null))} />
              <button type="submit">Dismiss {open}</button>
              <button type="button" className="link" onClick={() => setDismissing(null)}>
                cancel
              </button>
            </form>
          ) : open ? (
            <button onClick={() => setDismissing("")} title="Judge every open finding of the group ordinary, with one reason (recorded per finding)">
              Dismiss all…
            </button>
          ) : (
            <button onClick={onReopenAll} title="Withdraw the dismissals: the findings are open again">
              Reopen all
            </button>
          )}
          {dismissing === null ? (
            <button className="primary" onClick={onPropose} title="Record the window as one anomaly; every finding of the group is attached">
              Propose as one anomaly…
            </button>
          ) : null}
          <button onClick={copy} title="Copy a link that opens this group">
            {copied ? "Copied ✓" : "Copy link"}
          </button>
          <button onClick={onOpen} title="Show the window's day on Daily Counts">
            Daily Counts ↗
          </button>
          <button onClick={onOpenLoom} title="Show the window's hours against the same hours in earlier weeks on Weekday Patterns">
            Weekday Patterns ↗
          </button>
          <button onClick={onClose} title="Close (Esc)">
            ×
          </button>
        </div>
      </div>
      <div className="gd-top">
        <Headline g={g} stats={stats} loaded={allLoaded} />
        <RatioChart stats={stats} loaded={allLoaded} onPick={onPick} />
      </div>
      <div className="detail-body fd-body">
        <section>
          <Multiples g={g} stats={stats} ctxs={ctxs} over={over} tz={tz} onPick={onPick} onSolo={onSolo} picked={pickedBin} onPickBin={setPickedBin} />
          <WindowRows g={g} bin={pickedBin} tz={tz} first={[...flagged.keys()].filter((c) => !c.startsWith("("))} onReset={() => setPickedBin(null)} />
        </section>
        <section>
          <Composition g={g} ctxs={ctxs} />
          <details className="gd-more" open={g.members.length <= 4}>
            <summary>
              <h4>Measured between them</h4>
            </summary>
            <Ties stats={stats} rels={rels} onPick={onPick} />
          </details>
          <details className="gd-more">
            <summary>
              <h4>
                All columns, the window vs {contrast?.ref_label ?? "a matched reference"}{" "}
                <span className="muted small">
                  the window against its reference; <span className="flagged-mark">●</span> flagged by the scan
                </span>
              </h4>
            </summary>
            {contrast?.ref_note ? <p className="warn small">{contrast.ref_note}</p> : null}
            {cErr ? <p className="err small">{cErr}</p> : null}
            {!contrast && !cErr ? <p className="muted small">Comparing the window with its reference…</p> : null}
            {contrast ? <ContrastTable rows={contrast.rows.slice(0, 14)} nSel={contrast.n_sel} onFocus={() => {}} flagged={flagged} /> : null}
          </details>
        </section>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 1. the sentence
/** What was measured, in one sentence: the volume first (when the row count is a member), then the strong
 * findings' numbers next to the same window in earlier weeks. Restates numbers; names no cause. */
function Headline({ g, stats, loaded }: { g: Group; stats: Stat[]; loaded: boolean }) {
  if (!loaded) return <p className="gd-headline muted">Measuring the window…</p>;
  const rows = stats.find((s) => s.m.f.test === "rows");
  const strong = stats.filter((s) => s.m.f.test !== "rows" && !s.mild);
  const mild = stats.filter((s) => s.mild);
  const dur = fmtDuration(g.end - g.start);
  return (
    <p className="gd-headline">
      {rows && fin(rows.now) ? (
        <>
          <b>{Math.round(rows.now).toLocaleString("en-US")} rows</b> arrived in {dur}
          {fin(rows.usual) ? <> (usually ~{Math.round(rows.usual).toLocaleString("en-US")})</> : null}.{strong.length ? " Among them: " : ""}
        </>
      ) : (
        <>In {dur} on {g.table}: </>
      )}
      {strong.map((s, i) => (
        <span key={s.m.f.id}>
          {i ? "; " : ""}
          <b>{subject(s.m.f)}</b> {measured(s)}
        </span>
      ))}
      {strong.length ? "." : ""}
      {mild.length ? (
        <span className="muted">
          {" "}
          Also flagged, but no more unusual than ordinary {g.grain === "hour" ? "hours" : "days"} around it: {mild.map((s) => subject(s.m.f)).join(", ")}.
        </span>
      ) : null}
    </p>
  );
}

// ------------------------------------------------------------------ 2. one shared axis
const LBL = 210; // label column
const VAL = 150; // value column

function Label({ s, onPick, extra }: { s: Stat; onPick: (f: F) => void; extra?: React.ReactNode }) {
  const f = s.m.f;
  return (
    <div className={`gd-label${s.mild ? " mild" : ""}`}>
      <button className="link gd-name" onClick={() => onPick(f)} title={`${f.text}\nclick to open the finding`}>
        <span className="gd-col">{f.test === "mix" ? `${f.column} = ${f.value}` : (f.column ?? "rows")}</span>
        <span className="gd-test">{f.test_label}</span>
      </button>
      <span className="gd-sev">{fmtSeverity(f.severity)}</span>
      {extra}
    </div>
  );
}

/** Every member on one log axis: its number in the window ÷ the same window in earlier weeks (median), with
 * the earlier weeks' own spread as a grey bar. Shares, counts and medians compare directly. */
function RatioChart({ stats, loaded, onPick }: { stats: Stat[]; loaded: boolean; onPick: (f: F) => void }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const on = stats.filter((s) => s.ratio !== null);
  const off = stats.filter((s) => s.ratio === null && loaded);
  const logs = on.map((s) => s.ratio!).filter((r) => r > 0 && Number.isFinite(r)).map((r) => Math.abs(Math.log10(r)));
  const D = Math.min(4, Math.max(1, Math.ceil(Math.max(0, ...logs))));
  const SLOT = 76; // "none" and "new" slots outside the axis
  const x0 = LBL + SLOT;
  const x1 = W - VAL - SLOT;
  const xl = (l: number) => x0 + ((Math.max(-D, Math.min(D, l)) + D) / (2 * D)) * (x1 - x0);
  const xr = (r: number) => (r === 0 ? LBL + SLOT / 2 - 8 : !Number.isFinite(r) ? W - VAL - SLOT / 2 + 8 : xl(Math.log10(r)));
  const RH = 30;
  const top = 18;
  const H = top + on.length * RH + 4;
  const ticks = Array.from({ length: 2 * D + 1 }, (_, i) => i - D);
  return (
    <div ref={ref} className="gd-ratio">
      <div className="section-head">
        <h4>
          How far from usual <span className="muted small">the window ÷ the same window in earlier weeks (median), log scale</span>
        </h4>
        <span className="spacer" />
        <Legend
          items={[
            { color: C_FIND, label: "the window", kind: "dot" },
            { color: C_USUAL, label: "earlier weeks' range", kind: "band" },
          ]}
        />
      </div>
      {!loaded ? null : (
        <div className="gd-plot">
          <svg width={W} height={H} className="fd-svg">
            {ticks.map((l) => (
              <g key={l}>
                <line x1={xl(l)} x2={xl(l)} y1={top - 4} y2={H - 2} stroke={l === 0 ? "#555a66" : C_GRID} strokeDasharray={l === 0 ? undefined : "2 3"} />
                <text x={xl(l)} y={10} textAnchor="middle" className="fd-axis">
                  {l === 0 ? "usual" : l < 0 ? `1/${fmtCompact(10 ** -l)}` : `×${fmtCompact(10 ** l)}`}
                </text>
              </g>
            ))}
            <text x={LBL + SLOT / 2 - 8} y={10} textAnchor="middle" className="fd-axis gd-slot">
              none now
            </text>
            <text x={W - VAL - SLOT / 2 + 8} y={10} textAnchor="middle" className="fd-axis gd-slot">
              new
            </text>
            <line x1={x0 - SLOT / 2 + 14} x2={x0 - SLOT / 2 + 14} y1={top - 4} y2={H - 2} stroke={C_GRID} />
            <line x1={x1 + SLOT / 2 - 14} x2={x1 + SLOT / 2 - 14} y1={top - 4} y2={H - 2} stroke={C_GRID} />
            {on.map((s, i) => {
              const y = top + i * RH + RH / 2;
              const r = s.ratio!;
              const u = s.usual;
              const band = fin(u) && u > 0 && fin(s.lo) && fin(s.hi) ? [xr(s.lo / u), xr(s.hi / u)] : null;
              const fu = fmtStat(s.unit);
              return (
                <g key={s.m.f.id}>
                  <title>{`${subject(s.m.f)}: ${measured(s)}\nearlier weeks: ${fu(s.lo)} … ${fu(s.hi)}${s.mild ? "\nno more unusual than ordinary bins around it" : ""}`}</title>
                  <rect x={LBL} y={y - RH / 2} width={W - LBL} height={RH} fill="transparent" />
                  {band ? <rect x={Math.min(band[0], band[1])} y={y - 3} width={Math.max(4, Math.abs(band[1] - band[0]))} height={6} rx={3} fill={C_USUAL} opacity={0.5} /> : null}
                  <line x1={xl(0)} x2={xr(r)} y1={y} y2={y} stroke={C_FIND} strokeWidth={1.5} opacity={s.mild ? 0.3 : 0.6} />
                  <circle cx={xr(r)} cy={y} r={5} fill={s.mild ? "var(--bg)" : C_FIND} stroke={s.mild ? C_FIND : "var(--bg)"} strokeWidth={2} />
                  <text x={W - VAL + 10} y={y + 4} className="fd-axis">
                    <tspan className="fd-strong">{fu(s.now)}</tspan> vs {fu(s.usual)}
                  </text>
                </g>
              );
            })}
          </svg>
          <div className="gd-labels" style={{ top }}>
            {on.map((s) => (
              <div key={s.m.f.id} style={{ height: RH }}>
                <Label s={s} onPick={onPick} />
              </div>
            ))}
          </div>
        </div>
      )}
      {off.length ? (
        <p className="muted small">
          Not on this axis (a median relative to the other entities is not a ratio):{" "}
          {off.map((s) => (
            <span key={s.m.f.id}>
              {subject(s.m.f)} {measured(s)}{" "}
            </span>
          ))}
        </p>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ 3. one time axis
/** The members on a shared time axis, each its own number on its own scale with its usual range; the window
 * in the accent colour, the rest quiet. A shared crosshair reads every row at one bin; click a bin for its rows. */
function Multiples({
  g,
  stats,
  ctxs,
  over,
  tz,
  onPick,
  onSolo,
  picked,
  onPickBin,
}: {
  g: Group;
  stats: Stat[];
  ctxs: Record<string, FindingContext>;
  over: Mark[];
  tz: string;
  onPick: (f: F) => void;
  onSolo: (f: F) => void;
  picked: [number, number] | null;
  onPickBin: (b: [number, number] | null) => void;
}) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [wide, setWide] = useState(false);
  const [showMild, setShowMild] = useState(false);
  const [hover, setHover] = useState<number | null>(null); // a time
  const shown = stats.filter((s) => !s.mild || showMild);
  const nMild = stats.filter((s) => s.mild).length;
  const loaded = g.members.map((m) => ctxs[m.f.id]).filter(Boolean);
  const bin = loaded[0]?.bin_ms ?? (g.grain === "hour" ? 3_600_000 : 86_400_000);
  const full: [number, number] = loaded.length ? [Math.min(...loaded.map((c) => c.t[0])), Math.max(...loaded.map((c) => c.t_end[c.t_end.length - 1]))] : [g.start, g.end];
  const pad = Math.max(g.end - g.start, 12 * bin);
  const range: [number, number] = wide ? full : [Math.max(full[0], g.start - pad), Math.min(full[1], g.end + pad)];
  const iw = Math.max(80, W - LBL - 12);
  const x = (t: number) => LBL + ((t - range[0]) / (range[1] - range[0])) * iw;
  const tOf = (px: number) => range[0] + ((px - LBL) / iw) * (range[1] - range[0]);
  const RH = 44;
  const LANE = 14;
  const lanes = over.filter((m) => m.f.end > range[0] && m.f.start < range[1]);
  const top = lanes.length * LANE + (lanes.length ? 6 : 0);
  const rowsY = top + shown.length * RH;
  const SH = 30;
  const H = rowsY + SH + 22;
  const ticks = timeTicks(range[0], range[1], iw, tz, g.grain);
  // rows per bin: from the row-count finding, else from any share finding
  const rowsSrc = (() => {
    const r = g.members.find((m) => m.f.test === "rows");
    if (r && ctxs[r.f.id]?.series) return { c: ctxs[r.f.id], n: ctxs[r.f.id].series!.value };
    const s = loaded.find((c) => c.series?.n);
    return s ? { c: s, n: s.series!.n } : null;
  })();
  const inRange = (c: FindingContext, i: number) => c.t_end[i] > range[0] && c.t[i] < range[1];
  const nMax = rowsSrc ? Math.max(1, ...rowsSrc.c.t.map((_, i) => (inRange(rowsSrc.c, i) && fin(rowsSrc.n[i]) ? (rowsSrc.n[i] as number) : 0))) : 1;
  const binAt = (c: FindingContext, t: number) => c.t.findIndex((s, i) => s <= t && t < c.t_end[i]);
  const hoverBin = hover !== null && rowsSrc ? binAt(rowsSrc.c, hover) : -1;
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setHover(px >= LBL && px <= LBL + iw ? tOf(px) : null);
  };
  const onClick = () => {
    if (hover === null) return;
    const c = rowsSrc?.c ?? loaded[0];
    if (!c) return;
    const i = binAt(c, hover);
    if (i >= 0) onPickBin([c.t[i], c.t_end[i]]);
  };
  const hx = hover !== null ? x(hover) : null;

  return (
    <div ref={ref} className="fd-chart gd-multi">
      <div className="section-head">
        <h4>
          On one time axis <span className="muted small">each its own number and scale · grey: its usual range · hover to read a bin, click for its rows</span>
        </h4>
        <span className="spacer" />
        <span className="seg small">
          <button className={!wide ? "active" : ""} onClick={() => setWide(false)}>
            window
          </button>
          <button className={wide ? "active" : ""} onClick={() => setWide(true)}>
            context
          </button>
        </span>
      </div>
      <div className="gd-plot">
        <svg width={W} height={H} className="fd-svg" onMouseMove={onMove} onMouseLeave={() => setHover(null)} onClick={onClick} style={{ cursor: hover !== null ? "pointer" : undefined }}>
          {/* the window, and the bin whose rows are listed */}
          <rect x={x(g.start)} width={Math.max(2, x(g.end) - x(g.start))} y={top} height={rowsY + SH - top} fill={C_FIND} opacity={0.08} />
          {picked && (picked[0] !== g.start || picked[1] !== g.end) ? (
            <rect x={x(picked[0])} width={Math.max(2, x(picked[1]) - x(picked[0]))} y={top} height={rowsY + SH - top} fill="none" stroke={C_DATA} strokeDasharray="3 2" />
          ) : null}
          {/* lanes: findings on this table that overlap the window without being in it */}
          {lanes.map((m, i) => {
            const a = Math.max(LBL, x(m.f.start));
            const b = Math.min(LBL + iw, x(m.f.end));
            return (
              <g
                key={m.f.id}
                className="gd-lane"
                onClick={(e) => {
                  e.stopPropagation();
                  onPick(m.f);
                }}
              >
                <title>{`${m.f.test_label}${m.f.column ? " · " + m.f.column : ""} ${fmtSeverity(m.f.severity)}: ${m.f.text}\noverlaps the window, not in the group · click to open`}</title>
                <rect x={a} y={i * LANE + 2} width={Math.max(2, b - a)} height={LANE - 4} rx={2} fill={m.color} opacity={0.28} />
                <text x={a + 4} y={i * LANE + 10.5} className="fd-axis gd-lane-text">
                  {m.f.test_label}
                  {m.f.column ? ` · ${m.f.column}` : ""} {fmtSeverity(m.f.severity)}
                </text>
              </g>
            );
          })}
          {lanes.length ? (
            <text x={LBL - 8} y={10.5} textAnchor="end" className="fd-axis">
              also here
            </text>
          ) : null}
          {shown.map((s, k) => {
            const m = s.m;
            const c = ctxs[m.f.id];
            const y0 = top + k * RH;
            if (!c) {
              return (
                <text key={m.f.id} x={LBL + 6} y={y0 + RH / 2} className="fd-axis">
                  loading…
                </text>
              );
            }
            const p = prepare(c, m.f);
            const idx = c.t.map((_, i) => i).filter((i) => inRange(c, i));
            let lo = Infinity;
            let hi = -Infinity;
            for (const i of idx) for (const v of [p.v[i], p.lo[i], p.hi[i]]) if (fin(v)) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
            if (!Number.isFinite(lo)) return null;
            if (p.unit !== "value") lo = Math.min(lo, 0);
            if (hi === lo) hi = lo + (Math.abs(lo) || 1);
            const yv = (v: number) => y0 + RH - 6 - ((v - lo) / (hi - lo)) * (RH - 14);
            const xs = idx.map((i) => x(Math.max(range[0], Math.min(range[1], p.tm[i]))));
            // the usual range as a smooth, quiet area through the bin centres
            const bandIdx = idx.filter((i) => fin(p.lo[i]) && fin(p.hi[i]));
            const band = bandIdx.length
              ? `M${bandIdx.map((i) => `${x(p.tm[i]).toFixed(1)},${yv(p.hi[i] as number).toFixed(1)}`).join("L")}L${[...bandIdx]
                  .reverse()
                  .map((i) => `${x(p.tm[i]).toFixed(1)},${yv(p.lo[i] as number).toFixed(1)}`)
                  .join("L")}Z`
              : "";
            const inWin = (i: number) => c.t_end[i] > g.start && c.t[i] < g.end;
            const winIdx = idx.filter((i, j) => inWin(i) || (idx[j + 1] !== undefined && inWin(idx[j + 1])) || (j > 0 && inWin(idx[j - 1])));
            const fu = fmtStat(s.unit);
            const ann = fin(s.now) ? `${fin(s.usual) ? `${fu(s.usual)} → ` : ""}${fu(s.now)}` : "";
            let peak = -1;
            for (const i of idx) if (inWin(i) && fin(p.z[i]) && (peak < 0 || Math.abs(p.z[i] as number) > Math.abs(p.z[peak] as number))) peak = i;
            const ax = x(g.end) + 8;
            const rightSide = ax + ann.length * 6.4 < LBL + iw;
            const col = s.mild ? C_DATA : C_FIND;
            return (
              <g key={m.f.id}>
                <line x1={LBL} x2={LBL + iw} y1={y0 + RH} y2={y0 + RH} stroke={C_GRID} />
                {band ? <path d={band} fill={C_USUAL} opacity={0.14} /> : null}
                <path d={linePath(xs, idx.map((i) => (fin(p.v[i]) ? yv(p.v[i] as number) : null)))} fill="none" stroke={C_QUIET} strokeWidth={1.25} />
                <path d={linePath(winIdx.map((i) => x(p.tm[i])), winIdx.map((i) => (fin(p.v[i]) ? yv(p.v[i] as number) : null)))} fill="none" stroke={col} strokeWidth={2} />
                {peak >= 0 && fin(p.v[peak]) ? <circle cx={x(p.tm[peak])} cy={yv(p.v[peak] as number)} r={3.5} fill={col} stroke="var(--bg)" strokeWidth={1.5} /> : null}
                {ann ? (
                  <text x={rightSide ? ax : x(g.start) - 8} y={y0 + RH / 2 + 4} textAnchor={rightSide ? "start" : "end"} className="fd-axis gd-ann">
                    {ann}
                  </text>
                ) : null}
              </g>
            );
          })}
          {/* rows per bin */}
          {rowsSrc ? (
            <g>
              <text x={LBL - 8} y={rowsY + 13} textAnchor="end" className="fd-axis">
                rows per {g.grain}
              </text>
              <text x={LBL - 8} y={rowsY + 25} textAnchor="end" className="fd-axis">
                max {fmtCompact(nMax)}
              </text>
              {rowsSrc.c.t.map((t, i) => {
                const v = rowsSrc.n[i];
                if (!inRange(rowsSrc.c, i) || !fin(v) || v <= 0) return null;
                const a = Math.max(LBL, x(t));
                const b = Math.min(LBL + iw, x(rowsSrc.c.t_end[i]));
                const h = Math.max(1, (v / nMax) * (SH - 6));
                const inside = rowsSrc.c.t_end[i] > g.start && t < g.end;
                return <rect key={i} x={a + 0.5} y={rowsY + SH - h} width={Math.max(1, b - a - 1)} height={h} rx={1} fill={inside ? C_FIND : C_QUIET} opacity={i === hoverBin ? 1 : inside ? 0.9 : 0.7} />;
              })}
            </g>
          ) : null}
          {ticks.map((tk) => (
            <text key={tk.t} x={x(tk.t)} y={H - 4} textAnchor="middle" className="fd-axis">
              {tk.label}
            </text>
          ))}
          {hx !== null ? <line x1={hx} x2={hx} y1={top} y2={rowsY + SH} stroke="#c9ccd3" strokeWidth={1} opacity={0.6} pointerEvents="none" /> : null}
        </svg>
        {/* labels as HTML: two lines, never cut */}
        <div className="gd-labels" style={{ top }}>
          {shown.map((s) => (
            <div key={s.m.f.id} style={{ height: RH }}>
              <Label
                s={s}
                onPick={onPick}
                extra={
                  <button className="link gd-out" onClick={() => onSolo(s.m.f)} title="Take it out of the group: listed on its own (kept across reruns)">
                    take out
                  </button>
                }
              />
            </div>
          ))}
        </div>
        {hover !== null && hx !== null ? <Crosshair t={hover} x={hx} W={W} stats={shown} ctxs={ctxs} rows={rowsSrc} tz={tz} grain={g.grain} /> : null}
      </div>
      {nMild ? (
        <button className="link small gd-mild" onClick={() => setShowMild(!showMild)}>
          {showMild ? "▾ hide" : "▸ show"} {nMild} more, no more unusual than ordinary {g.grain === "hour" ? "hours" : "days"} around it:{" "}
          {stats
            .filter((s) => s.mild)
            .map((s) => `${subject(s.m.f)} ${fmtSeverity(s.m.f.severity)}`)
            .join(", ")}
        </button>
      ) : null}
    </div>
  );
}

function Crosshair({
  t,
  x,
  W,
  stats,
  ctxs,
  rows,
  tz,
  grain,
}: {
  t: number;
  x: number;
  W: number;
  stats: Stat[];
  ctxs: Record<string, FindingContext>;
  rows: { c: FindingContext; n: (number | null)[] } | null;
  tz: string;
  grain: Group["grain"];
}) {
  const at = (c: FindingContext) => c.t.findIndex((s, i) => s <= t && t < c.t_end[i]);
  const ri = rows ? at(rows.c) : -1;
  const left = x + 14 + 250 > W ? x - 14 - 250 : x + 14;
  return (
    <div className="fd-tip gd-tip" style={{ left, top: 4 }}>
      <div className="muted">{ri >= 0 && rows ? fmtLocal(rows.c.t[ri], tz, grain) : fmtLocal(t, tz, grain)}</div>
      {ri >= 0 && rows && fin(rows.n[ri]) ? (
        <div className="fd-tip-row">
          <span>rows</span>
          <b>{fmtCount(rows.n[ri] as number)}</b>
        </div>
      ) : null}
      {stats.map((s) => {
        const c = ctxs[s.m.f.id];
        if (!c || s.m.f.test === "rows") return null;
        const i = at(c);
        if (i < 0) return null;
        const p = prepare(c, s.m.f);
        const fu = fmtUnit(p.unit);
        return (
          <div key={s.m.f.id} className="fd-tip-row">
            <span>{subject(s.m.f)}</span>
            <span>
              <b>{fu(p.v[i])}</b> <span className="muted">usual {fu(p.c[i])}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Example rows of the window, or of the bin clicked in the chart. */
function WindowRows({ g, bin, tz, first, onReset }: { g: Group; bin: [number, number] | null; tz: string; first: string[]; onReset: () => void }) {
  const [s, e] = bin ?? [g.start, g.end];
  const [res, setRes] = useState<{ key: string; columns: string[]; rows: (string | number | boolean | null)[][]; n: number } | null>(null);
  const key = `${g.table}|${s}|${e}`;
  useEffect(() => {
    let live = true;
    api
      .sample(g.table, s, e, first)
      .then((r) => live && setRes({ key, ...r }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const r = res && res.key === key ? res : null;
  const isWindow = !bin || (s === g.start && e === g.end);
  const asCtx = { examples: { columns: r?.columns ?? [], rows: r?.rows ?? [], note: "", highlight: null } } as unknown as FindingContext;
  return (
    <div className="gd-rows">
      <div className="section-head">
        <h4>
          Rows {isWindow ? "in the window" : `in ${fmtLocal(s, tz, g.grain)}`}{" "}
          <span className="muted small">
            {r ? `a sample of ${r.n.toLocaleString("en-US")}` : "loading…"}
            {isWindow ? " · click a bin in the chart for its rows" : ""}
          </span>
        </h4>
        <span className="spacer" />
        {!isWindow ? (
          <button className="link small" onClick={onReset}>
            back to the window
          </button>
        ) : null}
      </div>
      {r ? <Examples ctx={asCtx} bare /> : null}
    </div>
  );
}

// ------------------------------------------------------------------ side: composition, ties
type Cats = Extract<NonNullable<FindingContext["breakdown"]>, { kind: "cats" | "entities" }>;

/** What the window's rows are made of: for each column a category-mix finding is about, its value shares in
 * the window next to the same window in earlier weeks. */
function Composition({ g, ctxs }: { g: Group; ctxs: Record<string, FindingContext> }) {
  const seen = new Set<string>();
  const parts: { m: Mark; b: Cats }[] = [];
  for (const m of g.members) {
    if (m.f.test !== "mix" || !m.f.column || seen.has(m.f.column)) continue;
    const b = ctxs[m.f.id]?.breakdown;
    if (!b || (b.kind !== "cats" && b.kind !== "entities")) continue;
    seen.add(m.f.column);
    parts.push({ m, b });
  }
  if (!parts.length) return null;
  return (
    <div className="gd-comp">
      <div className="section-head">
        <h4>
          What the window's rows are made of <span className="muted small">the columns a category-mix finding is about</span>
        </h4>
      </div>
      {parts.map(({ m, b }) => (
        <Paired key={m.f.id} b={{ ...b, items: b.items.slice(0, 8) }} f={m.f} />
      ))}
    </div>
  );
}

/** What is measured between the members: shared flagged rows, and whether leaving one's rows out moves the
 * other's number. Pairs with nothing measured are left blank. */
function Ties({ stats, rels, onPick }: { stats: Stat[]; rels: Record<string, Relation[]>; onPick: (f: F) => void }) {
  const ms = stats.map((s) => s.m);
  const done = ms.filter((m) => rels[m.f.id]).length;
  const cell = (a: Mark, b: Mark): { text: string; title: string; strong: boolean } | null => {
    const r = (rels[a.f.id] ?? []).find((x) => x.id === b.f.id);
    if (!r) return null;
    const parts: string[] = [];
    let text = "";
    if (r.rows && r.rows.shared > 0) {
      text = `${fmtCompact(r.rows.shared)} row${r.rows.shared === 1 ? "" : "s"}`;
      parts.push(`${r.rows.shared.toLocaleString("en-US")} flagged rows in common`);
    }
    if (r.this_without_other) {
      const v = withoutVerdict(r.this_without_other);
      parts.push(`${subject(a.f)} without the other's rows: ${v.text}`);
      if (v.moved && !text) text = "moves";
    }
    return { text: text || "·", title: parts.join("\n") || "nothing measured between them", strong: isStrong(r) };
  };
  return (
    <>
      <p className="muted small">
        {done < ms.length
          ? `measuring ${done}/${ms.length}…`
          : "Row: the finding. Column: the other, whose rows it shares or that are left out of it. “moves”: without them it is back in its usual range."}
      </p>
      <table className="grid small gd-ties">
        <thead>
          <tr>
            <th />
            {ms.map((m, j) => (
              <th key={m.f.id} title={subject(m.f)}>
                {j + 1}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ms.map((a, i) => (
            <tr key={a.f.id}>
              <td className="nowrap">
                <span className="muted">{i + 1}</span>{" "}
                <button className="link" onClick={() => onPick(a.f)}>
                  {subject(a.f)}
                </button>
              </td>
              {ms.map((b) => {
                if (a === b) return <td key={b.f.id} className="gd-self" />;
                const c = cell(a, b);
                return (
                  <td key={b.f.id} className={`num${c?.strong ? " gd-strong" : " muted"}`} title={c?.title ?? "not measured (different windows, or no rows to compare)"}>
                    {c ? c.text : ""}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
