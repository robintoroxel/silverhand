// Anomalies page: one list for recorded anomalies and the scan's findings (WorkList), and one detail view
// below it for whichever row is selected: an anomaly (workflow, countermeasure, history) or a finding (what
// the test measured, in context). The selection lives in the URL (#/manage?anomaly=… or ?finding=…).

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Anomaly, type Catalog, type Finding, type ScanState } from "../api";
import { linkedAnomaly, toMarks } from "../shared/findings";
import { GroupDetail } from "./GroupDetail";
import { groupFindings, parseGroupKey, type Group } from "./groups";
import { FindingDetail } from "./FindingDetail";
import { AnomalyDetail, StaleAnomaly } from "./AnomalyDetail";
import { ScanControl } from "../shared/ScanControl";
import { WorkList, type Sel } from "./WorkList";
import type { ScanApi } from "../scan";
import { countsHash, dayOf, hourOf, loomHash, navigate, pageHash, pagesOf, PAGE_LABEL, type FindingRef, type LinkRange } from "../links";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { brief, isoNoZ } from "../format";

interface Props {
  anomalies: Anomaly[];
  /** false until the first load of the anomalies: a link to one waits for it */
  anomaliesLoaded: boolean;
  reload: () => void;
  catalog: Catalog;
  /** The generic scan: run it here, watch it, look at a finding below, and open it on its page. */
  scan: ScanApi;
  /** The row in the detail view, from the URL, so a link opens it. */
  sel: Sel;
  linkRange: LinkRange | null;
  linkView: string | null;
  select: (f: FindingRef | null, how: { replace?: boolean; view?: string | null }) => void;
  selectAnomaly: (id: string, how: { replace?: boolean }) => void;
  selectGroup: (key: string, how: { replace?: boolean }) => void;
}

