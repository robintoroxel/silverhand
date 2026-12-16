// The Anomalies page's one list: recorded anomalies first, ordered by where they are in the workflow
// (proposed → confirmed → deployed → rejected, shown as dismissed) and then newest first, each with its scan findings folded
// underneath; then the scan's open findings, most severe first, where findings on one table over the same
// window are folded into a group (see groups.ts); dismissed ones last. One lifecycle:
// open (the scan flagged it) → proposed (a person recorded it) → confirmed → deployed, or dismissed: a finding
// judged ordinary, or a recorded anomaly rejected after review (one status on screen, two records underneath).
// Click a row for its detail view below; ↑/↓ step through the visible rows, Esc closes. The status is a pill
// in the status colour, with a stripe down the row's left edge; click the pill for the row's next steps.

import { useEffect, useMemo, useRef, useState } from "react";
import type { Anomaly, Finding, ScanState, Status } from "../api";
import { brief, fmtDuration } from "../format";
import { fmtSeverity, isUndated, linkedAnomaly, shownStatus, STATUS_COLORS, type FindingStatus, type Mark } from "../shared/findings";
import { TESTS_HELP } from "../shared/ScanControl";
import { fmtLocal } from "../format";
import { groupFindings, type Group } from "./groups";
import { ACTIONS } from "./AnomalyDetail";
import { StatusPill, type Step } from "./StatusPill";

export type Sel = { kind: "finding"; id: string } | { kind: "anomaly"; id: string } | { kind: "group"; id: string } | null;

const WORKFLOW: FindingStatus[] = ["proposed", "confirmed", "deployed", "rejected"];
const ALL: FindingStatus[] = ["open", "proposed", "confirmed", "deployed", "dismissed"];
const DEFAULT_ON: FindingStatus[] = ["open", "proposed", "confirmed", "deployed"];
const FILTER_HELP: Record<FindingStatus, string> = {
  open: "Flagged by the scan, nobody has decided yet",
  proposed: "Recorded by a person, waiting for confirmation",
  confirmed: "Confirmed; its countermeasure can be deployed",
  deployed: "Its countermeasure runs in the ETL",
  rejected: "A recorded anomaly that was turned down",
  dismissed: "Not an anomaly: scan findings judged ordinary, and recorded anomalies rejected after review (who, when and why are recorded)",
};

const ms = (s: string | null | undefined, fallback: number) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : fallback);

interface Props {
  scan: ScanState | null;
  marks: Mark[];
  anomalies: Anomaly[];
  sel: Sel;
  /** "click" adds a history entry, "key" (↑/↓, Esc) replaces it */
  onSelect: (s: Sel, how: "click" | "key") => void;
  onDismiss: (f: Finding, dismissed: boolean) => void;
  onProposeFinding: (f: Finding) => void;
  onProposeGroup: (g: Group) => void;
  onDismissGroup: (g: Group, dismissed: boolean) => void;
  onStatus: (a: Anomaly, to: Status) => Promise<unknown>;
}

/** The stripe down a row's left edge, in its status colour. */
const stripe = (s: FindingStatus) => ({ "--st": STATUS_COLORS[s] }) as React.CSSProperties;

type Row =
  | { kind: "anomaly"; a: Anomaly; kids: Mark[] }
  | { kind: "group"; g: Group }
  | { kind: "finding"; m: Mark; parent: { a: Anomaly } | { g: Group } | null };
const rowId = (r: Row) => (r.kind === "anomaly" ? r.a.anomaly_id : r.kind === "group" ? r.g.key : r.m.f.id);

