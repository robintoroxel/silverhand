// Selected vs. reference distributions: a compact strip per contrast row, and a detail view.
// Numeric: shared bins (reference in grey, selection as an outline), plus slots for values below / above
// the column's robust range and for nulls. Categorical: paired share bars per value.

import type { CategoricalDist, NumericDist } from "../api";
import { fmtNum, fmtPct } from "../format";

export const SEL = "#fab84d";
const REF = "#6b7080";
const NEW = "#ff5a5a";

type Dist = NumericDist | CategoricalDist;

// ------------------------------------------------------------------ strip
export function DistStrip({ dist, w = 180, h = 26 }: { dist: Dist; w?: number; h?: number }) {
  return (
    <svg className="dist-strip" width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
      {dist.type === "numeric" ? <NumStrip d={dist} w={w} h={h} /> : <CatStrip d={dist} w={w} h={h} />}
    </svg>
  );
}

const SLOT = 7;

/** Height for a share in a side slot: sqrt so a few rows still show. */
const slotH = (share: number, h: number) => (share > 0 ? Math.max(1.5, Math.sqrt(share) * h) : 0);

function Slot({ x, sel, ref, h, title, alarm }: { x: number; sel: number; ref: number; h: number; title: string; alarm?: boolean }) {
  const hs = slotH(sel, h - 2);
  const hr = slotH(ref, h - 2);
  return (
    <g>
      <title>{`${title}: ${fmtPct(sel, 2)} selected vs ${fmtPct(ref, 2)} reference`}</title>
      <rect x={x} y={1} width={SLOT} height={h - 2} fill="#20232a" />
      <rect x={x} y={h - 1 - hr} width={SLOT} height={hr} fill={REF} opacity={0.6} />
      <rect x={x + 1.5} y={h - 1 - hs} width={SLOT - 3} height={hs} fill={alarm ? NEW : SEL} />
    </g>
  );
}

function stepPath(vals: number[], x0: number, bw: number, h: number, ymax: number, close: boolean): string {
  const y = (v: number) => h - 1 - (v / ymax) * (h - 3);
  let p = `M${x0},${close ? h - 1 : y(vals[0])}`;
  vals.forEach((v, i) => {
    p += ` L${x0 + i * bw},${y(v)} L${x0 + (i + 1) * bw},${y(v)}`;
  });
  if (close) p += ` L${x0 + vals.length * bw},${h - 1} Z`;
  return p;
}

function NumStrip({ d, w, h }: { d: NumericDist; w: number; h: number }) {
  if (!d.edges.length) return null;
  const x0 = SLOT + 2;
  const x1 = w - 2 * SLOT - 6;
  const bw = (x1 - x0) / d.sel.length;
  const ymax = Math.max(1e-9, ...d.sel, ...d.ref);
  const alarm = (i: 0 | 1) => (i === 0 ? d.under : d.over)[0] > 3 * (i === 0 ? d.under : d.over)[1] + 0.002;
  return (
    <>
      <Slot x={0} sel={d.under[0]} ref={d.under[1]} h={h} title={`below ${fmtNum(d.edges[0])}`} alarm={alarm(0)} />
      <path d={stepPath(d.ref, x0, bw, h, ymax, true)} fill={REF} opacity={0.55} />
      <path d={stepPath(d.sel, x0, bw, h, ymax, false)} fill="none" stroke={SEL} strokeWidth={1.25} />
      <line x1={x0} x2={x1} y1={h - 0.5} y2={h - 0.5} stroke="#3a3e48" />
      <Slot x={x1 + 2} sel={d.over[0]} ref={d.over[1]} h={h} title={`above ${fmtNum(d.edges[d.edges.length - 1])}`} alarm={alarm(1)} />
      <Slot x={x1 + SLOT + 6} sel={d.null[0]} ref={d.null[1]} h={h} title="null" alarm={d.null[0] > 2 * d.null[1] + 0.01} />
    </>
  );
}

