// "Propose an anomaly" from the current selection: record + snapshot + thumbnail + countermeasure.

import { useMemo, useState } from "react";
import { api, type Anomaly, type Contrast, type ContrastRow, type Pca, type Predicate, type TableInfo } from "../api";

export const KINDS = ["quarantine", "drop", "dedupe", "set_null", "clip", "impute", "scale", "map_values", "flag"] as const;

export const KIND_HELP: Record<string, string> = {
  quarantine: "Move matching rows to <table>__quarantine",
  drop: "Remove matching rows",
  dedupe: "Deduplicate matching rows on key columns",
  set_null: "Set columns to NULL in matching rows",
  clip: "Clip a column to [lo, hi]",
  impute: "Replace values with a constant (e.g. reference median); only_null limits it to NULLs",
  scale: "value · factor + offset (unit fixes, sign flips, °F → °C)",
  map_values: "Remap categorical values",
  flag: "Keep the row, add the flag to _sh_flags",
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "flag";

function topNumeric(rows: ContrastRow[]): ContrastRow | undefined {
  return rows.find((r) => r.kind === "numeric");
}

export function suggest(table: TableInfo, contrast: Contrast | null): { kind: string; params: Record<string, unknown>; title: string } {
  const rows = contrast?.rows ?? [];
  const top = rows[0];
  const num = topNumeric(rows);
  if (contrast && contrast.n_sel === 0)
    // nothing arrived: no rows for a countermeasure to touch, so the record documents the gap (detection only)
    return { kind: "none", params: {}, title: `Missing data in ${table.name}` };
  if (!top) return { kind: "flag", params: { flag: "anomaly" }, title: `Anomaly in ${table.name}` };
  if (top.column === "(duplicate keys)") return { kind: "dedupe", params: { keys: table.key }, title: `Duplicate burst in ${table.name}` };
  if (top.column === "(row rate / h)") {
    const r = (top.median_sel ?? 0) / (top.median_non || 1);
    return { kind: "flag", params: { flag: r > 1 ? "row_burst" : "row_gap" }, title: `Row-rate ${r > 1 ? "burst" : "gap"} in ${table.name}` };
  }
  if (top.kind === "categorical") {
    if (top.new_categories) {
      const mapping: Record<string, string> = {};
      (top.changes ?? []).filter((c) => c.share_non === 0).forEach((c) => (mapping[c.value] = "?"));
      return { kind: "map_values", params: { column: top.column, mapping }, title: `New ${top.column} values in ${table.name}` };
    }
    return { kind: "flag", params: { flag: slug(`${top.column}_drift`) }, title: `${top.column} drift in ${table.name}` };
  }
  if (top.driver === "nulls") {
    return {
      kind: "impute",
      params: { columns: [top.column], value: top.median_non, only_null: true },
      title: `Null burst in ${table.name}.${top.column}`,
    };
  }
  if (top.driver === "spread" && (top.iqr_ratio ?? 1) < 1) {
    return { kind: "set_null", params: { columns: [top.column] }, title: `Stuck ${top.column} in ${table.name}` };
  }
  if (num && num.median_sel && num.median_non) {
    const r = num.median_sel / num.median_non;
    const l = Math.log10(Math.abs(r));
    if (r < 0) return { kind: "scale", params: { columns: [num.column], factor: -1 }, title: `Sign flip in ${table.name}.${num.column}` };
    if (Math.abs(l) >= 0.9 && Math.abs(l - Math.round(l)) < 0.2)
      return {
        kind: "scale",
        params: { columns: [num.column], factor: 10 ** -Math.round(l) },
        title: `Unit change in ${table.name}.${num.column} (×${fmtFactor(10 ** Math.round(l))})`,
      };
    if (Math.abs(l) >= 0.9)
      return { kind: "scale", params: { columns: [num.column], factor: 1 / niceFactor(r) }, title: `Spike in ${table.name}.${num.column} (×${fmtFactor(niceFactor(r))}?)` };
  }
  return { kind: "quarantine", params: {}, title: `Anomaly in ${table.name}.${top.column}` };
}

/** Snap a ratio to the nearest 1/2/5·10^n: bugs multiply by round numbers. */
function niceFactor(r: number): number {
  const e = Math.floor(Math.log10(r));
  const cands = [1, 2, 5, 10].map((m) => m * 10 ** e);
  return cands.reduce((a, b) => (Math.abs(Math.log(b / r)) < Math.abs(Math.log(a / r)) ? b : a));
}

const fmtFactor = (f: number) => (f >= 1 ? f.toString() : `1/${Math.round(1 / f)}`);

function templateFor(kind: string, table: TableInfo, contrast: Contrast | null): Record<string, unknown> {
  const num = topNumeric(contrast?.rows ?? []);
  const col = num?.column ?? table.columns.find((c) => c.kind === "numeric" && c.role === "value")?.name;
  const cat = (contrast?.rows ?? []).find((r) => r.kind === "categorical")?.column;
  switch (kind) {
    case "dedupe":
      return { keys: table.key };
    case "set_null":
      return { columns: [col] };
    case "clip":
      return { column: col, lo: null, hi: num?.p95_non ?? null };
    case "impute":
      return { columns: [col], value: num?.median_non ?? 0, only_null: false };
    case "scale":
      return { columns: [col], factor: 1, offset: 0 };
    case "map_values":
      return { column: cat, mapping: {} };
    case "flag":
      return { flag: "anomaly" };
    default:
      return {};
  }
}

export function snapshot(contrast: Contrast | null, pca: Pca | null) {
  const rows = contrast?.rows ?? [];
  const sel = pca?.windows.find((w) => w.name === "selected");
  return {
    n_sel: contrast?.n_sel,
    n_non: contrast?.n_non,
    top: rows.slice(0, 8).map((r) => ({
      column: r.column,
      kind: r.kind,
      score: r.score,
      driver: r.driver,
      median_sel: r.median_sel,
      median_non: r.median_non,
      robust_z: r.robust_z,
      changes: r.changes?.slice(0, 2),
    })),
    max_robust_z: Math.max(0, ...rows.map((r) => Math.abs(r.robust_z ?? 0))),
    max_score: rows[0]?.score ?? 0,
    pca: pca && !pca.error
      ? {
          k: pca.k,
          explained: pca.explained,
          t2_limit: pca.t2_limit,
          q_limit: pca.q_limit,
          windows: pca.windows.map((w) => ({ name: w.name, n: w.n, share_t2: w.share_t2, share_q: w.share_q })),
          contributions: pca.contributions.slice(0, 5),
        }
      : null,
    share_q_selected: sel?.share_q ?? null,
    share_t2_selected: sel?.share_t2 ?? null,
  };
}

interface Props {
  table: TableInfo;
  predicate: Predicate;
  contrast: Contrast | null;
  pca: Pca | null;
  capture: () => string | null;
  onDone: (a: Anomaly) => void;
  onCancel: () => void;
  /** proposed from a scan finding: its words start the title, description and columns */
  seed?: { title: string; description: string; column: string | null } | null;
}

export function ProposeDialog({ table, predicate, contrast, pca, capture, onDone, onCancel, seed }: Props) {
  const s = useMemo(() => suggest(table, contrast), [table, contrast]);
  const thumb = useMemo(() => capture(), [capture]);
  const [title, setTitle] = useState(seed?.title ?? s.title);
  const [description, setDescription] = useState(seed?.description ?? "");
  const defaultCols = (contrast?.rows ?? []).filter((r) => !r.column.startsWith("(") && r.score > 2).slice(0, 3).map((r) => r.column);
  if (seed?.column && !defaultCols.includes(seed.column)) defaultCols.unshift(seed.column);
  const [columns, setColumns] = useState((defaultCols.length ? defaultCols : (contrast?.rows ?? []).filter((r) => !r.column.startsWith("(")).slice(0, 1).map((r) => r.column)).join(", "));
  const [kind, setKind] = useState<string>(s.kind);
  const [params, setParams] = useState(JSON.stringify(s.params, null, 2));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const changeKind = (k: string) => {
    setKind(k);
    setParams(JSON.stringify(k === s.kind ? s.params : templateFor(k, table, contrast), null, 2));
  };

  const submit = async () => {
    let p: Record<string, unknown> = {};
    try {
      p = params.trim() ? JSON.parse(params) : {};
    } catch (e) {
      setErr(`params: ${String(e)}`);
      return;
    }
    setBusy(true);
    try {
      const a = await api.createAnomaly({
        table_name: table.name,
        columns: columns.split(",").map((c) => c.trim()).filter(Boolean),
        predicate,
        title,
        description,
        stats_snapshot: snapshot(contrast, pca),
        thumbnail_png_b64: thumb,
        countermeasure: kind === "none" ? null : { kind, params: p },
      });
      onDone(a);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-back" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Propose anomaly</h2>
        <div className="propose">
          <div className="propose-form">
            <label>
              Title
              <input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
            </label>
            <label>
              Description
              <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What happened, what's the suspected cause?" />
            </label>
            <label>
              Affected columns
              <input value={columns} onChange={(e) => setColumns(e.target.value)} />
            </label>
            <label>
              Countermeasure
              <select value={kind} onChange={(e) => changeKind(e.target.value)}>
                <option value="none">none (detection only)</option>
                {KINDS.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
              <span className="muted small">{KIND_HELP[kind] ?? "No countermeasure: can't be deployed until one is added."}</span>
            </label>
            {kind !== "none" ? (
              <label>
                Params (JSON)
                <textarea className="mono" rows={6} value={params} onChange={(e) => setParams(e.target.value)} />
              </label>
            ) : null}
            <div className="muted small mono">applies to: {JSON.stringify(predicate)}</div>
          </div>
          <div className="propose-thumb">{thumb ? <img src={thumb} alt="thumbnail" /> : <div className="muted">no thumbnail (tracks off-screen)</div>}</div>
        </div>
        {err ? <div className="error">{err}</div> : null}
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={submit} disabled={busy || !title.trim()}>
            Propose
          </button>
        </div>
      </div>
    </div>
  );
}
