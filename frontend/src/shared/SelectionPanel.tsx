// What is in the selection, the same on every diagram page and for any cell: how many rows
// it has against the reference, each column against the reference, and example rows. The reference is the pages' own
// (shared/reference.ts): by default the same slot in earlier weeks; a window longer than a week is compared with the
// time before it.
// Clicking a value in the example rows keeps the selection to its segment (`column = value`), and the diagrams too.

import { Fragment, useEffect, useMemo, useState } from "react";
import { EARLIER, fmtRef, refApi, refText, sameRef, type Ref } from "./reference";
import { api, type RefMode, type Contrast, type ContrastRow, type Predicate, type TableInfo, type WhereClause } from "../api";
import { brief, fmtNum, fmtPct, isoNoZ } from "../format";
import { segText, type Segment, type Win } from "../links";
import { DistDetail, DistStrip } from "./Dist";
import { countCss } from "./countScale";
import { fmtMult } from "../pages/time";

type Cell = string | number | boolean | null;
interface Sample {
  columns: string[];
  rows: Cell[][];
  n: number;
}

const SHOWN = 8; // columns listed before "all columns"
const SHORT = 5; // example rows shown where they are kept short
const SEGMENTS_MAX = 100; // a text column with more distinct values (names, e-mails, dates as text) names no segment
const DEBOUNCE = 180; // ms: stepping through cells with the keys or clicks fetches only where it stops

/** The segment as a predicate clause, its value typed as the column is. */
export function segClause(t: TableInfo, seg: Segment): WhereClause {
  const c = t.columns.find((x) => x.name === seg.column);
  const typed = (s: string) => {
    const n = Number(s);
    return c?.kind === "boolean" ? s === "true" : c?.kind === "numeric" && s.trim() !== "" && Number.isFinite(n) ? n : s;
  };
  return seg.not ? { column: seg.column, op: "not_in", values: seg.not.map(typed) } : { column: seg.column, op: "in", values: [typed(seg.value)] };
}

/** The selection as a predicate: the table's rows in the window, of the segment. */
export function selPredicate(t: TableInfo, win: Win, seg: Segment | null): Predicate {
  return { table: t.name, time: { column: t.x, start: isoNoZ(win[0]), end: isoNoZ(win[1]) }, ...(seg ? { where: [segClause(t, seg)] } : {}) };
}

/** The window in the reporting time zone, as short as it can be said. */
export function fmtWin(w: Win, tz: string): string {
  const day = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(new Date(ms));
  const time = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
  const midnight = (ms: number) => time(ms) === "00:00";
  if (midnight(w[0]) && midnight(w[1])) {
    const last = w[1] - 1;
    return day(w[0]) === day(last) ? day(w[0]) : `${day(w[0])} – ${day(last)}`;
  }
  const end = time(w[1]) === "00:00" ? "24:00" : time(w[1]);
  return day(w[0]) === day(w[1] - 1) ? `${day(w[0])}, ${time(w[0])}–${end}` : `${day(w[0])} ${time(w[0])} – ${day(w[1] - 1)} ${end}`;
}

interface Props {
  table: TableInfo;
  win: Win;
  tz: string;
  /** the column the page is about (Value Shapes): listed first */
  column?: string | null;
  /** the page is about that column alone: no heading, no other columns, fewer example rows */
  only?: boolean;
  seg: Segment | null;
  onSeg: (s: Segment | null) => void;
  /** what the selection is compared with */
  against: Ref;
}

