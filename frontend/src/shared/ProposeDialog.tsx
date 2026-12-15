// "Propose an anomaly": record a predicate (a table, a time window, optionally columns), what was seen, and
// an optional countermeasure. Opened from a day on Daily Counts or Value Shapes, or from a finding or a group
// on the Anomalies page. Findings ticked below are attached to the new anomaly.

import { brief } from "../format";
import { useState } from "react";
import { api, type Anomaly, type Finding, type Predicate, type TableInfo } from "../api";
import { fmtSeverity } from "./findings";
import { KIND_HELP, KINDS } from "./kinds";

export interface Proposal {
  table: string;
  predicate: Predicate;
  title: string;
  description?: string;
  columns: string[];
  /** where it was proposed from, kept with the record */
  snapshot: Record<string, unknown>;
  /** findings offered for attaching; ticked by default */
  findings?: Finding[];
}

function templateFor(kind: string, table: TableInfo, columns: string[]): Record<string, unknown> {
  const col = columns[0] ?? table.columns.find((c) => c.role === "value")?.name ?? "";
  switch (kind) {
    case "dedupe":
      return { keys: table.key };
    case "set_null":
      return { columns: columns.length ? columns : [col] };
    case "clip":
      return { column: col, lo: null, hi: null };
    case "impute":
      return { columns: columns.length ? columns : [col], value: 0, only_null: false };
    case "scale":
      return { columns: columns.length ? columns : [col], factor: 1, offset: 0 };
    case "map_values":
      return { column: col, mapping: {} };
    case "flag":
      return { flag: "anomaly" };
    default:
      return {};
  }
}

export function ProposeDialog({ p, table, onDone, onCancel }: { p: Proposal; table: TableInfo; onDone: (a: Anomaly, attached: string[]) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.description ?? "");
  const [columns, setColumns] = useState(p.columns.join(", "));
  const [kind, setKind] = useState<string>("none");
  const [params, setParams] = useState("{}");
  const [attach, setAttach] = useState<Set<string>>(() => new Set((p.findings ?? []).map((f) => f.id)));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cols = () => columns.split(",").map((c) => c.trim()).filter(Boolean);

  const changeKind = (k: string) => {
    setKind(k);
    setParams(JSON.stringify(templateFor(k, table, cols()), null, 2));
  };

  const submit = async () => {
    let prm: Record<string, unknown> = {};
    try {
      prm = params.trim() ? JSON.parse(params) : {};
    } catch (e) {
      setErr(`params: ${String(e)}`);
      return;
    }
    setBusy(true);
    try {
      const a = await api.createAnomaly({
        table_name: p.table,
        columns: cols(),
        predicate: p.predicate,
        title,
        description,
        stats_snapshot: p.snapshot,
        countermeasure: kind === "none" ? null : { kind, params: prm },
      });
      onDone(a, [...attach]);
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
            <input value={columns} onChange={(e) => setColumns(e.target.value)} placeholder="none: the rows themselves" />
          </label>
          <label>
            Countermeasure
            <select value={kind} onChange={(e) => changeKind(e.target.value)}>
              <option value="none">none (detection only)</option>
              {KINDS.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            <span className="muted small">{KIND_HELP[kind] ?? "No countermeasure: it can't be deployed until one is added."}</span>
          </label>
          {kind !== "none" ? (
            <label>
              Params (JSON)
              <textarea className="mono" rows={6} value={params} onChange={(e) => setParams(e.target.value)} />
            </label>
          ) : null}
          {p.findings?.length ? (
            <fieldset className="attach">
              <legend>Attach findings</legend>
              {p.findings.map((f) => (
                <label key={f.id} className="check">
                  <input
                    type="checkbox"
                    checked={attach.has(f.id)}
                    onChange={(e) => {
                      const s = new Set(attach);
                      if (e.target.checked) s.add(f.id);
                      else s.delete(f.id);
                      setAttach(s);
                    }}
                  />
                  <span>
                    {f.test_label} {fmtSeverity(f.severity)} · {brief(f.text)}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <div className="muted small mono">applies to: {JSON.stringify(p.predicate)}</div>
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
