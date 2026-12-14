// Toolbar control for the generic scan, and what its tests are.

import { useEffect, useState } from "react";
import type { ScanState } from "../api";
import { fmtDuration } from "../format";

export const TESTS_HELP =
  "Generic tests, no domain knowledge: row count, duplicate rows, null share, extreme values, level shift, spread change, " +
  "category mix and new values, per table and column (and per entity where a column splits a table evenly). " +
  "Each bin is compared with the same weekday (and hour) over the previous six weeks. " +
  "Severity is one scale for all tests: × normal (counts: observed ÷ expected; level: shift ÷ its typical movement).";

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