export function SelectionPanel({ table, win, tz, column, only = false, seg, onSeg, against }: Props) {
  const pred = useMemo(() => selPredicate(table, win, seg), [table, win[0], win[1], seg?.column, seg?.value, seg?.not?.join("\u0000")]); // eslint-disable-line react-hooks/exhaustive-deps
  const key = JSON.stringify(pred) + (fmtRef(against) ?? "");
  const [contrast, setContrast] = useState<{ key: string; c: Contrast } | null>(null);
  const [sample, setSample] = useState<{ key: string; s: Sample } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setErr(null);
    const t = setTimeout(() => {
      api
        .contrast(pred, null, refApi(against).ref as RefMode, refApi(against).ref_win)
        .then((c) => live && setContrast({ key, c }))
        .catch((e) => live && setErr(String(e.message ?? e)));
      api
        .sample(table.name, win[0], win[1], column ? [column] : [], { where: pred.where, limit: 12, cols: 60 })
        .then((s) => live && setSample({ key, s }))
        .catch((e) => live && setErr(String(e.message ?? e)));
    }, DEBOUNCE);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const c = contrast?.key === key ? contrast.c : null;
  const s = sample?.key === key ? sample.s : null;

  return (
    <div className="sel-panel">
      {only && !seg ? null : (
      <div className="sel-what">
        {only ? null : (
          <>
            <span className="mono">{table.name}</span>
            <span>{fmtWin(win, tz)}</span>
            {column ? <span className="mono">{column}</span> : null}
          </>
        )}
        {seg ? (
          <span className="seg-chip" title="The rows, the comparison and the example rows keep to this segment">
            <span className="mono">{brief(segText(seg))}</span>
            <button type="button" onClick={() => onSeg(null)} title="All rows again">
              ×
            </button>
          </span>
        ) : null}
      </div>
      )}
      {only ? null : <p className="muted small">Ctrl+drag across cells (⌘ on a Mac), or Ctrl+click a second cell, to select a span.</p>}
      {err ? <p className="err small">{err}</p> : null}
      <RowsVsRef c={c} win={win} table={table} />
      <Columns c={c} column={column ?? null} only={only} hide={seg?.column ?? null} />
      <Examples s={s} table={table} seg={seg} tz={tz} onSeg={onSeg} few={few(c)} short={only} />
    </div>
  );
}

/** The rows of the selection against the reference: each of its windows, and what that makes usual. */
function RowsVsRef({ c, win, table }: { c: Contrast | null; win: Win; table: TableInfo }) {
  if (!c) return <p className="muted small">Counting the rows…</p>;
  const dur = win[1] - win[0];
  const clip = (w: [number, number]) => Math.max(0, Math.min(w[1], table.x_max + 1) - Math.max(w[0], table.x_min));
  const refDur = c.ref_windows.reduce((a, w) => a + clip(w), 0);
  const rate = c.rows.find((r) => r.kind === "rows" && r.column.includes("rate"));
  // windows of the same length as the selection: their median; otherwise the reference's rate over the selection's length
  const same = c.ref_counts.length && c.ref_windows.every((w) => Math.abs(w[1] - w[0] - dur) < 1000 && clip(w) > dur * 0.99);
  const usual = same ? (c.ref === "window" ? c.ref_counts.reduce((a, b) => a + b, 0) / c.ref_counts.length : median(c.ref_counts)) : refDur > 0 ? (c.n_non * dur) / refDur : rate?.median_non != null ? (rate.median_non * dur) / 3_600_000 : null;
  const ratio = usual != null ? c.n_sel / Math.max(usual, 1) : null;
  const max = Math.max(c.n_sel, ...c.ref_counts, 1);
  return (
    <div className="sel-rows">
      <p>
        <b>{fmtNum(c.n_sel)}</b> rows
        {usual != null ? (
          <>
            , usually ~{usual < 10 ? usual.toFixed(1).replace(/\.0$/, "") : fmtNum(usual)}{" "}
            {ratio != null ? (
              <span className="mult" style={{ background: countCss(Math.max(-1.3, Math.min(2, Math.log10(Math.max(ratio, 0.05))))) }}>
                {fmtMult(ratio)}
              </span>
            ) : null}
          </>
        ) : null}
      </p>
      <p className="muted small">
        against {c.ref_label}
        {same && c.ref_counts.length > 1 ? (c.ref === "window" ? " (their average)" : " (their median)") : ""}
        {c.ref_note ? <span className="warn"> · {c.ref_note}</span> : null}
      </p>
      {same && c.ref_counts.length > 1 ? (
        <div className="sel-bars" title="Rows in each reference window, oldest first, and in the selection (outlined)">
          {[...c.ref_windows.map((w, i) => ({ w, n: c.ref_counts[i] }))]
            .sort((a, b) => a.w[0] - b.w[0])
            .map(({ w, n }) => (
              <i key={w[0]} style={{ height: `${(n / max) * 100}%` }} title={`${fmtNum(n)} rows`} />
            ))}
          <i className="sel" style={{ height: `${(c.n_sel / max) * 100}%` }} title={`${fmtNum(c.n_sel)} rows: the selection`} />
        </div>
      ) : null}
    </div>
  );
}

