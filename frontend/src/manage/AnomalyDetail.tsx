// Detail view of one recorded anomaly at the bottom of the Anomalies page (what used to be its card): the
// workflow actions with a comment, its countermeasure (versioned, locked while deployed), a dry run, the
// scan findings that belong to it, the snapshot taken when it was proposed, and its history.

import { useEffect, useState } from "react";
import { api, type Anomaly, type ScanState, type Status } from "../api";
import { KIND_HELP, KINDS } from "../shared/kinds";
import { brief, fmtNum, fmtPct, shapeName } from "../format";
import { fmtSeverity, isUndated, shownStatus, STATUS_COLORS, STATUS_LABEL, type Mark } from "../shared/findings";
import { fmtLocal } from "../format";
import { countsHash, dayOf, hourOf, loomHash, navigate, shapesHash } from "../links";
import { fmtDuration } from "../format";

export const ACTIONS: Record<Status, { to: Status; label: string; primary?: boolean; help: string }[]> = {
  proposed: [
    { to: "confirmed", label: "Confirm", primary: true, help: "It is a real anomaly: its countermeasure may be deployed" },
    { to: "rejected", label: "Reject", help: "Not an anomaly after all" },
  ],
  confirmed: [
    { to: "deployed", label: "Deploy", primary: true, help: "The next ETL run applies its countermeasure" },
    { to: "rejected", label: "Reject", help: "Not an anomaly after all" },
  ],
  deployed: [{ to: "confirmed", label: "Roll back", help: "Stop applying the countermeasure (back to confirmed)" }],
  rejected: [{ to: "proposed", label: "Reopen", help: "Back to proposed: review it again" }],
};

const ms = (s: string | null | undefined) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : NaN);

interface Props {
  a: Anomaly;
  /** the scan findings under it: attached by a person, or same table and overlapping time */
  findings: Mark[];
  tz: string;
  reload: () => void;
  onPick: (f: Mark["f"]) => void;
  onDetach: (id: string) => void;
  onClose: () => void;
}