function CatStrip({ d, w, h }: { d: CategoricalDist; w: number; h: number }) {
  const items = d.items;
  const x1 = w - SLOT - 4;
  const cw = x1 / Math.max(items.length, 1);
  const ymax = Math.max(1e-9, ...items.flatMap((it) => [it.sel, it.ref]));
  const bh = (v: number) => (v > 0 ? Math.max(1, (v / ymax) * (h - 3)) : 0);
  return (
    <>
      {items.map((it, i) => {
        const x = i * cw;
        const bwid = Math.max(1, cw / 2 - 1);
        return (
          <g key={it.value}>
            <title>{`${it.value}: ${fmtPct(it.ref, 1)} → ${fmtPct(it.sel, 1)}${it.new ? " (new)" : ""}`}</title>
            <rect x={x} y={0} width={cw} height={h} fill="transparent" />
            <rect x={x + 0.5} y={h - 1 - bh(it.ref)} width={bwid} height={bh(it.ref)} fill={REF} opacity={0.7} />
            <rect x={x + 0.5 + bwid} y={h - 1 - bh(it.sel)} width={bwid} height={bh(it.sel)} fill={it.new ? NEW : SEL} />
          </g>
        );
      })}
      <line x1={0} x2={x1} y1={h - 0.5} y2={h - 0.5} stroke="#3a3e48" />
      <Slot x={x1 + 4} sel={d.null[0]} ref={d.null[1]} h={h} title="null" alarm={d.null[0] > 2 * d.null[1] + 0.01} />
    </>
  );
}

// ------------------------------------------------------------------ detail
export function DistDetail({ dist, column, nSel }: { dist: Dist; column: string; nSel: number }) {
  return (
    <div className="dist-detail">
      {dist.type === "numeric" ? <NumDetail d={dist} column={column} nSel={nSel} /> : <CatDetail d={dist} />}
    </div>
  );
}

const W = 460;
const H = 130;
const PAD = { l: 34, r: 8, t: 8, b: 20 };

function axisTicks(d: NumericDist): { x: number; label: string }[] {
  const e = d.edges;
  const n = e.length - 1;
  const pick = [0, Math.round(n / 4), Math.round(n / 2), Math.round((3 * n) / 4), n];
  const val = (i: number) => (d.scale === "int" ? e[i] + 0.5 : e[i]);
  return [...new Set(pick)].map((i) => ({ x: i / n, label: fmtNum(Math.min(val(i), d.scale === "int" ? e[n] - 0.5 : e[n]), 3) }));
}