/** Text and flag columns with few enough values to split by, from the comparison's distinct counts. */
function few(c: Contrast | null): Set<string> {
  return new Set((c?.rows ?? []).filter((r) => r.kind === "boolean" || (r.kind === "categorical" && Math.max(r.distinct_non ?? Infinity, r.distinct_sel ?? 0) <= SEGMENTS_MAX)).map((r) => r.column));
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** What moved in a column, in a few words. */
function moved(r: ContrastRow): string {
  if (r.kind === "rows") return `share ${fmtPct(r.median_non, 1)} → ${fmtPct(r.median_sel, 1)}`;
  const nulls = r.null_sel != null && r.null_non != null && Math.abs(r.null_sel - r.null_non) >= 0.02 ? ` · nulls ${fmtPct(r.null_non)} → ${fmtPct(r.null_sel)}` : "";
  if (r.kind === "categorical" || r.kind === "boolean") {
    const ch = r.changes?.[0];
    const top = ch ? `${brief(String(ch.value))} ${fmtPct(ch.share_non)} → ${fmtPct(ch.share_sel)}` : "";
    const fresh = r.new_categories ? ` · +${r.new_categories} new` : "";
    return `${top}${fresh}${nulls}` || "about the same";
  }
  if (r.median_sel == null && r.median_non == null) return nulls.slice(3) || "–";
  return `median ${fmtNum(r.median_non)} → ${fmtNum(r.median_sel)}${nulls}`;
}

/** Each column against the reference, the most changed first (the page's column always first). */
function Columns({ c, column, only, hide }: { c: Contrast | null; column: string | null; only: boolean; /** the segment's column: one value only */ hide: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  if (!c) return null;
  // the row rate is told above; a row-level measure that did not move says nothing
  const rows = c.rows.filter((r) => !r.column.startsWith("(row rate") && r.column !== hide && !(r.kind === "rows" && r.median_sel === r.median_non));
  if (!rows.length) return c.n_sel ? null : <p className="muted small">No rows in the selection.</p>;
  const ordered = only ? rows.filter((r) => r.column === column) : column ? [...rows.filter((r) => r.column === column), ...rows.filter((r) => r.column !== column)] : rows;
  if (!ordered.length) return null;
  const shown = all ? ordered : ordered.slice(0, SHOWN);
  const max = Math.max(1, ...rows.map((r) => r.score));
  return (
    <div className="sel-cols">
      <h4>{only ? "Its values against the reference" : "Columns against the reference"}</h4>
      <table className="grid small">
        <tbody>
          {shown.map((r) => {
            const isOpen = open === r.column && !!r.dist;
            return (
              <Fragment key={r.column}>
                <tr className={`${r.dist ? "clickable" : ""}${r.column === column ? " picked" : ""}`} onClick={() => r.dist && setOpen(isOpen ? null : r.column)} title={`score ${r.score.toFixed(2)} (${r.driver}); click for the distributions`}>
                  <td className="mono sel-col-name">
                    {r.dist ? <span className="caret">{isOpen ? "▾" : "▸"}</span> : null}
                    {r.column}
                  </td>
                  <td className="sel-score">
                    <i style={{ width: `${Math.min(100, (Math.log1p(r.score) / Math.log1p(max)) * 100)}%` }} />
                  </td>
                  <td>{r.dist ? <DistStrip dist={r.dist} w={96} h={18} /> : null}</td>
                </tr>
                <tr className="sel-moved">
                  <td colSpan={3} className="muted">
                    {moved(r)}
                  </td>
                </tr>
                {isOpen ? (
                  <tr>
                    <td colSpan={3} className="sel-dist">
                      <DistDetail dist={r.dist!} column={r.column} nSel={c.n_sel} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {ordered.length > SHOWN ? (
        <button type="button" className="small link" onClick={() => setAll(!all)}>
          {all ? "fewer columns" : `all ${ordered.length} columns`}
        </button>
      ) : null}
    </div>
  );
}

/** Example rows of the selection; a value of a column one can split by keeps the selection to its rows. */
function Examples({ s, table, seg, tz, onSeg, few, short }: { s: Sample | null; table: TableInfo; seg: Segment | null; tz: string; onSeg: (s: Segment) => void; few: Set<string>; /** the first few rows, the others behind a link */ short: boolean }) {
  const [all, setAll] = useState(false);
  if (!s) return null;
  if (!s.rows.length) return null;
  const kind = new Map(table.columns.map((c) => [c.name, c]));
  /** columns whose values name a segment: categories and flags with few values, and the ids of what the rows belong to (not the rows' own key) */
  const splits = (col: string) => {
    const c = kind.get(col);
    return !!c && !table.key.includes(col) && (few.has(col) || c.role === "id");
  };
  const rows = short && !all ? s.rows.slice(0, SHORT) : s.rows;
  const canPick = (col: string, v: Cell) => v !== null && splits(col) && !(seg && seg.column === col);
  const show = (col: string, v: Cell) => (v === null ? "∅" : col === table.x && typeof v === "string" ? localTime(v, tz) : String(v));
  return (
    <div className="sel-examples">
      <h4>
        Example rows <span className="muted small">{s.n > rows.length ? `${rows.length} of ${fmtNum(s.n)}` : ""}</span>
      </h4>
      <div className="sel-scroll">
        <table className="grid small mono">
          <thead>
            <tr>
              {s.columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => {
                  const col = s.columns[j];
                  const can = canPick(col, v);
                  return (
                    <td key={j} className={can ? "seg-pick" : v === null ? "muted" : ""} title={can ? `Only rows where ${col} = ${String(v)}` : undefined} onClick={can ? () => onSeg({ column: col, value: String(v) }) : undefined}>
                      {brief(show(col, v))}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {short && s.rows.length > SHORT ? (
        <button type="button" className="small link" onClick={() => setAll(!all)}>
          {all ? "fewer rows" : `${s.rows.length} rows`}
        </button>
      ) : null}
      {rows.some((r) => r.some((v, j) => canPick(s.columns[j], v))) ? <p className="muted small">Click an underlined value to keep the selection to its rows.</p> : null}
    </div>
  );
}

/** A stored timestamp (naive UTC) in the reporting time zone. */
function localTime(v: string, tz: string): string {
  const ms = Date.parse(`${v.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms)) return v;
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(ms)).replace(",", "");
}

/** A table's rows in a span of every table against its usual. */
export interface SpanRow {
  t: string;
  n: number;
  med: number;
}

/** By how many counting-noise steps (Poisson standard deviations) from usual, farthest first: 1 row where 0 are usual is noise. */
export const bySpanNoise = (a: SpanRow, b: SpanRow) => Math.abs(b.n - b.med) / Math.sqrt(b.med + 1) - Math.abs(a.n - a.med) / Math.sqrt(a.med + 1);

/** Every table in a span: its rows against usual, each a link to that table in the span. */
export function SpanTables({ rows, href, name = (t) => t }: { rows: SpanRow[]; href: (table: string) => string; name?: (t: string) => string }) {
  return (
    <table className="grid small">
      <thead>
        <tr>
          <th>table</th>
          <th className="num">rows</th>
          <th className="num">usual</th>
          <th className="num">×</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.t}>
            <td>
              <a href={href(r.t)} title={`Read ${name(r.t)} in this span`}>
                {name(r.t)}
              </a>
            </td>
            <td className="num">{fmtNum(r.n)}</td>
            <td className="num">{fmtNum(r.med)}</td>
            <td className="num">
              <span className="mult" style={{ background: countCss(Math.max(-1.3, Math.min(2, Math.log10(Math.max(r.n, 0.05 * Math.max(r.med, 1)) / Math.max(r.med, 1))))) }}>
                {fmtMult(r.n / Math.max(r.med, 1))}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What the pages compare with: the same slot in earlier weeks, the day before, or a picked window (the selection's,
 * taken with "Use the selection"). One choice for every page; a picked window keeps until it is changed. */
export function RefPicker({ against, tz, selWin, onChange }: { against: Ref; tz: string; selWin: Win | null; onChange: (r: Ref) => void }) {
  return (
    <div className="ref-picker small">
      <label title="What every cell, tip, list and the panel's comparison are measured against, on every page">
        Usual is{" "}
        <select
          value={against.kind}
          onChange={(e) => {
            const k = e.target.value;
            if (k === "earlier") onChange(EARLIER);
            else if (k === "prev") onChange({ kind: "prev" });
            else if (selWin) onChange({ kind: "win", win: selWin });
          }}
        >
          <option value="earlier">same slot, {6} weeks before</option>
          <option value="prev">the day before</option>
          <option value="win" disabled={against.kind !== "win" && !selWin}>
            a picked window{against.kind !== "win" && !selWin ? " (select one first)" : ""}
          </option>
        </select>
      </label>
      {against.kind === "win" ? <span className="muted"> {refText(against, tz)}</span> : null}
      {selWin && !(against.kind === "win" && sameRef(against, { kind: "win", win: selWin })) ? (
        <button type="button" className="link-button" onClick={() => onChange({ kind: "win", win: selWin })} title="Compare everything with the window selected now, e.g. a day known to be good">
          use the selection
        </button>
      ) : null}
    </div>
  );
}