export function ManagePage({ anomalies, anomaliesLoaded, reload, catalog, scan, sel, linkRange, linkView, select, selectAnomaly, selectGroup }: Props) {
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const marks = useMemo(() => toMarks(scan.scan?.findings ?? [], anomalies), [scan.scan, anomalies]);
  const tz = scan.scan?.tz ?? "UTC";
  const openRange = (r: LinkRange) => navigate(countsHash({ day: dayOf(r.start, tz), pick: r.table }));
  const selMark = sel?.kind === "finding" ? (marks.find((m) => m.f.id === sel.id) ?? null) : null;
  const selAnomaly = sel?.kind === "anomaly" ? (anomalies.find((a) => a.anomaly_id === sel.id) ?? null) : null;
  const linked = selMark ? linkedAnomaly(selMark.f, anomalies) : null;
  // automatic groups among the findings that are not under a recorded anomaly (the list builds the same)
  const groups = useMemo(() => groupFindings(marks.filter((m) => !linkedAnomaly(m.f, anomalies))).groups, [marks, anomalies]);
  const selGroup = sel?.kind === "group" ? (groups.find((g) => g.key === sel.id) ?? null) : null;
  const groupOf = selMark ? (groups.find((g) => g.members.some((m) => m.f.id === selMark.f.id)) ?? null) : null;
  const under = useMemo(
    () => (selAnomaly ? marks.filter((m) => linkedAnomaly(m.f, anomalies)?.anomaly_id === selAnomaly.anomaly_id).sort((p, q) => q.f.severity - p.f.severity) : []),
    [selAnomaly, marks, anomalies],
  );
  // recording a finding, or a group's window, as an anomaly: from the status pill in the list or the detail view
  const proposeFinding = (f: Finding) =>
    setProposal({
      table: f.table,
      predicate: f.predicate,
      title: brief(f.text),
      description: `Scan finding: ${f.test_label}, ${f.text}`,
      columns: f.column ? [f.column] : [],
      snapshot: { source: "finding", finding: f.id, test: f.test, severity: f.severity, text: f.text },
      findings: [f],
    });
  const proposeGroup = (g: Group) => {
    const t = catalog.tables.find((x) => x.name === g.table);
    setProposal({
      table: g.table,
      predicate: { table: g.table, time: { column: t?.x ?? "", start: isoNoZ(g.start), end: isoNoZ(g.end) } },
      title: brief(g.members[0].f.text),
      description: g.members.map((m) => `${m.f.test_label}: ${m.f.text}`).join("\n"),
      columns: [...new Set(g.members.map((m) => m.f.column).filter((c): c is string => !!c))],
      snapshot: { source: "group", findings: g.members.map((m) => m.f.id) },
      findings: g.members.map((m) => m.f),
    });
  };
  const dismissGroup = (g: Group, dismissed: boolean, comment?: string) =>
    g.members.filter((m) => m.status === (dismissed ? "open" : "dismissed")).forEach((m) => scan.dismiss(m.f, dismissed, comment));
  const onSelect = (s: Sel, how: "click" | "key") => {
    const replace = how === "key";
    if (!s) return select(null, { replace });
    if (s.kind === "anomaly") return selectAnomaly(s.id, { replace });
    if (s.kind === "group") return selectGroup(s.id, { replace });
    const m = marks.find((x) => x.f.id === s.id);
    if (m) select(m.f, { replace });
  };

  // the list's share of the height while a detail view is open: dragged by the splitter, remembered
  const main = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(() => {
    const v = Number(localStorage.getItem("sh.manage.split"));
    return v > 0.05 && v < 0.95 ? v : 0.36;
  });
  useEffect(() => localStorage.setItem("sh.manage.split", String(split)), [split]);

  useEffect(() => {
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, [reload]);

  return (
    <div className="manage">
      <div className="toolbar">
        <ScanControl scan={scan.scan} onRun={scan.run} />
        {scan.error ? <span className="err small">{scan.error}</span> : null}
        <span className="spacer" />
        <span className="muted small">
          open → proposed → confirmed → deployed · click a row's status for its next step: <b>Propose as anomaly…</b> records a finding, <b>Dismiss</b> marks it ordinary
        </span>
      </div>
      <div className={`manage-main${sel ? " with-detail" : ""}`} ref={main} style={sel ? { gridTemplateRows: `${(split * 100).toFixed(2)}% 7px minmax(0, 1fr)` } : undefined}>
        <div className="manage-top">
          <WorkList
            scan={scan.scan}
            marks={marks}
            anomalies={anomalies}
            sel={sel}
            onSelect={onSelect}
            onDismiss={scan.dismiss}
            onProposeFinding={proposeFinding}
            onProposeGroup={proposeGroup}
            onDismissGroup={dismissGroup}
            onStatus={(a, to) => api.setStatus(a.anomaly_id, to, "").then(reload)}
          />
        </div>
        {sel ? <Splitter main={main} split={split} setSplit={setSplit} /> : null}
        {selMark ? (
          <FindingDetail
            mark={selMark}
            tz={tz}
            linked={linked}
            onOpenAnomaly={(id) => selectAnomaly(id, {})}
            group={groupOf}
            onOpenGroup={(key) => selectGroup(key, {})}
            onSolo={(on) => scan.solo(selMark.f, on)}
            onPropose={() => proposeFinding(selMark.f)}
            view={linkView}
            onView={(v) => select(selMark.f, { replace: true, view: v })}
            marks={marks}
            anomalies={anomalies}
            onLink={(ids, aid) => scan.link(ids, aid).then(reload)}
            onPick={(f) => select(f, {})}
            open={pagesOf(selMark.f).map((p) => ({ label: PAGE_LABEL[p], go: () => navigate(pageHash(selMark.f, p, tz)) }))}
            onDismiss={(d, comment) => scan.dismiss(selMark.f, d, comment)}
            onClose={() => select(null, {})}
          />
        ) : selAnomaly ? (
          <AnomalyDetail
            a={selAnomaly}
            findings={under}
            tz={tz}
            reload={reload}
            onPick={(f) => select(f, {})}
            onDetach={(id) => scan.link([id], null).then(reload)}
            onClose={() => select(null, {})}
          />
        ) : selGroup ? (
          <GroupDetail
            g={selGroup}
            marks={marks}
            tz={tz}
            onPick={(f) => select(f, {})}
            onDismissAll={(comment) => dismissGroup(selGroup, true, comment)}
            onReopenAll={() => dismissGroup(selGroup, false)}
            onPropose={() => proposeGroup(selGroup)}
            onOpen={() => openRange({ table: selGroup.table, start: selGroup.start, end: selGroup.end })}
            onOpenLoom={() => navigate(loomHash({ table: selGroup.table, day: dayOf(selGroup.start, tz), hour: hourOf(selGroup.start, tz) }))}
            onSolo={(f) => {
              scan.solo(f, true);
              // two members left means one: the group dissolves, so show the finding that was taken out
              if (selGroup.members.length <= 2) select(f, { replace: true });
            }}
            onClose={() => select(null, {})}
          />
        ) : sel?.kind === "group" ? (
          <StaleGroup k={sel.id} scanReady={!!scan.scan} openRange={openRange} onClose={() => select(null, {})} />
        ) : sel?.kind === "anomaly" && anomaliesLoaded ? (
          <StaleAnomaly scan={scan.scan} onClose={() => select(null, {})} />
        ) : sel?.kind === "finding" ? (
          <StaleLink scan={scan.scan} range={linkRange} openRange={openRange} onClose={() => select(null, {})} />
        ) : null}
      </div>
      {proposal ? (
        <ProposeDialog
          p={proposal}
          table={catalog.tables.find((t) => t.name === proposal.table)!}
          onCancel={() => setProposal(null)}
          onDone={async (a, ids) => {
            setProposal(null);
            if (ids.length) await scan.link(ids, a.anomaly_id);
            reload();
            selectAnomaly(a.anomaly_id, {});
          }}
        />
      ) : null}
    </div>
  );
}

/** A link to a finding the current scan does not have: say so, and offer the stretch it pointed at. */
function StaleLink({ scan, range, openRange, onClose }: { scan: ScanState | null; range: LinkRange | null; openRange: (r: LinkRange) => void; onClose: () => void }) {
  const when = scan?.finished ? new Date(scan.finished * 1000).toLocaleString("en-GB") : null;
  return (
    <div className="detail finding-detail">
      <div className="detail-head">
        <b>Linked finding</b>
        <span className="spacer" />
        <button onClick={onClose} title="Close">
          ×
        </button>
      </div>
      <div className="fd-pad">
        {!scan ? (
          <p className="muted">Loading the scan…</p>
        ) : scan.state === "running" ? (
          <p className="muted">The scan is running: the finding appears once its table has been tested.</p>
        ) : (
          <>
            <p>
              This finding is not in the current scan{when ? ` (run ${when})` : scan.state === "idle" ? " (no scan has run yet)" : ""}. The data or the tests have changed
              since the link was made, or the scan has not been run here.
            </p>
            {range ? (
              <p>
                It pointed at <b className="mono">{range.table}</b>, {new Date(range.start).toISOString().slice(0, 16).replace("T", " ")} →{" "}
                {new Date(range.end).toISOString().slice(0, 16).replace("T", " ")} UTC.{" "}
                <button className="primary" onClick={() => openRange(range)}>
                  Open that day in Daily Counts ↗
                </button>
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** A link to a group the current scan does not form (findings dismissed into an anomaly, taken out, or other data). */
function StaleGroup({ k, scanReady, openRange, onClose }: { k: string; scanReady: boolean; openRange: (r: LinkRange) => void; onClose: () => void }) {
  const r = parseGroupKey(k);
  return (
    <div className="detail finding-detail">
      <div className="detail-head">
        <b>Linked group</b>
        <span className="spacer" />
        <button onClick={onClose} title="Close">
          ×
        </button>
      </div>
      <div className="fd-pad">
        {!scanReady ? (
          <p className="muted">Loading the scan…</p>
        ) : (
          <p>
            There is no such group now: its findings were recorded as an anomaly, taken out of it, or the scan has changed.{" "}
            {r ? (
              <>
                It covered <b className="mono">{r.table}</b>, {new Date(r.start).toISOString().slice(0, 16).replace("T", " ")} → {new Date(r.end).toISOString().slice(0, 16).replace("T", " ")} UTC.{" "}
                <button className="primary" onClick={() => openRange(r)}>
                  Open that day in Daily Counts ↗
                </button>
              </>
            ) : null}
          </p>
        )}
      </div>
    </div>
  );
}


/** The bar between the list and the detail view: drag it to share the height; double-click resets. */
function Splitter({ main, split, setSplit }: { main: React.RefObject<HTMLDivElement | null>; split: number; setSplit: (v: number) => void }) {
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = main.current?.getBoundingClientRect();
    if (!box) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const MIN = 80; // px each side keeps
    const move = (ev: PointerEvent) => {
      const y = Math.min(box.height - MIN, Math.max(MIN, ev.clientY - box.top));
      setSplit(y / box.height);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      document.body.classList.remove("dragging-split");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    document.body.classList.add("dragging-split");
  };
  return (
    <div
      className="splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-valuenow={Math.round(split * 100)}
      title="Drag to resize the list and the detail view · double-click to reset"
      onPointerDown={onDown}
      onDoubleClick={() => setSplit(0.36)}
    />
  );
}