function NumDetail({ d, column, nSel }: { d: NumericDist; column: string; nSel: number }) {
  if (!d.edges.length) return <div className="muted">no non-null values</div>;
  const iw = W - PAD.l - PAD.r - 2 * (SLOT + 6) - SLOT - 8;
  const x0 = PAD.l + SLOT + 6;
  const bw = iw / d.sel.length;
  const ymax = Math.max(1e-9, ...d.sel, ...d.ref);
  const hh = H - PAD.t - PAD.b;
  const toX = (v: number) => {
    const e = d.edges;
    const lo = e[0];
    const hi = e[e.length - 1];
    const f = d.scale === "log" ? Math.log(v / lo) / Math.log(hi / lo) : (v - lo) / (hi - lo);
    return x0 + Math.max(0, Math.min(1, f)) * iw;
  };
  const xOver = x0 + iw + 6;
  const xNull = xOver + SLOT + 8;
  return (
    <div className="dist-detail-row">
      <div>
        <div className="dist-title">
          <span className="mono">{column}</span> <span className="muted">share of rows per bin{d.scale === "log" ? " (log bins)" : d.scale === "int" ? " (one bin per value)" : ""}</span>
        </div>
        <svg width={W} height={H}>
          <g transform={`translate(0, ${PAD.t})`}>
            <Slot x={PAD.l} sel={d.under[0]} ref={d.under[1]} h={hh} title={`below ${fmtNum(d.edges[0])}`} alarm={d.under[0] > 3 * d.under[1] + 0.002} />
            <path d={stepPath(d.ref, x0, bw, hh, ymax, true)} fill={REF} opacity={0.55} />
            <path d={stepPath(d.sel, x0, bw, hh, ymax, false)} fill="none" stroke={SEL} strokeWidth={1.5} />
            {(d.rug ?? []).map((v, i) => (
              <line key={i} x1={toX(v)} x2={toX(v)} y1={hh + 1} y2={hh + 6} stroke={SEL} opacity={0.8} />
            ))}
            <line x1={x0} x2={x0 + iw} y1={hh + 0.5} y2={hh + 0.5} stroke="#555a66" />
            <Slot x={xOver} sel={d.over[0]} ref={d.over[1]} h={hh} title={`above ${fmtNum(d.edges[d.edges.length - 1])}`} alarm={d.over[0] > 3 * d.over[1] + 0.002} />
            <Slot x={xNull} sel={d.null[0]} ref={d.null[1]} h={hh} title="null" alarm={d.null[0] > 2 * d.null[1] + 0.01} />
            <text x={PAD.l - 4} y={8} className="axis" textAnchor="end">
              {fmtPct(ymax, 0)}
            </text>
            <text x={PAD.l - 4} y={hh} className="axis" textAnchor="end">
              0
            </text>
            {axisTicks(d).map((t, i, all) => (
              <text key={i} x={x0 + t.x * iw} y={hh + 15} className="axis" textAnchor={i === 0 ? "start" : i === all.length - 1 ? "end" : "middle"}>
                {t.label}
              </text>
            ))}
            <text x={PAD.l + SLOT / 2} y={hh + 15} className="axis" textAnchor="middle">
              &lt;
            </text>
            <text x={xOver + SLOT / 2} y={hh + 15} className="axis" textAnchor="middle">
              &gt;
            </text>
            <text x={xNull + SLOT / 2} y={hh + 15} className="axis" textAnchor="middle">
              ∅
            </text>
          </g>
        </svg>
        <div className="dist-legend small">
          <i style={{ background: REF }} /> reference <i style={{ background: SEL }} /> selected
          {d.under[0] + d.over[0] > 0 ? (
            <span className="muted">
              {" "}
              · outside the usual range: {fmtPct(d.under[0] + d.over[0], 1)} vs {fmtPct(d.under[1] + d.over[1], 2)}
              {d.range ? ` (selected min ${fmtNum(d.range[0])}, max ${fmtNum(d.range[1])})` : ""}
            </span>
          ) : null}
          {d.rug ? <span className="muted"> · ticks: all {nSel} selected values</span> : null}
        </div>
      </div>
      {d.shift ? <ShiftPlot s={d.shift} /> : <div className="muted small">too few rows for a shift function</div>}
    </div>
  );
}

const SW = 300;

