// "Flag for review": record a predicate (a table, a time window, optionally columns) and what looks different there.
// Whoever flags it need not know the data: a possible cause is optional, and the countermeasure sits in a section
// of its own, "I know the fix" (open when the page brings one, as the value filter does). Opened from Daily Counts, Weekday Patterns or Value Shapes.
// With a rules repo set on the server (SILVERHAND_RULES_REPO), it files an issue there, and a draft pull request
// with the rule file when there is a countermeasure; merging that pull request deploys the rule.

import { useEffect, useState } from "react";
import { api, type Anomaly, type Filed, type OpenIssue, type Predicate, type TableInfo } from "../api";
import { fmtNum } from "../format";
import { KIND_HELP, KINDS } from "./kinds";
import { PROPOSALS_CHANGED } from "./proposals";

export interface Proposal {
  table: string;
  predicate: Predicate;
  title: string;
  description?: string;
  columns: string[];
  /** where it was proposed from, kept with the record */
  snapshot: Record<string, unknown>;
  /** standing (every load) or one-off (this incident); by default one-off when the predicate has a time window */
  scope?: "standing" | "one-off";
  /** what it looks like, where the page knows (a key of GET /api/symptoms) */
  symptom?: string;
  /** the countermeasure to start with (the value filter's set_null) */
  countermeasure?: { kind: string; params: Record<string, unknown> };
  /** several rules proposed together, one per part, in one issue and one pull request; predicate is what they share */
  parts?: { title: string; predicate: Predicate }[];
}