export function WorkList({ scan, marks, anomalies, sel, onSelect, onDismiss, onProposeFinding, onProposeGroup, onDismissGroup, onStatus }: Props) {
  // the next steps from each status, for the pill's menu
  const anomalySteps = (a: Anomaly): Step[] => ACTIONS[a.status].map((x) => ({ label: x.label, help: x.help, primary: x.primary, run: () => onStatus(a, x.to) }));
  const findingSteps = (f: Finding, st: FindingStatus): Step[] =>
    st === "open"
      ? [
          { label: "Propose as anomaly…", help: "Record it as an anomaly: the predicate is the finding's", primary: true, run: () => onProposeFinding(f) },
          { label: "Dismiss", help: "Ordinary: recorded as dismissed (give a reason in the detail view)", run: () => onDismiss(f, true) },
        ]
      : st === "dismissed"
        ? [{ label: "Reopen", help: "Withdraw the dismissal: the finding is open again", run: () => onDismiss(f, false) }]
        : [];
  const groupSteps = (g: Group): Step[] =>
    g.status === "open"
      ? [
          { label: "Propose as one anomaly…", help: "Record the window as one anomaly; every finding of the group is attached", primary: true, run: () => onProposeGroup(g) },
          { label: "Dismiss all", help: "Every open finding of the group is ordinary", run: () => onDismissGroup(g, true) },
        ]
      : [{ label: "Reopen all", help: "Withdraw the dismissals: the findings are open again", run: () => onDismissGroup(g, false) }];
  const [on, setOn] = useState<Set<FindingStatus>>(() => {
    try {
      const v = JSON.parse(localStorage.getItem("sh.manage.filter") ?? "null");
      if (Array.isArray(v)) return new Set(v);
    } catch {
      /* default */
    }
    return new Set(DEFAULT_ON);
  });
  useEffect(() => localStorage.setItem("sh.manage.filter", JSON.stringify([...on])), [on]);
  const [table, setTable] = useState("");
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const tz = scan?.tz ?? "UTC";

  // findings that arrived since the last render flash once
  const seen = useRef<Set<string> | null>(null);
  const fresh = useMemo(() => {
    const prev = seen.current;
    const now = new Set(marks.map((m) => m.f.id));
    seen.current = now;
    return prev && scan?.state === "running" ? new Set([...now].filter((id) => !prev.has(id))) : new Set<string>();
  }, [marks]); // eslint-disable-line react-hooks/exhaustive-deps

  // every finding goes under the anomaly it has become, or into a group of findings with the same window, or stands alone
  const { recs, loose } = useMemo(() => {
    const kids = new Map<string, Mark[]>();
    const loose: Mark[] = [];
    for (const m of marks) {
      const a = linkedAnomaly(m.f, anomalies);
      if (a) kids.set(a.anomaly_id, [...(kids.get(a.anomaly_id) ?? []), m]);
      else loose.push(m);
    }
    const recs = [...anomalies]
      .sort((x, y) => WORKFLOW.indexOf(x.status) - WORKFLOW.indexOf(y.status) || y.created_at.localeCompare(x.created_at))
      .map((a) => ({ a, kids: (kids.get(a.anomaly_id) ?? []).sort((p, q) => q.f.severity - p.f.severity) }));
    return { recs, loose };
  }, [marks, anomalies]);
  // loose findings: groups and single findings in one ranking, open before dismissed, then by severity
  const items = useMemo(() => {
    const { groups, single } = groupFindings(loose);
    const it: ({ g: Group } | { m: Mark })[] = [...groups.map((g) => ({ g })), ...single.map((m) => ({ m }))];
    const st = (x: (typeof it)[number]) => ("g" in x ? x.g.status : x.m.status);
    const sv = (x: (typeof it)[number]) => ("g" in x ? x.g.severity : x.m.f.severity);
    return it.sort((p, q) => Number(st(p) === "dismissed") - Number(st(q) === "dismissed") || sv(q) - sv(p));
  }, [loose]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(ALL.map((s) => [s, 0])) as Record<FindingStatus, number>;
    for (const r of recs) c[shownStatus(r.a.status)]++;
    for (const x of items) c["g" in x ? x.g.status : shownStatus(x.m.status)]++;
    return c;
  }, [recs, items]);
  const tables = useMemo(() => [...new Set([...marks.map((m) => m.f.table), ...anomalies.map((a) => a.table_name)])].sort(), [marks, anomalies]);

  // where the selection lives: its anomaly or group unfolds, filters that hide it step aside
  const selRec = sel?.kind === "finding" ? recs.find((r) => r.kids.some((m) => m.f.id === sel.id)) : null;
  const selItem =
    sel?.kind === "finding" ? items.find((x) => ("g" in x ? x.g.members.some((m) => m.f.id === sel.id) : x.m.f.id === sel.id)) : sel?.kind === "group" ? items.find((x) => "g" in x && x.g.key === sel.id) : null;
  const parentKey = selRec ? selRec.a.anomaly_id : selItem && "g" in selItem && sel?.kind === "finding" ? selItem.g.key : null;
  const selStatus: FindingStatus | null =
    sel?.kind === "anomaly"
      ? (anomalies.find((a) => a.anomaly_id === sel.id)?.status ?? null)
      : selRec
        ? selRec.a.status
        : selItem
          ? "g" in selItem
            ? selItem.g.status
            : selItem.m.status
          : null;
  const selTable =
    sel?.kind === "anomaly" ? anomalies.find((a) => a.anomaly_id === sel.id)?.table_name : selItem && "g" in selItem ? selItem.g.table : marks.find((m) => m.f.id === sel?.id)?.f.table;
  useEffect(() => {
    if (parentKey && !unfolded.has(parentKey)) setUnfolded((u) => new Set(u).add(parentKey));
    if (selStatus && !on.has(shownStatus(selStatus))) setOn((o) => new Set(o).add(shownStatus(selStatus)));
    if (table && selTable && selTable !== table) setTable("");
  }, [sel?.kind, sel?.id, parentKey, selStatus, selTable]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const inTable = (t: string) => !table || t === table;
    for (const r of recs) {
      if (!on.has(shownStatus(r.a.status)) || !inTable(r.a.table_name)) continue;
      out.push({ kind: "anomaly", a: r.a, kids: r.kids });
      if (unfolded.has(r.a.anomaly_id)) for (const m of r.kids) out.push({ kind: "finding", m, parent: { a: r.a } });
    }
    for (const x of items) {
      if ("g" in x) {
        if (!on.has(x.g.status) || !inTable(x.g.table)) continue;
        out.push({ kind: "group", g: x.g });
        if (unfolded.has(x.g.key)) for (const m of x.g.members) out.push({ kind: "finding", m, parent: { g: x.g } });
      } else if (on.has(shownStatus(x.m.status)) && inTable(x.m.f.table)) out.push({ kind: "finding", m: x.m, parent: null });
    }
    return out;
  }, [recs, items, on, table, unfolded]);
  const rowSel = (r: Row): Sel => ({ kind: r.kind, id: rowId(r) });
  const isSel = (r: Row) => !!sel && sel.kind === r.kind && sel.id === rowId(r);

  // ↑/↓ step through the visible rows, Esc closes the detail view
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!sel) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest("input, textarea, select")) return;
      if (e.key === "Escape") return onSelect(null, "key");
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const i = rows.findIndex(isSel);
      const j = i < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
      if (rows[j]) {
        e.preventDefault();
        onSelect(rowSel(rows[j]), "key");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel, rows, onSelect]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    body.current?.querySelector("tr.selected")?.scrollIntoView({ block: "nearest" });
  }, [sel?.id, rows.length]);

  const toggle = (s: FindingStatus) =>
    setOn((o) => {
      const n = new Set(o);
      if (n.has(s)) n.delete(s);
      else n.add(s);
      return n;
    });
  const unfold = (id: string) => setUnfolded((u) => (u.has(id) ? u : new Set(u).add(id)));
  const fold = (id: string) =>
    setUnfolded((u) => {
      const n = new Set(u);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const running = scan?.state === "running";
  const hidden = recs.length + items.length - rows.filter((r) => r.kind !== "finding" || !r.parent).length;

  return (
    <div className="detail findings worklist">
      <div className="detail-head">
        <div className="filters">
          {ALL.map((s) => (
            <button key={s} className={on.has(s) ? "active" : ""} onClick={() => toggle(s)} title={`${FILTER_HELP[s]}\nclick to ${on.has(s) ? "hide" : "show"}`}>
              <span className="dot" style={{ background: STATUS_COLORS[s] }} /> {s} <b>{counts[s]}</b>
            </button>
          ))}
        </div>
        {tables.length > 1 ? (
          <select value={table} onChange={(e) => setTable(e.target.value)} title="Only this table">
            <option value="">all tables</option>
            {tables.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        ) : null}
        <span className="muted small" title={TESTS_HELP}>
          {scan?.state === "idle" || !scan ? "run the tests to scan every table ⓘ" : `findings ranked by severity (× normal)${running ? ", scan running" : ""} ⓘ`}
          {hidden > 0 ? ` · ${hidden} hidden by the filters` : ""}
        </span>
      </div>
      <div className="findings-body" ref={body}>
        {scan?.state === "error" ? <p className="err">Scan failed: {scan.error}</p> : null}
        {rows.length === 0 ? (
          <p className="muted">
            {recs.length + items.length === 0
              ? "Nothing yet: run the tests, or pick a day on Daily Counts or Value Shapes and use Propose anomaly…"
              : "Nothing with the statuses shown: switch one on above."}
          </p>
        ) : null}
        <table className="events-table findings-table">
          <thead>
            <tr>
              <th>status</th>
              <th className="num">severity</th>
              <th>table</th>
              <th>test</th>
              <th>what</th>
              <th>when ({tz})</th>
              <th className="num">for</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              if (r.kind === "anomaly") {
                const a = r.a;
                const st = ms(a.predicate.time?.start, NaN);
                const en = ms(a.predicate.time?.end, NaN);
                const peak = r.kids.length ? Math.max(...r.kids.map((m) => m.f.severity)) : null;
                const open = unfolded.has(a.anomaly_id);
                return (
                  <tr
                    key={a.anomaly_id}
                    className={`anomaly-row${a.status === "rejected" ? " dismissed" : ""}${isSel(r) ? " selected" : ""}`}
                    style={stripe(a.status)}
                    onClick={() => {
                      if (!isSel(r)) unfold(a.anomaly_id);
                      onSelect(isSel(r) ? null : rowSel(r), "click");
                    }}
                    title={`Recorded anomaly (${a.status === "rejected" ? "dismissed: rejected after review" : a.status}): show it in the detail view below\n${a.predicate_text}`}
                  >
                    <td className="nowrap">
                      <StatusPill status={a.status} steps={anomalySteps(a)} />
                    </td>
                    <td className="num sev">{peak !== null ? fmtSeverity(peak) : <span className="muted">–</span>}</td>
                    <td>{a.table_name}</td>
                    <td className="nowrap">
                      {a.countermeasure ? <span className="mono small">⚙ {a.countermeasure.kind}</span> : <span className="muted small">no countermeasure</span>}
                    </td>
                    <td className="what">
                      <b>{a.title}</b>
                      {r.kids.length ? (
                        <button
                          className="link fold"
                          onClick={(e) => {
                            e.stopPropagation();
                            fold(a.anomaly_id);
                          }}
                          title={open ? "Fold its findings away" : "Show the scan findings under it"}
                        >
                          {open ? "▾" : "▸"} {r.kids.length} finding{r.kids.length > 1 ? "s" : ""}
                        </button>
                      ) : null}
                    </td>
                    <td className="nowrap">
                      {Number.isFinite(st) ? fmtLocal(st, tz, "hour") : <span className="muted">{isUndated(a) ? "no date" : "all time"}</span>}
                      {Number.isFinite(en) ? <span className="muted"> → {fmtLocal(en, tz, "hour")}</span> : null}
                    </td>
                    <td className="num">{Number.isFinite(st) && Number.isFinite(en) ? fmtDuration(en - st) : ""}</td>
                  </tr>
                );
              }
              if (r.kind === "group") {
                const g = r.g;
                const open = unfolded.has(g.key);
                const tests = [...new Set(g.members.map((m) => m.f.test_label))];
                return (
                  <tr
                    key={g.key}
                    className={`group-row${g.status === "dismissed" ? " dismissed" : ""}${fresh.has(g.members[0].f.id) ? " fresh" : ""}${isSel(r) ? " selected" : ""}`}
                    style={stripe(g.status)}
                    onClick={() => {
                      if (!isSel(r)) unfold(g.key);
                      onSelect(isSel(r) ? null : rowSel(r), "click");
                    }}
                    title={`${g.members.length} findings on ${g.table} over the same window (same rows): show them together below\n${g.members.map((m) => `${m.f.test_label} ${fmtSeverity(m.f.severity)}: ${m.f.text}`).join("\n")}`}
                  >
                    <td className="nowrap">
                      <StatusPill status={g.status} steps={groupSteps(g)} />
                    </td>
                    <td className="num sev">{fmtSeverity(g.severity)}</td>
                    <td>{g.table}</td>
                    <td className="nowrap muted">same window</td>
                    <td className="what">
                      <button
                        className="link fold"
                        onClick={(e) => {
                          e.stopPropagation();
                          fold(g.key);
                        }}
                        title={open ? "Fold the findings away" : "Show the findings in this window"}
                      >
                        {open ? "▾" : "▸"} {g.members.length} findings
                      </button>{" "}
                      <span>{tests.slice(0, 4).join(", ")}{tests.length > 4 ? ", …" : ""}</span>
                    </td>
                    <td className="nowrap">
                      {fmtLocal(g.start, tz, g.grain)}
                      {g.end - g.start > (g.grain === "hour" ? 3_600_000 : 86_400_000) ? <span className="muted"> → {fmtLocal(g.end - 1, tz, g.grain)}</span> : null}
                    </td>
                    <td className="num">{fmtDuration(g.end - g.start)}</td>
                  </tr>
                );
              }
              const { m, parent } = r;
              const f = m.f;
              return (
                <tr
                  key={f.id}
                  className={`${parent ? "kid" : ""}${fresh.has(f.id) ? " fresh" : ""}${m.status === "dismissed" ? " dismissed" : ""}${isSel(r) ? " selected" : ""}`}
                  style={stripe(parent && "a" in parent ? parent.a.status : m.status)}
                  onClick={() => onSelect(isSel(r) ? null : rowSel(r), "click")}
                  title={`Show it in the detail view below (↑/↓ to step through)${f.also.length ? "\nalso: " + f.also.map((a) => `${a.test} ×${a.severity}`).join(", ") : ""}${
                    f.dismissal?.comment ? `\ndismissed: “${f.dismissal.comment}”` : ""
                  }`}
                >
                  <td className="nowrap">
                    {parent && "a" in parent ? (
                      <span className="muted small kid-mark" title={f.anomaly_id === parent.a.anomaly_id ? "attached by a person" : "same table, overlapping time"}>
                        └ {f.anomaly_id === parent.a.anomaly_id ? "attached" : "overlaps"}
                      </span>
                    ) : parent ? (
                      <span className="small kid-mark">
                        └ <StatusPill status={m.status} steps={findingSteps(f, m.status)} small />
                      </span>
                    ) : (
                      <StatusPill status={m.status} steps={findingSteps(f, m.status)} />
                    )}
                  </td>
                  <td className="num sev">{fmtSeverity(f.severity)}</td>
                  <td>{f.table}</td>
                  <td className="nowrap">
                    {f.test_label}
                    {f.also.length ? <span className="muted"> +{f.also.length}</span> : null}
                  </td>
                  <td className="what" title={f.text}>
                    {brief(f.text)}
                  </td>
                  <td className="nowrap">
                    {fmtLocal(f.start, tz, f.grain)}
                    {f.bins > 1 ? <span className="muted"> → {fmtLocal(f.end - 1, tz, f.grain)}</span> : null}
                  </td>
                  <td className="num">{fmtDuration(f.end - f.start)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