function ShiftPlot({ s }: { s: NonNullable<NumericDist["shift"]> }) {
  const hh = H - PAD.t - PAD.b;
  const all = [...s.lo, ...s.hi, ...s.diff, 0];
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (hi - lo < 1e-12) {
    lo -= 1;
    hi += 1;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const x = (q: number) => PAD.l + 6 + ((q - 0.05) / 0.9) * (SW - PAD.l - PAD.r - 12);
  const y = (v: number) => hh - ((v - lo) / (hi - lo)) * hh;
  const band =
    s.q.map((q, i) => `${i ? "L" : "M"}${x(q)},${y(s.hi[i])}`).join(" ") +
    " " +
    [...s.q].reverse().map((q, j) => `L${x(q)},${y(s.lo[s.q.length - 1 - j])}`).join(" ") +
    " Z";
  return (
    <div>
      <div className="dist-title">
        shift function <span className="muted">selected − reference, per quantile</span>
      </div>
      <svg width={SW} height={H}>
        <g transform={`translate(0, ${PAD.t})`}>
          <path d={band} fill={SEL} opacity={0.18} />
          <line x1={x(0.05)} x2={x(0.95)} y1={y(0)} y2={y(0)} stroke="#555a66" strokeDasharray="3 3" />
          <polyline points={s.q.map((q, i) => `${x(q)},${y(s.diff[i])}`).join(" ")} fill="none" stroke={SEL} strokeWidth={1.5} />
          {s.q.map((q, i) => (
            <circle key={q} cx={x(q)} cy={y(s.diff[i])} r={2.5} fill={SEL}>
              <title>{`p${Math.round(q * 100)}: ${fmtNum(s.sel[i])} vs ${fmtNum(s.ref[i])} (Δ ${fmtNum(s.diff[i])})`}</title>
            </circle>
          ))}
          <text x={PAD.l - 2} y={y(hi - pad) + 8} className="axis" textAnchor="end">
            {fmtNum(hi - pad, 2)}
          </text>
          <text x={PAD.l - 2} y={y(0) + 3} className="axis" textAnchor="end">
            0
          </text>
          <text x={PAD.l - 2} y={y(lo + pad)} className="axis" textAnchor="end">
            {fmtNum(lo + pad, 2)}
          </text>
          {[0.05, 0.5, 0.95].map((q) => (
            <text key={q} x={x(q)} y={hh + 15} className="axis" textAnchor="middle">
              p{Math.round(q * 100)}
            </text>
          ))}
        </g>
      </svg>
      <div className="dist-legend small muted">{shiftReading(s)}</div>
    </div>
  );
}

/** One-line reading of the shift function's shape. */
export function shiftReading(s: NonNullable<NumericDist["shift"]>): string {
  const n = s.q.length;
  const mid = s.q.indexOf(0.5);
  const sig = s.diff.map((d, i) => s.lo[i] > 0 || s.hi[i] < 0);
  if (!sig.some(Boolean)) return "Within noise at every quantile: no clear shift.";
  const spread = Math.abs(s.ref[n - 2] - s.ref[1]) || Math.abs(s.ref[n - 1] - s.ref[0]) || 1; // reference p10–p90
  const maxAbs = Math.max(...s.diff.map(Math.abs));
  if (maxAbs < 0.05 * spread)
    return `Detectable but small: at most ${fmtNum(maxAbs, 3)}, ${fmtPct(maxAbs / spread, 1)} of the reference's p10–p90 range.`;
  const ends = sig[0] || sig[n - 1];
  const centre = sig.slice(2, n - 2).some(Boolean);
  if (ends && !centre) return "Only the tails differ: outliers or a heavier tail, the bulk is unchanged.";
  const ratio = s.ref[mid] !== 0 ? s.sel[mid] / s.ref[mid] : NaN;
  if (centre && isFinite(ratio) && (ratio > 3 || (ratio > 0 && ratio < 1 / 3)))
    return `About ×${fmtNum(ratio, 2)} at the median: looks like a unit or scale change (cents, Pa vs hPa, °F, …).`;
  const slope = s.diff[n - 2] - s.diff[1];
  const level = s.diff[mid];
  if (Math.abs(slope) < 0.5 * Math.abs(level)) return `Roughly flat: a level shift of about ${fmtNum(level, 3)}.`;
  return slope > 0
    ? "Rising: the selection is more spread out (scale change, mixed units or a wider range)."
    : "Falling: the selection is more concentrated (stuck or clipped values, a narrower range).";
}

function CatDetail({ d }: { d: CategoricalDist }) {
  const max = Math.max(1e-9, ...d.items.flatMap((i) => [i.sel, i.ref]), d.null[0], d.null[1]);
  const rows = [...d.items, { value: "∅ null", sel: d.null[0], ref: d.null[1], new: false }];
  return (
    <div>
      <div className="dist-title muted">share of rows per value</div>
      <table className="cat-detail">
        <tbody>
          {rows.map((it) => (
            <tr key={it.value}>
              <td className="mono">
                {it.value.length > 26 ? it.value.slice(0, 25) + "…" : it.value}
                {it.new ? <span className="warn"> new</span> : null}
              </td>
              <td>
                <div className="cat-bars">
                  <i style={{ width: `${(it.ref / max) * 100}%`, background: REF }} />
                  <i style={{ width: `${(it.sel / max) * 100}%`, background: it.new ? NEW : SEL }} />
                </div>
              </td>
              <td className="num">
                {fmtPct(it.ref, 1)} → <b>{fmtPct(it.sel, 1)}</b>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
