// The scan's findings, most severe first: what the generic tests flagged, live while a run is going.
// Click a row to look at it in the detail view below (↑/↓ step through the list); dismiss what is ordinary.

import { useEffect, useMemo, useRef, useState } from "react";
import type { Finding, ScanState } from "../api";
import { fmtDuration } from "../format";
import { fmtSeverity, STATUS_LABEL, type Mark } from "./findingTicks";
import { fmtLocal } from "./Timeline";

interface Props {
  scan: ScanState | null;
  marks: Mark[];
  /** The row shown in the detail view. */
  selected?: string | null;
  /** "click" adds a history entry, "key" (↑/↓, Esc) replaces it */
  onSelect: (f: Finding | null, how: "click" | "key") => void;
  onDismiss: (f: Finding, dismissed: boolean) => void;
  /** Extra controls in the head (the count-events switch in row-count mode). */
  head?: React.ReactNode;
}

export const TESTS_HELP =
  "Generic tests, no domain knowledge: row count, duplicate rows, null share, extreme values, level shift, spread change, " +
  "category mix and new values, per table and column (and per entity where a column splits a table evenly). " +
  "Each bin is compared with the same weekday (and hour) over the previous six weeks. " +
  "Severity is one scale for all tests: × normal (counts: observed ÷ expected; level: shift ÷ its typical movement).";

export function FindingsPanel({ scan, marks, selected, onSelect, onDismiss, head }: Props) {
  const [showDismissed, setShowDismissed] = useState(false);
  const [table, setTable] = useState("");
  // findings that arrived since the last render flash once
  const seen = useRef<Set<string> | null>(null);
  const fresh = useMemo(() => {
    const prev = seen.current;
    const now = new Set(marks.map((m) => m.f.id));
    seen.current = now;
    return prev ? new Set([...now].filter((id) => !prev.has(id))) : new Set<string>();
  }, [marks]);

  const tz = scan?.tz ?? "UTC";
  const tables = useMemo(() => [...new Set(marks.map((m) => m.f.table))].sort(), [marks]);
  const shown = marks.filter((m) => (showDismissed || m.status !== "dismissed") && (!table || m.f.table === table));
  const nDismissed = marks.filter((m) => m.status === "dismissed").length;
  const running = scan?.state === "running";

  // ↑/↓ step through the list, Esc closes the detail view
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest("input, textarea, select")) return;
      if (e.key === "Escape") return onSelect(null, "key");
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const i = shown.findIndex((m) => m.f.id === selected);
      const j = i < 0 ? 0 : Math.min(shown.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
      if (shown[j]) {
        e.preventDefault();
        onSelect(shown[j].f, "key");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, shown, onSelect]);
  // a linked finding hidden by the filters: clear them so it shows
  useEffect(() => {
    const m = marks.find((x) => x.f.id === selected);
    if (!m) return;
    if (table && m.f.table !== table) setTable("");
    if (m.status === "dismissed" && !showDismissed) setShowDismissed(true);
  }, [selected, marks]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    body.current?.querySelector("tr.selected")?.scrollIntoView({ block: "nearest" });
  }, [selected, shown.length]);

  return (
    <div className="detail findings">
      <div className="detail-head">
        <b>Findings</b>
        <span className="muted" title={TESTS_HELP}>
          {scan?.state === "idle" || !scan
            ? "run the tests to scan every table"
            : `${shown.length} of ${marks.length}${running ? " so far" : ""} · ranked by severity (× normal) ⓘ`}
        </span>
        {tables.length > 1 ? (
          <select value={table} onChange={(e) => setTable(e.target.value)} title="Only this table">
            <option value="">all tables</option>
            {tables.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        ) : null}
        {nDismissed ? (
          <label className="toggle">
            <input type="checkbox" checked={showDismissed} onChange={(e) => setShowDismissed(e.target.checked)} /> dismissed ({nDismissed})
          </label>
        ) : null}
        <span className="spacer" />
        {head}
      </div>
      <div className="findings-body" ref={body}>
        {scan?.state === "error" ? <p className="err">Scan failed: {scan.error}</p> : null}
        {scan?.state === "done" && marks.length === 0 ? <p className="muted">No test fired: nothing unusual at this sensitivity.</p> : null}
        <table className="events-table findings-table">
          <thead>
            <tr>
              <th />
              <th className="num">severity</th>
              <th>table</th>
              <th>test</th>
              <th>what</th>
              <th>when ({tz})</th>
              <th className="num">for</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((m) => {
              const f = m.f;
              return (
                <tr
                  key={f.id}
                  className={`${fresh.has(f.id) ? "fresh" : ""}${m.status === "dismissed" ? " dismissed" : ""}${f.id === selected ? " selected" : ""}`}
                  onClick={() => onSelect(f.id === selected ? null : f, "click")}
                  title={`Show it in the detail view below (↑/↓ to step through)\n${STATUS_LABEL[m.status]}${f.also.length ? "\nalso: " + f.also.map((a) => `${a.test} ×${a.severity}`).join(", ") : ""}`}
                >
                  <td>
                    <i className="status-dot" style={{ background: m.color }} title={STATUS_LABEL[m.status]} />
                  </td>
                  <td className="num sev">{fmtSeverity(f.severity)}</td>
                  <td>{f.table}</td>
                  <td className="nowrap">
                    {f.test_label}
                    {f.also.length ? <span className="muted"> +{f.also.length}</span> : null}
                  </td>
                  <td className="what">{f.text}</td>
                  <td className="nowrap">
                    {fmtLocal(f.start, tz, f.grain)}
                    {f.bins > 1 ? <span className="muted"> → {fmtLocal(f.end - 1, tz, f.grain)}</span> : null}
                  </td>
                  <td className="num">{fmtDuration(f.end - f.start)}</td>
                  <td>
                    {m.status === "open" || m.status === "dismissed" ? (
                      <button
                        className="link"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDismiss(f, m.status !== "dismissed");
                        }}
                        title={m.status === "dismissed" ? "Withdraw the dismissal: the finding is open again" : "Ordinary: recorded as dismissed (add a reason in the detail view), hidden from the list"}
                      >
                        {m.status === "dismissed" ? "reopen" : "dismiss"}
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Toolbar control: start a run, or watch it: progress bar, the test running now, findings so far. */
export function ScanControl({ scan, onRun }: { scan: ScanState | null; onRun: () => void }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((x) => x + 1), 30_000); // keeps "x min ago" fresh
    return () => clearInterval(id);
  }, []);
  if (scan?.state === "running") {
    const pct = scan.total ? (100 * scan.done) / scan.total : 0;
    return (
      <span className="scan-run" title="Generic tests over every table and column">
        <span className="scan-bar">
          <i style={{ width: `${pct}%` }} />
        </span>
        <span className="scan-label">
          {scan.done}/{scan.total} · {scan.current ?? "…"}
        </span>
        <b>{scan.findings.length}</b> <span className="muted">findings</span>
      </span>
    );
  }
  const ago = scan?.finished ? fmtDuration(Date.now() - scan.finished * 1000) : null;
  return (
    <span className="scan-run">
      <button className="primary" onClick={onRun} title="Run generic statistical tests on every table: row counts, nulls, extremes, level, spread, category mix, new values, duplicates">
        ▶ run tests
      </button>
      {ago ? <span className="muted">last run {ago} ago</span> : null}
    </span>
  );
}