export function AnomalyDetail({ a, findings, tz, reload, onPick, onDetach, onClose }: Props) {
  const [comment, setComment] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [dry, setDry] = useState<string | null>(null);
  const [full, setFull] = useState<Anomaly | null>(null);
  const [kind, setKind] = useState(a.countermeasure?.kind ?? "flag");
  const [params, setParams] = useState(JSON.stringify(a.countermeasure?.params ?? {}, null, 2));
  const [copied, setCopied] = useState(false);
  const editable = a.status === "proposed" || a.status === "confirmed";
  const snap = a.stats_snapshot ?? {};
  const st = ms(a.predicate.time?.start);
  const en = ms(a.predicate.time?.end);

  useEffect(() => {
    setDry(null);
    setErr(null);
    setComment("");
  }, [a.anomaly_id]);
  useEffect(() => {
    let live = true;
    api.anomaly(a.anomaly_id).then((x) => live && setFull(x));
    return () => {
      live = false;
    };
  }, [a.anomaly_id, a.updated_at]);
  useEffect(() => {
    setKind(a.countermeasure?.kind ?? "flag");
    setParams(JSON.stringify(a.countermeasure?.params ?? {}, null, 2));
  }, [a.anomaly_id, a.countermeasure?.version, a.countermeasure?.kind, a.countermeasure?.params]);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      reload();
      api.anomaly(a.anomaly_id).then(setFull);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };
  const saveCm = () =>
    act(async () => {
      await api.patchAnomaly(a.anomaly_id, { countermeasure: { kind, params: JSON.parse(params || "{}") } });
      setDry(null);
    });
  const runDry = () =>
    act(async () => {
      const r = await api.dryrun(a.anomaly_id);
      setDry(
        `${r.kind} v${r.version} would touch ${r.rows_touched.toLocaleString()} of ${r.rows_in.toLocaleString()} rows` +
          (r.rows_out !== r.rows_in ? ` (${(r.rows_in - r.rows_out).toLocaleString()} removed)` : "") +
          (r.already_applied ? ` · ${r.already_applied.toLocaleString()} rows already carry it in silver` : ""),
      );
    });
  const copy = () => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };
    navigator.clipboard?.writeText(window.location.href).then(done, () => window.prompt("Link to this anomaly:", window.location.href));
  };

  return (
    <div className="detail finding-detail anomaly-detail">
      <div className="detail-head">
        <i className="status-dot" style={{ background: STATUS_COLORS[a.status] }} />
        <span className={`badge s-${shownStatus(a.status)}`} title={a.status === "rejected" ? "rejected after review" : undefined}>
          {STATUS_LABEL[a.status]}
          {a.status === "rejected" ? <span className="muted"> · rejected after review</span> : null}
        </span>
        <b>{a.title}</b>
        <span className="mono small">
          {a.table_name} · {a.columns.join(", ") || "–"}
        </span>
        <span className="muted small">
          {Number.isFinite(st) ? fmtLocal(st, tz, "hour") : isUndated(a) ? "no date" : "all time"}
          {Number.isFinite(en) ? ` → ${fmtLocal(en, tz, "hour")}` : ""}
          {Number.isFinite(st) && Number.isFinite(en) ? ` · ${fmtDuration(en - st)}` : ""}
        </span>
        <span className="spacer" />
        <div className="detail-actions">
          <button onClick={copy} title="Copy a link that opens this anomaly">
            {copied ? "Copied ✓" : "Copy link"}
          </button>
          {Number.isFinite(st) ? (
            <button onClick={() => navigate(countsHash({ day: dayOf(st, tz), pick: a.table_name }))} title="Show its first day on Daily Counts">
              Daily Counts ↗
            </button>
          ) : null}
          {Number.isFinite(st) ? (
            <button onClick={() => navigate(loomHash({ table: a.table_name, day: dayOf(st, tz), hour: hourOf(st, tz) }))} title="Show its first hour on Weekday Patterns, against the same hour in earlier weeks">
              Weekday Patterns ↗
            </button>
          ) : null}
          {Number.isFinite(st) && a.columns.length ? (
            <button onClick={() => navigate(shapesHash({ table: a.table_name, column: a.columns[0], day: dayOf(st, tz) }))} title="Show its first day on Value Shapes">
              Value Shapes ↗
            </button>
          ) : null}
          <button onClick={onClose} title="Close (Esc)">
            ×
          </button>
        </div>
      </div>
      <div className="ad-actions">
        <input placeholder="comment for the history (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
        {ACTIONS[a.status].map((x) => (
          <button key={x.to} className={x.primary ? "primary" : ""} title={x.help} onClick={() => act(() => api.setStatus(a.anomaly_id, x.to, comment).then(() => setComment("")))}>
            {x.label}
          </button>
        ))}
        {a.countermeasure ? (
          <button onClick={runDry} title="What the countermeasure would do to the table now, without writing anything">
            Dry run
          </button>
        ) : null}
      </div>
      {dry ? <div className="dry">{dry}</div> : null}
      {err ? <div className="error">{err}</div> : null}
      <div className="detail-body fd-body">
        <section>
          <div className="ad-head">
            <div className="thumb">{a.has_thumbnail ? <img src={`/api/anomalies/${a.anomaly_id}/thumbnail.png?v=${a.updated_at}`} alt="" /> : <div className="muted">no picture</div>}</div>
            <div className="card-info">
              <div className="muted small mono" title="The rows it covers">
                {a.predicate_text}
              </div>
              {a.description ? <p className="small">{a.description}</p> : null}
              {snap.source === "daily-counts" ? (
                <div className="metrics">
                  <span>proposed on Daily Counts, {snap.day}</span>
                  {snap.rows != null ? <span>{Number(snap.rows).toLocaleString()} rows, usually ~{fmtNum(snap.usual)}</span> : null}
                  {snap.multiple != null ? <span>{fmtNum(snap.multiple)}×</span> : null}
                </div>
              ) : snap.source === "week-loom" ? (
                <div className="metrics">
                  <span>
                    proposed on Weekday Patterns, {String(snap.day)}
                    {snap.hour != null ? ` ${String(snap.hour).padStart(2, "0")}:00` : ""}
                  </span>
                  {snap.rows != null ? <span>{Number(snap.rows).toLocaleString()} rows, earlier weeks ~{fmtNum(snap.usual)}</span> : null}
                </div>
              ) : snap.source === "value-shapes" ? (
                <div className="metrics">
                  <span>proposed on Value Shapes, {snap.period}</span>
                  {(snap.shapes as { shape: string; values: number; usual: boolean; example: string }[] | undefined)
                    ?.filter((x) => !x.usual)
                    .slice(0, 4)
                    .map((x) => (
                      <span key={x.shape} className="mono" title={`${x.shape}\nexample: ${x.example}`}>
                        {shapeName(x.shape)}: {x.values.toLocaleString()}
                      </span>
                    ))}
                </div>
              ) : snap.source === "finding" || snap.source === "group" ? (
                <div className="metrics">
                  <span>proposed from {snap.source === "finding" ? "a scan finding" : "a group of scan findings"}</span>
                </div>
              ) : (
                <div className="metrics">
                  <span title="largest |robust z| in the contrast table">max |z| {fmtNum(snap.max_robust_z)}</span>
                  <span title="share of selected rows above the Q limit">&gt;Q {fmtPct(snap.share_q_selected)}</span>
                  <span title="share of selected rows above the T² limit">&gt;T² {fmtPct(snap.share_t2_selected)}</span>
                  {snap.n_sel ? <span>{Number(snap.n_sel).toLocaleString()} rows</span> : null}
                </div>
              )}
              <div className="small">
                {a.countermeasure ? <span className="mono">⚙ {a.countermeasure.kind} v{a.countermeasure.version}</span> : <span className="muted">no countermeasure</span>}
                {a.status === "deployed" && a.last_apply ? (
                  <span className="applied">
                    {" "}
                    · touched {a.last_apply.rows_touched.toLocaleString()} rows in the last ETL run ({a.last_apply.applied_at.replace("T", " ").slice(0, 19)})
                  </span>
                ) : a.status === "deployed" ? (
                  <span className="muted"> · not applied by an ETL run yet</span>
                ) : null}
              </div>
            </div>
          </div>
          <h4>
            Findings <span className="muted small">{findings.length ? `${findings.length}, most severe first` : ""}</span>
          </h4>
          {findings.length ? (
            <table className="grid small ad-findings">
              <tbody>
                {findings.map((m) => (
                  <tr key={m.f.id} onClick={() => onPick(m.f)} title={`${m.f.text}\nclick to open the finding`}>
                    <td className="num sev">{fmtSeverity(m.f.severity)}</td>
                    <td className="nowrap">{m.f.test_label}</td>
                    <td className="what">{brief(m.f.text)}</td>
                    <td className="nowrap muted">{fmtLocal(m.f.start, tz, m.f.grain)}</td>
                    <td className="nowrap">
                      {m.f.anomaly_id === a.anomaly_id ? (
                        <button
                          className="link"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDetach(m.f.id);
                          }}
                          title="Attached by a person: detach it"
                        >
                          detach
                        </button>
                      ) : (
                        <span className="muted" title="Not attached: it is on the same table and overlaps in time">
                          overlaps
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted small">No scan finding attached or overlapping. Attach one from its detail view.</p>
          )}
          <h4>History</h4>
          <ul className="history">
            {(full?.history ?? []).map((h, i) => (
              <li key={i}>
                <span className="mono small">{h.changed_at.replace("T", " ").slice(0, 19)}</span> {h.from_status ?? "∅"} → <b>{h.to_status}</b>{" "}
                <span className="muted">by {h.changed_by}</span>
                {h.comment ? <span> · “{h.comment}”</span> : null}
              </li>
            ))}
          </ul>
        </section>
        <section>
          <div className="cm-edit">
            <h4>
              Countermeasure {a.countermeasure ? <span className="muted">v{a.countermeasure.version}</span> : null}
            </h4>
            <select value={kind} disabled={!editable} onChange={(e) => setKind(e.target.value)}>
              {KINDS.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            <span className="muted small">{KIND_HELP[kind]}</span>
            <textarea className="mono" rows={5} value={params} disabled={!editable} onChange={(e) => setParams(e.target.value)} />
            {editable ? (
              <button onClick={saveCm}>Save as new version</button>
            ) : (
              <span className="muted small">
                locked while {a.status}
                {a.status === "deployed" ? " (roll back to edit)" : ""}
              </span>
            )}
          </div>
          {snap.top ? (
            <div>
              <h4>Snapshot at proposal</h4>
              <table className="grid small">
                <tbody>
                  {(snap.top as any[]).slice(0, 5).map((r) => (
                    <tr key={r.column}>
                      <td className="mono">{r.column}</td>
                      <td className="num">{fmtNum(r.score)}</td>
                      <td className="muted">{r.driver}</td>
                      <td className="num">
                        {r.changes
                          ? r.changes.map((c: any) => `${c.value}: ${fmtPct(c.share_non)}→${fmtPct(c.share_sel)}`).join(" · ")
                          : `${fmtNum(r.median_non)} → ${fmtNum(r.median_sel)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <p className="muted small">
            proposed → confirmed → deployed (roll back: deployed → confirmed). Run <code>uv run python examples/etl_job.py</code> to apply deployed countermeasures.
          </p>
          <button
            className="danger"
            onClick={() => {
              if (confirm(`Delete "${a.title}"? This removes its history too.`)) act(() => api.deleteAnomaly(a.anomaly_id).then(onClose));
            }}
          >
            Delete
          </button>
        </section>
      </div>
    </div>
  );
}

/** A link to an anomaly that does not exist (deleted, or another database). */
export function StaleAnomaly({ onClose }: { scan: ScanState | null; onClose: () => void }) {
  return (
    <div className="detail finding-detail">
      <div className="detail-head">
        <b>Linked anomaly</b>
        <span className="spacer" />
        <button onClick={onClose} title="Close">
          ×
        </button>
      </div>
      <p className="fd-pad">This anomaly is not recorded here: it was deleted, or the link comes from another installation.</p>
    </div>
  );
}
