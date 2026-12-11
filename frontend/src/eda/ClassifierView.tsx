// Classifier two-sample test in the detail view: a verdict, the per-row score over time (like T²/Q),
// which columns drive it, and plain rules that describe the selected rows, each a click away as a filter.

import type { Classify, ClassifyRule, WhereClause } from "../api";
import type { Mark } from "./findingTicks";
import { fmtNum, fmtPct } from "../format";
import { ScorePlot, WINDOW_COLORS } from "./PcaPlot";

/** A likelihood ratio from a log-odds score: ×40, ×1/8. */
export function fmtRatio(logodds: number): string {
  const r = Math.exp(logodds);
  if (r >= 1) return `×${fmtNum(r, r < 10 ? 2 : 3)}`;
  return `×1/${fmtNum(1 / r, 1 / r < 10 ? 2 : 3)}`;
}

/** "amount > 316", "status = CANCELLED", "country ∈ {fr, de, +3}" */
export function fmtClause(w: WhereClause): string {
  if (w.derived) return `${w.column} ${w.op === "gt" ? ">" : "≤"} ${fmtNum(Number(w.value))}× the others' change`;
  if (w.relative) {
    const v = Number(w.value);
    const sign = v >= 0 ? "+" : "−";
    return `${w.column} ${w.op === "gt" ? ">" : "≤"} others ${sign} ${fmtNum(Math.abs(v))}`;
  }
  const vals = (w.values ?? []).map(String);
  const list = vals.length > 4 ? `${vals.slice(0, 4).join(", ")}, +${vals.length - 4}` : vals.join(", ");
  switch (w.op) {
    case "gt":
      return `${w.column} > ${fmtNum(Number(w.value))}`;
    case "ge":
      return `${w.column} ≥ ${fmtNum(Number(w.value))}`;
    case "lt":
      return `${w.column} < ${fmtNum(Number(w.value))}`;
    case "le":
      return `${w.column} ≤ ${fmtNum(Number(w.value))}`;
    case "is_null":
      return `${w.column} is empty`;
    case "not_null":
      return `${w.column} is set`;
    case "not_in":
      return `${w.column} not in {${list}}`;
    case "eq":
      return `${w.column} = ${w.value}`;
    default:
      return vals.length === 1 ? `${w.column} = ${vals[0]}` : `${w.column} in {${list}}`;
  }
}

const VERDICT_CLASS: Record<Classify["verdict"], string> = {
  "clearly different": "v-strong",
  "slightly different": "v-weak",
  "within normal variation": "v-none",
  "no different from normal": "v-none",
};

const VERDICT_HINT: Record<Classify["verdict"], string> = {
  "clearly different": "far more separable from its reference than comparable periods are",
  "slightly different": "somewhat more separable from its reference than comparable periods are",
  "within normal variation": "differs from its reference, but no more than comparable ordinary periods do",
  "no different from normal": "the model cannot tell it from its reference better than chance",
};

