// EDA detail view: how does the selection differ from the rest?

import { Fragment, useEffect, useMemo, useState } from "react";
import { api, type Classify, type Catalog, type Contrast, type ContrastRow, type Pca, type Predicate, type TableInfo } from "../api";
import type { Mark } from "./findingTicks";
import { DistDetail, DistStrip } from "./Dist";
import { fmtDuration, fmtNum, fmtPct, fmtTime } from "../format";
import { PcaPlot, WINDOW_COLORS } from "./PcaPlot";
import { ClassifierView, fmtClause } from "./ClassifierView";

interface Props {
  catalog: Catalog;
  predicate: Predicate;
  onChange: (p: Predicate | null) => void;
  onFocus: (column: string | null) => void;
  onPropose: (ctx: { contrast: Contrast | null; pca: Pca | null }) => void;
  /** open the propose dialog by itself as soon as the contrast for this selection is in (a "Propose as anomaly" link) */
  autoPropose?: boolean;
  /** Reports the reference windows so the timeline can shade them. */
  onRef: (r: { table: string; windows: [number, number][] } | null) => void;
  /** The scan's findings on the selection's table, ticked on the score plots. */
  marks?: Mark[];
}

const ms = (s: string | null | undefined) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : NaN);

export function DetailPanel({ catalog, predicate, onChange, onFocus, onPropose, onRef, marks, autoPropose }: Props) {
  const table = catalog.tables.find((t) => t.name === predicate.table)!;
  const [pivot, setPivot] = useState<string>("");
  const [contrast, setContrast] = useState<Contrast | null>(null);
  useEffect(() => {
    onRef(contrast && contrast.ref_windows.length ? { table: contrast.table, windows: contrast.ref_windows } : null);
  }, [contrast, onRef]);
  useEffect(() => () => onRef(null), [onRef]);
  const [pca, setPca] = useState<Pca | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [clf, setClf] = useState<Classify | null>(null);
  const [tab, setTab] = useState<"classifier" | "pca">("classifier");
  const [loading, setLoading] = useState({ c: false, p: false, k: false });
  const [pcaOpts, setPcaOpts] = useState({ var_target: 0.9, alpha: 0.01, ref_len_factor: 1 });
  const key = JSON.stringify(predicate);
  const [contrastKey, setContrastKey] = useState<string | null>(null); // the selection the contrast belongs to
  useEffect(() => {
    if (autoPropose && contrast && contrastKey === key) onPropose({ contrast, pca });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPropose, contrast, contrastKey, key]);

  useEffect(() => {
    let live = true;
    setLoading((l) => ({ ...l, c: true }));
    const t = setTimeout(() => {
      api
        .contrast(predicate, pivot || null)
        .then((c) => live && (setContrast(c), setContrastKey(key), setErr(null)))
        .catch((e) => live && setErr(String(e.message ?? e)))
        .finally(() => live && setLoading((l) => ({ ...l, c: false })));
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pivot]);

  useEffect(() => {
    let live = true;
    setLoading((l) => ({ ...l, p: true }));
    const t = setTimeout(() => {
      api
        .pca(predicate, pcaOpts)
        .then((p) => live && setPca(p))
        .catch((e) => live && setErr(String(e.message ?? e)))
        .finally(() => live && setLoading((l) => ({ ...l, p: false })));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pcaOpts.var_target, pcaOpts.alpha, pcaOpts.ref_len_factor]);

  useEffect(() => {
    let live = true;
    setLoading((l) => ({ ...l, k: true }));
    const t = setTimeout(() => {
      api
        .classify(predicate, { alpha: pcaOpts.alpha, ref_len_factor: pcaOpts.ref_len_factor })
        .then((c) => live && setClf(c))
        .catch((e) => live && setErr(String(e.message ?? e)))
        .finally(() => live && setLoading((l) => ({ ...l, k: false })));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pcaOpts.alpha, pcaOpts.ref_len_factor]);

  const start = ms(predicate.time?.start);
  const end = ms(predicate.time?.end);
  const cats = table.columns.filter((c) => c.kind === "categorical" && c.role !== "x");

  const addFilter = (column: string, value: string) => {
    const where = [...(predicate.where ?? []).filter((w) => w.column !== column), { column, op: "in", values: [value] }];
    onChange({ ...predicate, where });
  };
  const removeFilter = (i: number) => {
    const where = (predicate.where ?? []).filter((_, j) => j !== i);
    onChange({ ...predicate, where: where.length ? where : undefined });
  };

  return (
    <div className="detail">
      <div className="detail-head">
        <div className="detail-pred">
          <b>{predicate.table}</b>
          {predicate.time ? (
            <span>
              {fmtTime(start)} → {fmtTime(end)} <span className="muted">({fmtDuration(end - start)})</span>
            </span>
          ) : null}
          {predicate.value ? (
            <span className="chip value">
              {fmtNum(predicate.value.lo)} ≤ {predicate.value.column} ≤ {fmtNum(predicate.value.hi)}
              <button onClick={() => onChange({ ...predicate, value: undefined })}>×</button>
            </span>
          ) : null}
          {(predicate.where ?? []).map((w, i) => (
            <span key={i} className="chip">
              {fmtClause(w)}
              <button onClick={() => removeFilter(i)}>×</button>
            </span>
          ))}
          <FilterAdder table={table} onAdd={addFilter} />
          {contrast ? (
            <span className="muted">
              {contrast.n_sel.toLocaleString()} rows selected · {contrast.n_non.toLocaleString()} reference
            </span>
          ) : null}
        </div>
        <div className="detail-actions">
          <button className="primary" onClick={() => onPropose({ contrast, pca })} disabled={!contrast}>
            Propose anomaly…
          </button>
          <button onClick={() => onChange(null)} title="Esc">
            Clear
          </button>
        </div>
      </div>
      {err ? <div className="error">{err}</div> : null}
      <div className="detail-body">
        <section className="contrast">
          <div className="section-head">
            <h3 title="The reference is a matched window from before the selection, shaded blue on the timeline. PCA is fitted on it too.">
              Selected vs. {contrast?.ref_label || "reference"} {loading.c ? <span className="spinner" /> : null}
            </h3>
            {contrast?.ref_note ? <span className="warn small">{contrast.ref_note}</span> : null}
            <span className="spacer" />
            <label>
              pivot by{" "}
              <select value={pivot} onChange={(e) => setPivot(e.target.value)}>
                <option value="">–</option>
                {cats.map((c) => (
                  <option key={c.name}>{c.name}</option>
                ))}
              </select>
            </label>
          </div>
          {contrast ? <ContrastTable key={key} rows={contrast.rows} nSel={contrast.n_sel} onFocus={onFocus} /> : null}
          {contrast?.pivot ? (
            <PivotTable pivot={contrast.pivot} onPick={(g) => addFilter(contrast.pivot!.by, g)} />
          ) : null}
        </section>
        <section className="pca">
          <div className="section-head">
            <h3 className="tabs">
              <button className={tab === "classifier" ? "active" : ""} onClick={() => setTab("classifier")} title="A tree model that learns to tell selected rows from reference rows, on all columns">
                Classifier {loading.k ? <span className="spinner" /> : null}
              </button>
              <button className={tab === "pca" ? "active" : ""} onClick={() => setTab("pca")} title="Linear structure of the numeric columns: T² (unusual along the main directions) and Q (off them)">
                PCA {loading.p ? <span className="spinner" /> : null}
              </button>
            </h3>
            <div className="pca-opts">
              {tab === "pca" ? (
              <label>
                var
                <select value={pcaOpts.var_target} onChange={(e) => setPcaOpts({ ...pcaOpts, var_target: +e.target.value })}>
                  {[0.7, 0.8, 0.9, 0.95, 0.99].map((v) => (
                    <option key={v} value={v}>
                      {v * 100}%
                    </option>
                  ))}
                </select>
              </label>
              ) : null}
              <label>
                α
                <select value={pcaOpts.alpha} onChange={(e) => setPcaOpts({ ...pcaOpts, alpha: +e.target.value })}>
                  {[0.001, 0.01, 0.05].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
              <label>
                context ×
                <select value={pcaOpts.ref_len_factor} onChange={(e) => setPcaOpts({ ...pcaOpts, ref_len_factor: +e.target.value })}>
                  {[0.5, 1, 2, 4].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          {tab === "pca" && pca?.error ? <div className="muted">{pca.error}</div> : null}
          {tab === "pca" && pca && !pca.error ? <PcaView pca={pca} onFocus={onFocus} marks={marks} /> : null}
          {tab === "classifier" && clf?.error ? <div className="muted">{clf.error}</div> : null}
          {tab === "classifier" && clf && !clf.error ? (
            <ClassifierView
              res={clf}
              marks={marks}
              onFocus={onFocus}
              onApplyRule={(r) => onChange({ ...predicate, where: [...(predicate.where ?? []).filter((w) => !r.where.some((x) => x.column === w.column)), ...r.where] })}
            />
          ) : null}
        </section>
      </div>
    </div>
  );
}

function FilterAdder({ table, onAdd }: { table: TableInfo; onAdd: (c: string, v: string) => void }) {
  const [col, setCol] = useState("");
  const c = table.columns.find((x) => x.name === col);
  return (
    <span className="filter-adder">
      <select value={col} onChange={(e) => setCol(e.target.value)}>
        <option value="">+ filter</option>
        {table.columns
          .filter((x) => x.kind === "categorical" && x.role !== "x")
          .map((x) => (
            <option key={x.name}>{x.name}</option>
          ))}
      </select>
      {c ? (
        <select
          value=""
          onChange={(e) => {
            onAdd(col, e.target.value);
            setCol("");
          }}
        >
          <option value="">value…</option>
          {c.categories.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      ) : null}
    </span>
  );
}

export function ContrastTable({ rows, nSel, onFocus, flagged }: { rows: ContrastRow[]; nSel: number; onFocus: (c: string | null) => void; /** columns a scan finding flagged */ flagged?: Map<string, string> }) {
  const max = Math.max(1, ...rows.map((r) => r.score));
  const [open, setOpen] = useState<string | null>(null);
  const COLS = 9;
  return (
    <table className="grid contrast-table">
      <thead>
        <tr>
          <th>column</th>
          <th>effect</th>
          <th title="Grey: reference · outline: selected · side slots: below / above the usual range, null. Click a row for detail.">
            distribution
          </th>
          <th>median sel.</th>
          <th>median ref.</th>
          <th>Δ</th>
          <th title="Δ / MAD(reference)">robust z</th>
          <th>null % sel / ref</th>
          <th>distinct sel / ref</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const isOpen = open === r.column && !!r.dist;
          return (
            <Fragment key={r.column}>
              <tr
                className={`${r.dist ? "clickable" : ""}${isOpen ? " open" : ""}`}
                onClick={() => r.dist && setOpen(isOpen ? null : r.column)}
                onMouseEnter={() => !r.column.startsWith("(") && onFocus(r.column)}
                onMouseLeave={() => onFocus(null)}
              >
                <td className="mono">
                  {r.dist ? <span className="caret">{isOpen ? "▾" : "▸"}</span> : null}
                  {r.column}
                  {flagged?.has(r.column) ? (
                    <span className="flagged-mark" title={`flagged by the scan: ${flagged.get(r.column)}`}>
                      {" "}
                      ●
                    </span>
                  ) : null}
                </td>
                <td>
                  <div
                    className="bar"
                    title={`score ${r.score.toFixed(2)} (driver: ${r.driver})${r.psi !== undefined ? ` · PSI ${r.psi.toFixed(3)}, ${r.psi_adj!.toFixed(3)} above sampling noise` : ""}`}
                  >
                    <i style={{ width: `${Math.min(100, (Math.log1p(r.score) / Math.log1p(max)) * 100)}%` }} />
                    <span>{r.score >= 100 ? r.score.toExponential(1) : r.score.toFixed(1)}</span>
                    <em>{r.driver === "distribution" ? `PSI ${fmtNum(r.psi_adj, 2)}` : r.driver}</em>
                  </div>
                </td>
                <td className="dist-cell">{r.dist ? <DistStrip dist={r.dist} /> : null}</td>
                {r.kind === "categorical" || r.kind === "boolean" ? (
                  <td colSpan={4} className="mono small">
                    {(r.changes ?? []).slice(0, 3).map((c) => (
                      <span key={c.value} className="change">
                        {JSON.stringify(c.value)}: {fmtPct(c.share_non, 1)} → <b>{fmtPct(c.share_sel, 1)}</b>
                      </span>
                    ))}
                    {r.new_categories ? <span className="warn"> +{r.new_categories} new</span> : null}
                  </td>
                ) : (
                  <>
                    <td className="num">{fmtNum(r.median_sel)}</td>
                    <td className="num">{fmtNum(r.median_non)}</td>
                    <td className="num">{r.kind === "rows" && r.column.includes("rate") ? `×${fmtNum((r.median_sel ?? 0) / (r.median_non || 1), 2)}` : fmtNum(r.delta)}</td>
                    <td className="num">{r.robust_z === null || r.robust_z === undefined ? "–" : fmtNum(r.robust_z, 2)}</td>
                  </>
                )}
                <td className="num">{r.kind === "rows" ? "" : `${fmtPct(r.null_sel, 1)} / ${fmtPct(r.null_non, 1)}`}</td>
                <td className="num">{r.kind === "rows" ? "" : `${r.distinct_sel} / ${r.distinct_non}`}</td>
              </tr>
              {isOpen ? (
                <tr className="dist-row">
                  <td colSpan={COLS}>
                    <DistDetail dist={r.dist!} column={r.column} nSel={nSel} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

function PivotTable({ pivot, onPick }: { pivot: NonNullable<Contrast["pivot"]>; onPick: (g: string) => void }) {
  const heat = (s: number) => `rgba(240,110,90,${Math.min(0.75, Math.log1p(s) / 5)})`;
  return (
    <div className="pivot">
      <h4>
        pivot by <span className="mono">{pivot.by}</span> <span className="muted">(effect within each group; click a group to filter)</span>
      </h4>
      <table className="grid">
        <thead>
          <tr>
            <th>{pivot.by}</th>
            <th>rows sel.</th>
            <th>share sel / non</th>
            {pivot.columns.map((c) => (
              <th key={c} className="mono">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pivot.groups.map((g) => (
            <tr key={g.group} className="clickable" onClick={() => onPick(g.group)}>
              <td className="mono">{g.group}</td>
              <td className="num">{g.n_sel}</td>
              <td className="num">
                {fmtPct(g.share_sel)} / {fmtPct(g.share_non)}
              </td>
              {pivot.columns.map((c) => {
                const cell = g.cells[c];
                return (
                  <td key={c} className="num small" style={{ background: cell ? heat(cell.score) : undefined }}>
                    {cell?.label ?? ""}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function interpret(p: Pca): string[] {
  const w = Object.fromEntries(p.windows.map((x) => [x.name, x]));
  const b = w.before;
  const s = w.selected;
  const a = w.after;
  const out: string[] = [];
  if (!s || !b) return out;
  const hiQ = (s.share_q ?? 0) > Math.max(0.15, 3 * (b.share_q ?? 0));
  const hiT = (s.share_t2 ?? 0) > Math.max(0.15, 3 * (b.share_t2 ?? 0));
  if (hiQ) out.push("High Q: the relationships between columns break (unit change, broken join, wrong mapping).");
  if (hiT && !hiQ) out.push("High T² with normal Q: values are extreme, but the correlation structure holds.");
  if (!hiT && !hiQ) out.push("Neither T² nor Q stands out: the multivariate structure looks like the reference.");
  if ((hiQ || hiT) && a && a.n > 0) {
    const aHigh = (a.share_q ?? 0) > Math.max(0.15, 3 * (b.share_q ?? 0)) || (a.share_t2 ?? 0) > Math.max(0.15, 3 * (b.share_t2 ?? 0));
    out.push(aHigh ? "Still high after the selection: level shift or regime change." : "Back to normal after the selection: transient.");
  }
  return out;
}

function PcaView({ pca, onFocus, marks }: { pca: Pca; onFocus: (c: string | null) => void; marks?: Mark[] }) {
  const hints = useMemo(() => interpret(pca), [pca]);
  const maxQ = Math.max(...pca.contributions.map((c) => c.q_share), 0.01);
  return (
    <div>
      <div className="muted small">
        {pca.features.length} features{pca.log_features.length ? ` (signed log: ${pca.log_features.join(", ")})` : ""} · k = {pca.k} explains{" "}
        {fmtPct(pca.explained)} · fitted on {pca.ref_label || "the reference"} (n = {pca.n_ref.toLocaleString()})
        {pca.note ? ` · ${pca.note}` : ""}
      </div>
      <PcaPlot pca={pca} marks={marks} />
      <div className="pca-bottom">
        <table className="grid">
          <thead>
            <tr>
              <th>window</th>
              <th>rows</th>
              <th>&gt; T² limit</th>
              <th>&gt; Q limit</th>
            </tr>
          </thead>
          <tbody>
            {pca.windows.map((w) => (
              <tr key={w.name}>
                <td style={{ color: `rgb(${WINDOW_COLORS[w.name].map((v) => v * 255).join(",")})` }}>{w.name}</td>
                <td className="num">{w.n.toLocaleString()}</td>
                <td className="num">{fmtPct(w.share_t2, 1)}</td>
                <td className="num">{fmtPct(w.share_q, 1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="contrib">
          <div className="muted small">Q contribution in selection</div>
          {pca.contributions.map((c) => (
            <div key={c.column} className="contrib-row" onMouseEnter={() => onFocus(c.column)} onMouseLeave={() => onFocus(null)}>
              <span className="mono">{c.column}</span>
              <div className="bar">
                <i style={{ width: `${(c.q_share / maxQ) * 100}%` }} />
                <span>{fmtPct(c.q_share)}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
      {hints.length ? (
        <ul className="hints">
          {hints.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
