// Segments on the diagram pages. A table's cells can be split by a column (Daily Counts, Weekday Patterns), one part
// per value with the most rows and one for the other values, or kept to one segment ("only", every page). Each part is
// a lane: a table, or a segment of it, drawn the way a table is, from the same results computed on its rows only.

import { useEffect, useState } from "react";
import { api, type SplitColumn, type TableInfo, type WhereClause } from "../api";
import { brief, fmtNum } from "../format";
import { fmtSeg, parseSeg, segText, type Segment } from "../links";
import { segClause } from "./SelectionPanel";

/** Parts a split draws: the values with the most rows; the rest are one more part. */
export const LANES = 8;
const LISTED = 12; // values per column in the "only" list

/** A table, or a segment of it, drawn as a table. */
export interface Lane {
  key: string;
  table: string;
  seg: Segment | null;
  /** what it is besides its table: the value, "other values", or "only …" */
  label: string;
}

export const laneKey = (table: string, seg: Segment | null) => (seg ? `${table}\u0000${fmtSeg(seg)}` : table);
export const laneWhere = (t: TableInfo | undefined, seg: Segment | null): WhereClause[] | undefined => (t && seg ? [segClause(t, seg)] : undefined);
/** A lane's name, as a cell or a header says it. */
export const laneName = (l: Lane) => (l.label ? `${l.table} · ${l.label}` : l.table);

/** The lanes of a table: one per part of its split, else the table kept to its segment, else the table. */
export function lanesOf(table: string, split: SplitColumn | null, seg: Segment | null): Lane[] {
  if (split) {
    const top = split.values.slice(0, LANES).map((v) => String(v.value));
    const lanes: Lane[] = top.map((value) => {
      const s = { column: split.column, value };
      return { key: laneKey(table, s), table, seg: s, label: brief(value) };
    });
    if (split.distinct > top.length) {
      const s = { column: split.column, value: "", not: top };
      lanes.push({ key: laneKey(table, s), table, seg: s, label: `other ${split.column}` });
    }
    return lanes;
  }
  return [{ key: laneKey(table, seg), table, seg, label: seg ? `only ${segText(seg)}` : "" }];
}

/** The lane a segment selects among a table's lanes: its part of the split, or the table's only lane. */
export function laneOf(lanes: Lane[], seg: Segment | null): Lane | null {
  if (lanes.length === 1) return lanes[0];
  return seg ? (lanes.find((l) => l.seg && fmtSeg(l.seg) === fmtSeg(seg)) ?? null) : null;
}

const known = new Map<string, Promise<SplitColumn[]>>();
/** The columns a table can be split by; [] while they load or for none. */
export function useSplits(table: string | null): SplitColumn[] {
  const [out, setOut] = useState<{ t: string; c: SplitColumn[] } | null>(null);
  useEffect(() => {
    if (!table) return;
    let live = true;
    if (!known.has(table))
      known.set(
        table,
        api.splits(table).then((r) => r.columns).catch(() => (known.delete(table), [])),
      );
    known.get(table)!.then((c) => live && setOut({ t: table, c }));
    return () => {
      live = false;
    };
  }, [table]);
  return out && out.t === table ? out.c : [];
}

/** Split by / only: what a page does with a table's segments. A split and a segment of another column don't go
 * together: choosing one drops the other. With a split, the segment is the part selected, and only says which. */
export function SegmentControl({ table, splits, split, seg, canSplit, onChange }: {
  table: string;
  splits: SplitColumn[];
  split: string | null;
  seg: Segment | null;
  /** the page draws splits (Daily Counts, Weekday Patterns) */
  canSplit: boolean;
  onChange: (split: string | null, seg: Segment | null) => void;
}) {
  const shownSplit = canSplit ? split : null;
  const listed = (s: Segment) => splits.some((c) => c.column === s.column && c.values.slice(0, LISTED).some((v) => String(v.value) === s.value));
  return (
    <div className="seg-control small">
      {canSplit ? (
        <label title={`Draw ${table} as one part per value with the most rows, and one for the rest`}>
          Split by{" "}
          <select
            value={shownSplit ?? ""}
            onChange={(e) => {
              const v = e.target.value || null;
              onChange(v, v && seg && seg.column !== v ? null : seg);
            }}
          >
            <option value="">none (whole table)</option>
            {splits.map((c) => (
              <option key={c.column} value={c.column}>
                {c.column} ({c.distinct > LANES ? `top ${LANES} of ${fmtNum(c.distinct)}` : `${c.distinct} values`})
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label title={shownSplit ? "The part selected: the panel keeps to its rows" : `Only the rows of ${table} where a column holds one value: the diagram, the panel and Propose keep to them`}>
        {shownSplit ? "Part" : "Only"}{" "}
        <select
          value={seg ? fmtSeg(seg) : ""}
          onChange={(e) => {
            const s = parseSeg(e.target.value);
            onChange(shownSplit && s && s.column !== shownSplit ? null : split, s);
          }}
        >
          <option value="">{shownSplit ? "none" : "all rows"}</option>
          {seg && !listed(seg) ? <option value={fmtSeg(seg)}>{brief(segText(seg))}</option> : null}
          {splits
            .filter((c) => !shownSplit || c.column === shownSplit)
            .map((c) => (
              <optgroup key={c.column} label={c.column}>
                {c.values.slice(0, LISTED).map((v) => (
                  <option key={String(v.value)} value={fmtSeg({ column: c.column, value: String(v.value) })}>
                    {brief(String(v.value))} ({fmtNum(v.n)})
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
      </label>
    </div>
  );
}
