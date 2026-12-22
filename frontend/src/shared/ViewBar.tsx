// The bar under the header, the same on every page: which table, the page's own switches, the segment the table is
// kept to, what usual is, and a zoom-out back to the whole span. Each page fills it with its own state and links.
import type { ReactNode } from "react";
import type { SplitColumn, TableInfo } from "../api";
import type { Segment, Win } from "../links";
import type { Ref } from "./reference";
import { RefPicker } from "./SelectionPanel";
import { SegmentControl } from "./segments";

export function ViewBar({ tables, table, allTables, onTable, children, segTable, splits, split, seg, canSplit, onSeg, segments = true, against, tz, selWin, onRef, onHome, homeOff }: {
  tables: TableInfo[];
  /** the table chosen in the bar, null for all of them */
  table: string | null;
  /** what the bar's "no table" choice says the page shows; null: the page always shows one table */
  allTables: string | null;
  onTable: (table: string | null) => void;
  /** the page's own switches */
  children?: ReactNode;
  /** the table a segment or a split applies to (on Daily Counts also one picked among all tables); null: none yet */
  segTable: string | null;
  splits: SplitColumn[];
  split: string | null;
  seg: Segment | null;
  canSplit: boolean;
  onSeg: (split: string | null, seg: Segment | null) => void;
  /** false on a page whose diagram has no segments */
  segments?: boolean;
  against: Ref;
  tz: string;
  selWin: Win | null;
  /** null until the page has what usual is measured over */
  onRef: ((r: Ref) => void) | null;
  /** zoom out to everything, on pages that zoom */
  onHome?: () => void;
  homeOff?: boolean;
}) {
  return (
    <div className="view-bar">
      <label className="view-ctl small">
        <span className="muted small">Table</span>
        <select value={table ?? ""} onChange={(e) => onTable(e.target.value || null)}>
          {allTables !== null ? <option value="">{allTables}</option> : null}
          {[...tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((t) => (
            <option key={t.name} value={t.name}>
              {t.database}.{t.schema}.{t.name}
            </option>
          ))}
        </select>
      </label>
      {children ? <div className="view-ctl">{children}</div> : null}
      {!segments ? null : segTable ? (
        <SegmentControl table={segTable} splits={splits} split={split} seg={seg} canSplit={canSplit} onChange={onSeg} />
      ) : (
        <span className="muted small">Select a table to split it or keep to a segment.</span>
      )}
      {onRef ? <RefPicker against={against} tz={tz} selWin={selWin} onChange={onRef} /> : null}
      {onHome ? (
        <button type="button" className="zoom-out" onClick={onHome} disabled={homeOff} title="Zoom out to the whole span (0)" aria-label="Zoom out to the whole span">
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="6" fill="none" stroke="currentColor" strokeWidth="2.4" />
            <path d="M5.5 8.5h6M13 13l5 5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}