function templateFor(kind: string, table: TableInfo, columns: string[]): Record<string, unknown> {
  const col = columns[0] ?? table.columns.find((c) => c.role === "value")?.name ?? "";
  switch (kind) {
    case "dedupe":
      return { keys: table.key };
    case "set_null":
      return { columns: columns.length ? columns : [col] };
    case "clip":
      return { columns: columns.length ? columns : [col], lo: null, hi: null };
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

export function ProposeDialog({ p, table, onDone, onCancel }: { p: Proposal; table: TableInfo; onDone: (a: Anomaly) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.description ?? "");
  const [columns, setColumns] = useState(p.columns.join(", "));
  const [kind, setKind] = useState<string>(p.countermeasure?.kind ?? "none");
  const [params, setParams] = useState(p.countermeasure ? JSON.stringify(p.countermeasure.params, null, 2) : "{}");
  const [scope, setScope] = useState<"standing" | "one-off">(p.scope ?? (p.predicate.time?.start || p.predicate.time?.end ? "one-off" : "standing"));
  const [symptoms, setSymptoms] = useState<Record<string, string>>({});
  const [symptom, setSymptom] = useState(p.symptom ?? "");
  const [cause, setCause] = useState("");
  const [fixOpen, setFixOpen] = useState(!!p.countermeasure);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repo, setRepo] = useState<{ repo: string | null; open: OpenIssue[]; error?: string } | null>(null);
  const [filed, setFiled] = useState<{ a: Anomaly; github: Filed } | null>(null);
  useEffect(() => {
    let live = true;
    api.symptoms().then((r) => live && setSymptoms(r), () => undefined); // optional: the dialog works without the list
    api.issues(p.table).then((r) => live && setRepo(r), (e) => live && setRepo({ repo: null, open: [], error: String((e as Error).message ?? e) }));
    return () => {
      live = false;
    };
  }, [p.table]);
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
      setFixOpen(true);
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
        scope,
        page_url: window.location.href,
        symptom: symptom || null,
        possible_cause: cause,
        ...(p.parts ? { parts: p.parts } : {}),
      });
      if (a.github) {
        window.dispatchEvent(new Event(PROPOSALS_CHANGED)); // the pages' marks
        setFiled({ a, github: a.github });
      } else onDone(a);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  if (filed) {
    const g = filed.github;
    const close = () => onDone(filed.a);
    return (
      <div className="modal-back" onClick={close}>
        <div className="modal propose-filed" onClick={(e) => e.stopPropagation()}>
          <h2>Flagged in {repo?.repo}</h2>
          <p>
            Issue{" "}
            <a href={g.issue_url} target="_blank" rel="noreferrer">
              #{g.issue_number}
            </a>{" "}
            is open. Someone who knows the data decides whether it is a problem.
            {g.impact ? (
              <>
                {" "}
                It covers {fmtNum(g.impact.matches)} of {fmtNum(g.impact.rows)} rows in silver
                {g.impact.touched != null && g.impact.touched !== g.impact.matches ? `; ${g.impact.kind} would touch ${fmtNum(g.impact.touched)} of them` : ""}.
              </>
            ) : null}
          </p>
          {g.pull_url ? (
            <p>
              Pull request{" "}
              <a href={g.pull_url} target="_blank" rel="noreferrer">
                #{g.pull_number}
              </a>{" "}
              {g.rule_paths?.length ? (
                <>
                  adds the rules{" "}
                  {g.rule_paths.map((x, i) => (
                    <span key={x}>
                      {i ? ", " : ""}
                      <span className="mono">{x}</span>
                    </span>
                  ))}
                  . Merging it deploys them; dropping a file from it leaves that rule out.
                </>
              ) : (
                <>
                  adds the rule <span className="mono">{g.rule_path}</span>. Merging it deploys the rule.
                </>
              )}
            </p>
          ) : g.pull_error ? (
            <p className="error">The pull request with the rule could not be opened: {g.pull_error}. The issue says so.</p>
          ) : (
            <p className="muted">The issue holds the rows, so a fix can be added once it is confirmed.</p>
          )}
          <div className="modal-actions">
            <button className="primary" onClick={close} autoFocus>
              Done
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-back" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Flag for review</h2>
        <div className="propose-form">
          <label>
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
          </label>
          <label>
            What does it look like?
            <select value={symptom} onChange={(e) => setSymptom(e.target.value)}>
              <option value="">choose what fits best (optional)</option>
              {Object.entries(symptoms).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            What looks different from usual?
            <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe what you see. You don't need to know why." />
          </label>
          <label>
            Possible cause (optional)
            <input value={cause} onChange={(e) => setCause(e.target.value)} placeholder="Only if you have a guess" />
          </label>
          <label>
            Affected columns
            <input value={columns} onChange={(e) => setColumns(e.target.value)} placeholder="none: the rows themselves" />
          </label>
          <details className="propose-fix" open={fixOpen} onToggle={(e) => setFixOpen(e.currentTarget.open)}>
            <summary>
              I know the fix
              <span className="muted"> · {kind === "none" ? "optional" : `${kind}, ${scope}`}</span>
            </summary>
            <label>
              Countermeasure
              <select value={kind} onChange={(e) => changeKind(e.target.value)}>
                {p.parts ? null : <option value="none">none</option>}
                {KINDS.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
              <span className="muted small">{KIND_HELP[kind] ?? "No fix: the finding is only flagged."}</span>
            </label>
            {kind !== "none" ? (
              <label>
                Params (JSON)
                <textarea className="mono" rows={6} value={params} onChange={(e) => setParams(e.target.value)} />
              </label>
            ) : null}
            <label>
              Scope
              <select value={scope} onChange={(e) => setScope(e.target.value as "standing" | "one-off")}>
                <option value="standing">standing: every load from now on</option>
                <option value="one-off">one-off: this incident only</option>
              </select>
            </label>
          </details>
          {p.parts ? (
            <div className="muted small">
              {p.parts.length} rules, one file each:
              <ol className="propose-parts mono">
                {p.parts.map((x, i) => (
                  <li key={i} title={JSON.stringify(x.predicate)}>
                    {x.title}
                  </li>
                ))}
              </ol>
              <span className="mono">shared: {JSON.stringify(p.predicate)}</span>
            </div>
          ) : (
            <div className="muted small mono">applies to: {JSON.stringify(p.predicate)}</div>
          )}
          <div className="propose-where small">
            {repo === null ? (
              <span className="muted">Looking for the rules repo…</span>
            ) : repo.repo ? (
              <>
                <span>
                  Files an issue in <span className="mono">{repo.repo}</span>
                  {kind !== "none" ? `, and a draft pull request with the rule${p.parts ? "s" : ""}` : ""}.
                </span>
                {repo.error ? <span className="error">Could not list its open issues: {repo.error}</span> : null}
                {repo.open.length ? (
                  <div className="propose-open">
                    <span className="muted">Already open for {p.table}:</span>
                    <ul>
                      {repo.open.map((i) => (
                        <li key={i.number}>
                          <a href={i.url} target="_blank" rel="noreferrer">
                            #{i.number}
                          </a>{" "}
                          {i.title}
                          {i.has_fix ? <span className="muted"> · has a rule</span> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : (
              <span className="muted">No rules repo is set (SILVERHAND_RULES_REPO): recorded on this machine only.</span>
            )}
          </div>
        </div>
        {err ? <div className="error propose-error">{err}</div> : null}
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={submit} disabled={busy || !title.trim()}>
            {kind === "none" ? "Flag for review" : "Flag with this fix"}
          </button>
        </div>
      </div>
    </div>
  );
}