export function ClassifierView({
  res,
  marks,
  onFocus,
  onApplyRule,
}: {
  res: Classify;
  marks?: Mark[];
  onFocus: (c: string | null) => void;
  onApplyRule: (r: ClassifyRule) => void;
}) {
  const maxShare = Math.max(...res.contributions.map((c) => c.share), 0.01);
  const panel = {
    label: "score",
    note: `how much more likely each row is under the selection than the reference, log scale · limit ${fmtRatio(res.limit)} (α=${res.alpha})`,
    limit: res.limit,
    values: res.windows.map((w) => w.score),
    log: false,
  };
  return (
    <div>
      <div className="verdict">
        <b className={VERDICT_CLASS[res.verdict]} title={VERDICT_HINT[res.verdict]}>
          {res.verdict[0].toUpperCase() + res.verdict.slice(1)}
        </b>
        <span className="muted small">
          AUC {res.auc.toFixed(3)} · chance gives up to {res.chance_auc.toFixed(3)} (99%) · {res.n_sel_used.toLocaleString()}
          {res.n_sel_used < res.n_sel ? ` of ${res.n_sel.toLocaleString()}` : ""} selected vs. {res.n_ref.toLocaleString()} rows of{" "}
          {res.ref_label || "the reference"}
          {res.note ? ` · ${res.note}` : ""}
        </span>
      </div>
      <div className="muted small">
        {res.placebos.length ? (
          <span title="Separation = mean score of selected rows minus mean score of reference rows (nats); comparable periods have the same length, nearby, each against its own reference">
            separation {fmtNum(res.divergence, 2)} vs. up to {fmtNum(res.typical_divergence ?? 0, 2)} · rows above limit {fmtPct(res.share_above, 1)} vs. up to{" "}
            {fmtPct(res.typical_share_above ?? 0, 1)} in {res.placebos.length} comparable period{res.placebos.length > 1 ? "s" : ""}
          </span>
        ) : (
          <span>no comparable periods to calibrate against (open-ended selection or too little data)</span>
        )}
        {res.relative_to ? (
          <span title="Shared context such as weather cancels in the median of all values at the same moment; each value is then compared with its own past">
            {" "}
            · numeric columns relative to the other {res.relative_to} values at the same moment; "Δ": change from the previous reading
          </span>
        ) : null}
      </div>
      <ScorePlot windows={res.windows} panels={[panel]} height={150} marks={marks} />
      <div className="pca-bottom">
        <table className="grid">
          <thead>
            <tr>
              <th>window</th>
              <th>rows</th>
              <th title="Share of rows whose score is above the limit; by construction α of normal rows are">&gt; limit</th>
              <th title="Median score: how much more likely a typical row is under the selection">median</th>
            </tr>
          </thead>
          <tbody>
            {res.windows.map((w) => (
              <tr key={w.name}>
                <td style={{ color: `rgb(${WINDOW_COLORS[w.name].map((v) => v * 255).join(",")})` }}>{w.name}</td>
                <td className="num">{w.n.toLocaleString()}</td>
                <td className="num">{fmtPct(w.share_above, 1)}</td>
                <td className="num">{w.median_score === null ? "–" : fmtRatio(w.median_score)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="contrib">
          <div className="muted small" title="Each selected row's score split exactly across columns (TreeSHAP), averaged over the selection">
            what makes the selection different
          </div>
          {res.contributions
            .filter((c) => c.share > 0.005)
            .map((c) => (
              <div key={c.column} className="contrib-row" onMouseEnter={() => onFocus(c.column)} onMouseLeave={() => onFocus(null)}>
                <span className="mono">{c.column}</span>
                <div className="bar">
                  <i style={{ width: `${(c.share / maxShare) * 100}%` }} />
                  <span>
                    {fmtPct(c.share)} · {fmtRatio(c.logodds)}
                  </span>
                </div>
              </div>
            ))}
        </div>
      </div>
      {res.rules.length ? (
        <div className="rules">
          <div className="muted small">rows that describe the selection</div>
          {res.rules.map((r, i) => (
            <div key={i} className="rule">
              <span className="rule-text">{r.where.map(fmtClause).join(" and ")}</span>
              <span className="muted small" title={`checked on the ${r.checked}`}>
                {fmtPct(r.sel_share)} of selected rows · {fmtPct(r.ref_share, 1)} of reference · ×{fmtNum(r.lift, 2)}
              </span>
              {r.applicable ? (
                <button className="link" onClick={() => onApplyRule(r)} title="Add these conditions to the selection as filters">
                  show these rows
                </button>
              ) : (
                <span className="muted small" title={`A condition compares with the other ${res.relative_to} values at the same moment, which a selection filter cannot express`}>
                  relative to other {res.relative_to} values
                </span>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {res.excluded.length ? (
        <div className="muted small excluded">
          left out: {res.excluded.map((e) => `${e.column} (${e.reason})`).join(" · ")}
        </div>
      ) : null}
    </div>
  );
}
