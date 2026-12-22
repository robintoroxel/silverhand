// Keys: one panel per key column, periods across and the key's value up, so that how a system numbers things shows as a
// shape: a counter is a thin rising line, references to a growing set a triangle. Red cells hold rows that break the
// column's rule: a number used before (the table's own key), or one that no row has in the table it refers to. A range
// far from the others has a band of its own above a gap. What changes in the numbering is marked, red rows or not.
// All panels share one time axis: Ctrl+scroll zooms it, a drag moves it, plain scroll moves the page.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Catalog, type KeyColumn, type KeyFinding, type KeyKind, type KeyProfile, type KeyVerdict, type Predicate } from "../api";
import { keysHash, navigate, segText, shapesHash, type SharedProps, type Win } from "../links";
import { cutText, prepare, useSize, useViewKeys } from "../shared/canvas";
import { Controls, CTL_SELECT } from "../shared/Controls";
import { LoadingNote } from "../shared/LoadingNote";
import { MarkCard, type Card } from "../shared/MarkCard";
import { ProposalList } from "../shared/ProposalList";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { drawMark, hitMark, markTitle, overlaps, shown as shownProposal, useProposals, winOf, type Mark, type ProposalInfo } from "../shared/proposals";
import { SelectionPanel, selPredicate } from "../shared/SelectionPanel";
import { ViewBar } from "../shared/ViewBar";
import { fmtDay } from "./time";
import { periodOf, periodOfDay } from "./ValueShapes";

const LEFT = 78; // the values at the ends of each band, px
const TOP = 16; // room for the notes of changes
const PLOT = 150;
const BAND_GAP = 12; // the cut between two bands
const H = TOP + PLOT;
const MIN_PERIODS = 6;
const RED = ["#c9705f", "#e8503a", "#ff8a70"]; // under 1 %, up to 10 %, over 10 % of a cell's rows
const NOTE = "#f2a93b";

const KIND_TEXT: Record<KeyKind, [string, string]> = {
  counter: ["counter", "every new number is higher than the last"],
  spread: ["growing set", "references to things that keep being created"],
  block: ["same set", "the same numbers in every period"],
  stripes: ["blocks", "a block of numbers for each group"],
  ranges: ["separate ranges", "two or more numbering schemes side by side"],
};

const num = (n: number) => n.toLocaleString("en-US");
const idOf = (c: KeyColumn) => `${c.table}.${c.column}`;
const targetOf = (c: KeyColumn) => (c.ref ? `${c.ref.table}.${c.ref.column}` : "");

/** What makes a row of the column red, for a sentence that starts with their number. */
const redText = (c: KeyColumn, n: number) => (c.mode === "key" ? `${n === 1 ? "reuses" : "reuse"} a number` : `${n === 1 ? "has" : "have"} no match in ${c.ref?.table}`);

/** The panel's kind: with "and a separate range" where one is not part of the numbering throughout. */
function kindText(c: KeyColumn): string {
  const extra = c.kind !== "ranges" && c.bands.length > 1;
  return KIND_TEXT[c.kind][0] + (extra ? " and a separate range" : "");
}

function findingText(f: KeyFinding): string {
  if (f.what === "range") return f.lo === f.hi ? `${num(f.rows)} rows with ${num(f.lo)}, far from the others` : `a separate range, ${num(f.lo)} to ${num(f.hi)}: ${num(f.rows)} rows`;
  if (f.what === "restart") return `numbers start again: from about ${num(f.from)} back to about ${num(f.value)}`;
  if (f.what === "kind") return `numbered another way: ${KIND_TEXT[f.before][0]} before, ${KIND_TEXT[f.after][0]} after`;
  return `the numbers move: around ${num(f.from)} before, around ${num(f.value)} after`;
}
const findingShort = (f: KeyFinding) => (f.what === "range" ? "separate range" : f.what === "restart" ? "starts again" : f.what === "kind" ? "numbered another way" : "numbers move");

/** Where each band lies in a panel, px from its top; the highest numbers on top. */
function layBands(c: KeyColumn): { y: number; h: number; base: number }[] {
  const free = PLOT - BAND_GAP * (c.bands.length - 1);
  // a column with few numbers has few cells: the panel is filled all the same
  const total = c.bands.reduce((a, b) => a + Math.max(b.rows, 10), 0);
  let y = H;
  let base = 0;
  return c.bands.map((b) => {
    const h = (Math.max(b.rows, 10) / total) * free;
    y -= h;
    const out = { y, h, base };
    y -= BAND_GAP;
    base += b.rows;
    return out;
  });
}

/** The rows, red rows and lowest and highest number of a column in periods a … b. */
function readAt(c: KeyColumn, a: number, b: number): { rows: number; red: number; lo: number; hi: number } | null {
  let rows = 0;
  let red = 0;
  let low = Infinity;
  let high = -1;
  for (let k = firstCell(c, a); k < c.cells.length && c.cells[k] <= b; k += 4) {
    rows += c.cells[k + 2];
    red += c.cells[k + 3];
    low = Math.min(low, c.cells[k + 1]);
    high = Math.max(high, c.cells[k + 1]);
  }
  return rows ? { rows, red, lo: valuesOf(c, low)[0], hi: valuesOf(c, high)[1] } : null;
}

/** The first cell of period i or later. */
function firstCell(c: KeyColumn, i: number): number {
  let lo = 0;
  let hi = c.cells.length / 4;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c.cells[mid * 4] < i) lo = mid + 1;
    else hi = mid;
  }
  return lo * 4;
}

/** The numbers a cell stands for. */
function valuesOf(c: KeyColumn, y: number): [number, number] {
  let base = 0;
  for (const b of c.bands) {
    if (y < base + b.rows) {
      const span = b.hi - b.lo + 1;
      return [b.lo + Math.ceil(((y - base) * span) / b.rows), Math.min(b.hi, b.lo + Math.ceil(((y - base + 1) * span) / b.rows) - 1)];
    }
    base += b.rows;
  }
  return [0, 0];
}

/** Runs of periods with red rows, one period apart at most. */
function redRuns(c: KeyColumn): { a: number; b: number; n: number }[] {
  const out: { a: number; b: number; n: number }[] = [];
  for (let k = 0; k < c.cells.length; k += 4) {
    if (!c.cells[k + 3]) continue;
    const i = c.cells[k];
    const last = out[out.length - 1];
    if (last && i - last.b <= 2) {
      last.b = i;
      last.n += c.cells[k + 3];
    } else out.push({ a: i, b: i, n: c.cells[k + 3] });
  }
  return out;
}

type View = { x0: number; x1: number };
type Sort = "found" | "table" | "key";

interface PanelProps {
  c: KeyColumn;
  prof: KeyProfile;
  view: View;
  verdict: KeyVerdict["verdict"] | null;
  picked: boolean;
  /** the selected periods: on the selected panel, on every panel of a table picked without a column, or on all of them */
  sel: [number, number] | null;
  proposals: ProposalInfo[];
  onView: (v: View) => void;
  onPick: (c: KeyColumn, a: number, b: number) => void;
  onMark: (card: Card) => void;
  /** double-click: closer in time, around a share of the plot's width */
  onZoom: (f: number, share: number) => void;
}

function Panel({ c, prof, view, verdict, picked, sel, proposals, onView, onPick, onMark, onZoom }: PanelProps) {
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const { w } = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const marks = useRef<Mark[]>([]);
  const drag = useRef<{ x: number; v: View; moved: boolean; sweep: number | null } | null>(null);
  const [sweep, setSweep] = useState<[number, number] | null>(null);
  const [hover, setHover] = useState<{ i: number; y: number; px: number; py: number } | null>(null);
  const plotW = Math.max(10, w - LEFT);
  const n = prof.starts.length;
  const bands = useMemo(() => layBands(c), [c]);
  const most = useMemo(() => {
    let m = 1;
    for (let k = 2; k < c.cells.length; k += 4) m = Math.max(m, c.cells[k]);
    return m;
  }, [c]);
  const xOf = (i: number) => LEFT + ((i - view.x0) / (view.x1 - view.x0)) * plotW;
  const iOf = (px: number) => Math.max(0, Math.min(n - 1, Math.floor(view.x0 + ((px - LEFT) / plotW) * (view.x1 - view.x0))));

  useEffect(() => {
    if (!cv.current || !w) return;
    const ctx = prepare(cv.current, w, H);
    if (!ctx) return;
    ctx.clearRect(0, 0, w, H);
    const cw = plotW / (view.x1 - view.x0);
    const i1 = Math.ceil(view.x1);
    ctx.font = "10px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    c.bands.forEach((b, j) => {
      const { y, h } = bands[j];
      ctx.fillStyle = "#15171c";
      ctx.fillRect(LEFT, y, plotW, h);
      ctx.fillStyle = b.steady || c.bands.length === 1 ? "#8b909c" : NOTE;
      ctx.textAlign = "right";
      if (b.hi !== b.lo) ctx.fillText(cutText(ctx, num(b.hi), LEFT - 8), LEFT - 6, y + 6);
      ctx.fillText(cutText(ctx, num(b.lo), LEFT - 8), LEFT - 6, b.hi === b.lo ? y + h / 2 : y + h - 5);
      if (j < c.bands.length - 1) {
        // the cut: two dashed edges, and what is left out
        const gy = y - BAND_GAP / 2;
        ctx.strokeStyle = "#5d6470";
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        for (const d of [-3, 3]) {
          ctx.beginPath();
          ctx.moveTo(LEFT, gy + d);
          ctx.lineTo(w, gy + d);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
    });
    ctx.save();
    ctx.beginPath();
    ctx.rect(LEFT, 0, plotW, H);
    ctx.clip();
    // the first of each month, or of each year on longer spans
    ctx.fillStyle = "#262a32";
    for (let i = Math.max(1, Math.floor(view.x0)); i < Math.min(n, i1); i++) {
      const [a, b] = [prof.labels[i - 1], prof.labels[i]];
      if (prof.grain === "day" ? a.slice(0, 7) !== b.slice(0, 7) : a.slice(0, 4) !== b.slice(0, 4)) ctx.fillRect(Math.round(xOf(i)), TOP, 1, PLOT);
    }
    const start = firstCell(c, Math.floor(view.x0));
    const cellAt = (k: number) => {
      const y = c.cells[k + 1];
      let j = 0;
      while (j < bands.length - 1 && y >= bands[j + 1].base) j++;
      const ch = bands[j].h / c.bands[j].rows;
      // whole pixels, so that no seams show between full cells
      const x = Math.round(xOf(c.cells[k]));
      const bottom = bands[j].y + bands[j].h;
      const top = Math.round(bottom - (y - bands[j].base + 1) * ch);
      return { x, y: top, cw: Math.round(xOf(c.cells[k] + 1)) - x, ch: Math.round(bottom - (y - bands[j].base) * ch) - top };
    };
    const strong = Math.log1p(most);
    for (let k = start; k < c.cells.length && c.cells[k] < i1; k += 4) {
      if (c.cells[k + 3]) continue;
      const p = cellAt(k);
      ctx.fillStyle = `rgba(190,202,220,${0.2 + (0.8 * Math.log1p(c.cells[k + 2])) / strong})`;
      ctx.fillRect(p.x, p.y, Math.max(p.cw, 1), Math.max(p.ch, 1));
    }
    for (let k = start; k < c.cells.length && c.cells[k] < i1; k += 4) {
      const red = c.cells[k + 3];
      if (!red) continue;
      const p = cellAt(k);
      const share = red / c.cells[k + 2];
      ctx.fillStyle = RED[share < 0.01 ? 0 : share <= 0.1 ? 1 : 2];
      const rw = Math.max(p.cw, 4);
      const rh = Math.max(p.ch, 4);
      ctx.fillRect(p.x + (p.cw - rw) / 2, p.y + (p.ch - rh) / 2, rw, rh);
    }
    // what changed, from left to right; a note that would run into the one before is left to its line
    let free = LEFT;
    ctx.textAlign = "left";
    for (const f of c.findings) {
      const x = xOf(f.i);
      if (x < LEFT - 1 || x > w) continue;
      ctx.strokeStyle = NOTE;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, TOP - 2);
      ctx.lineTo(Math.round(x) + 0.5, H);
      ctx.stroke();
      ctx.setLineDash([]);
      const t = findingShort(f);
      const tw = ctx.measureText(t).width;
      const tx = Math.min(x, w - tw - 2);
      if (tx < free) continue;
      ctx.fillStyle = NOTE;
      ctx.fillText(t, tx, 7);
      free = tx + tw + 8;
    }
    const band = sweep ?? sel;
    if (band) {
      const x = xOf(band[0]);
      const bw = Math.max(3, xOf(band[1] + 1) - x);
      ctx.fillStyle = "rgba(255,255,255,0.1)";
      ctx.fillRect(x, TOP, bw, PLOT);
      ctx.strokeStyle = picked || sweep ? "#ffffff" : "rgba(255,255,255,0.5)";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, TOP + 0.75, bw, PLOT - 1.5);
    }
    // proposals on GitHub, at the first period in view that each covers
    const at = new Map<number, ProposalInfo[]>();
    for (const p of proposals) {
      const pw = winOf(p);
      if (!pw) continue;
      for (let i = Math.max(0, Math.floor(view.x0)); i < Math.min(n, i1); i++)
        if (overlaps(pw, prof.starts[i], prof.ends[i])) {
          at.set(i, [...(at.get(i) ?? []), p]);
          break;
        }
    }
    marks.current = [...at].map(([i, ps]) => drawMark(ctx, Math.max(LEFT + 9, Math.min(w - 9, xOf(i) + cw / 2)), TOP + 11, 16, ps));
    ctx.restore();
  });

  const local = (e: React.PointerEvent) => {
    const r = cv.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  /** The cell row under the pointer; -1 in a cut between bands. */
  const rowOf = (py: number) => {
    const j = bands.findIndex((b) => py >= b.y && py <= b.y + b.h);
    if (j < 0) return -1;
    return bands[j].base + Math.min(c.bands[j].rows - 1, Math.floor(((bands[j].y + bands[j].h - py) / bands[j].h) * c.bands[j].rows));
  };
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const [px] = local(e);
    if (px < LEFT) return;
    cv.current!.setPointerCapture(e.pointerId);
    const i = iOf(px);
    drag.current = { x: e.clientX, v: view, moved: false, sweep: e.ctrlKey || e.metaKey ? i : null };
    if (drag.current.sweep !== null) setSweep([i, i]);
  };
  const onMove = (e: React.PointerEvent) => {
    const [px, py] = local(e);
    const g = drag.current;
    if (g?.sweep != null) {
      const i = iOf(px);
      return setSweep([Math.min(g.sweep, i), Math.max(g.sweep, i)]);
    }
    if (g) {
      if (Math.abs(e.clientX - g.x) > 4) g.moved = true;
      if (g.moved) {
        const d = ((g.x - e.clientX) / plotW) * (g.v.x1 - g.v.x0);
        setHover(null);
        return onView({ x0: g.v.x0 + d, x1: g.v.x1 + d });
      }
    }
    const m = hitMark(marks.current, px, py);
    cv.current!.title = m ? markTitle(m) : "";
    cv.current!.style.cursor = m || px >= LEFT ? "pointer" : "default";
    setHover(!m && px >= LEFT && py >= TOP ? { i: iOf(px), y: rowOf(py), px, py } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    const g = drag.current;
    drag.current = null;
    if (!g) return;
    const [px, py] = local(e);
    if (g.sweep !== null) {
      setSweep(null);
      let [a, b] = [Math.min(g.sweep, iOf(px)), Math.max(g.sweep, iOf(px))];
      if (a === b && picked && sel) [a, b] = [Math.min(a, sel[0]), Math.max(b, sel[1])]; // Ctrl+click extends
      return onPick(c, a, b);
    }
    if (g.moved) return;
    const m = hitMark(marks.current, px, py);
    if (m) return onMark({ m, x: e.clientX, y: e.clientY });
    onPick(c, iOf(px), iOf(px));
  };
  const onCancel = () => {
    drag.current = null;
    setSweep(null);
    setHover(null);
  };

  const cell = hover && hover.y >= 0 ? cellOf(c, hover.i, hover.y) : null;
  const all = hover ? readAt(c, hover.i, hover.i) : null;
  return (
    <section className={`key-panel${picked ? " picked" : ""}`} data-key={idOf(c)}>
      <div className="key-head">
        <h3 title={idOf(c)}>
          <span className="muted">{c.table}.</span>
          {c.column}
        </h3>
        {c.red ? <b className="key-red">{num(c.red)} red</b> : null}
      </div>
      <p className="muted small key-about">
        {c.mode === "ref" ? (
          <span title="Learned from the values">
            → {targetOf(c)}
            {verdict === "confirmed" ? " ✓" : " ?"}
          </span>
        ) : c.mode === "id" ? (
          "id"
        ) : c.mode === "entity" ? (
          "own key, one row per version"
        ) : (
          "own key"
        )}{" "}
        · {kindText(c)}
      </p>
      <div className="key-plot" ref={setWrap} style={{ height: H }}>
        <canvas
          ref={cv}
          aria-label={`${idOf(c)}: the key's value over time. ${kindText(c)}, ${num(c.red)} red rows.`}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onCancel}
          onPointerLeave={() => setHover(null)}
          onDoubleClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - r.left;
            if (px >= LEFT && !hitMark(marks.current, px, e.clientY - r.top)) onZoom(3, (px - LEFT) / plotW);
          }}
        />
        {hover && !sweep ? (
          <div className="tip" style={{ width: 220, left: Math.max(0, Math.min(w - 220, hover.px + 14)), top: hover.py + 16 }}>
            <b>{periodText(prof, hover.i, hover.i)}</b>
            {all ? (
              <>
                {hover.y >= 0 ? (
                  <span>
                    {valuesOf(c, hover.y).map(num).join(" to ")}: {cell ? `${num(cell[0])} rows` : "no rows"}
                    {cell?.[1] ? <span className="key-red">, {num(cell[1])} red</span> : null}
                  </span>
                ) : (
                  <span className="muted">No numbers lie in this gap.</span>
                )}
                <span className="muted">
                  All: {num(all.rows)} rows{all.red ? `, ${num(all.red)} red` : ""}
                </span>
              </>
            ) : (
              <span className="muted">no rows</span>
            )}
          </div>
        ) : null}
      </div>
      <div className="key-axis muted">
        <span>{prof.labels[Math.max(0, Math.floor(view.x0))]}</span>
        <span>{prof.labels[Math.min(n - 1, Math.ceil(view.x1) - 1)]}</span>
      </div>
    </section>
  );
}

/** Rows and red rows of one cell. */
function cellOf(c: KeyColumn, i: number, y: number): [number, number] | null {
  for (let k = firstCell(c, i); k < c.cells.length && c.cells[k] === i; k += 4) if (c.cells[k + 1] === y) return [c.cells[k + 2], c.cells[k + 3]];
  return null;
}

function periodText(p: KeyProfile, a: number, b: number): string {
  const one = (i: number) => (p.grain === "day" ? fmtDay(p.labels[i]) : `${p.grain} of ${p.labels[i]}`);
  return a === b ? one(a) : `${one(a)} – ${one(b)}`;
}

interface Props {
  catalog: Catalog;
  table: string | null;
  column: string | null;
  day: string | null;
}

export function KeysOverTime({ catalog, table, column, day, win, seg, split, against, span, onSpan }: Props & SharedProps) {
  const [prof, setProf] = useState<KeyProfile | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [verdicts, setVerdicts] = useState<KeyVerdict[]>([]);
  const [said, setSaid] = useState<string | null>(null); // a verdict that could not be saved
  const [view, setView] = useState<View | null>(null);
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem("sh.keys.sort") as Sort | null) ?? "found");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const { list } = useProposals();
  const proposals = useMemo(() => list.filter((p) => shownProposal(p) && winOf(p)), [list]);
  const main = useRef<HTMLDivElement>(null);
  useEffect(() => localStorage.setItem("sh.keys.sort", sort), [sort]);
  useEffect(() => {
    let live = true;
    setProf(null);
    setErr(null);
    api.keys().then((p) => live && setProf(p), (e) => live && setErr(String(e.message ?? e)));
    api.keyVerdicts().then((v) => live && setVerdicts(v), () => undefined);
    return () => {
      live = false;
    };
  }, [catalog.generation]);

  const n = prof?.starts.length ?? 0;
  // the periods from the first to the last with a key: another table may reach back years further
  const [first, last] = useMemo(() => {
    const at = (prof?.columns ?? []).flatMap((c) => (c.cells.length ? [c.cells[0], c.cells[c.cells.length - 4]] : []));
    return at.length ? [Math.min(...at), Math.max(...at) + 1] : [0, n];
  }, [prof, n]);
  const all = last - first;
  const verdictOf = useCallback((c: KeyColumn) => verdicts.find((v) => v.subject === idOf(c) && v.target === targetOf(c))?.verdict ?? null, [verdicts]);
  /** A rejected reference is an id like any other: nothing in it is red. */
  const cols = useMemo(
    () => (prof?.columns ?? []).map((c) => (c.mode === "ref" && verdictOf(c) === "rejected" ? { ...c, mode: "id" as const, red: 0, cells: c.cells.map((v, k) => (k % 4 === 3 ? 0 : v)) } : c)),
    [prof, verdictOf],
  );
  const groups = useMemo(() => {
    if (sort === "found") return [{ name: null, cols: [...cols].sort((a, b) => Number(!!(b.red || b.findings.length)) - Number(!!(a.red || a.findings.length)) || b.red / b.count - a.red / a.count) }];
    const by = new Map<string, KeyColumn[]>();
    for (const c of cols) {
      const k = sort === "table" ? c.table : c.mode === "ref" ? targetOf(c) : idOf(c);
      by.set(k, [...(by.get(k) ?? []), c]);
    }
    const out = [...by].map(([name, cs]) => ({ name, cols: sort === "key" ? cs.sort((a, b) => Number(a.mode === "ref") - Number(b.mode === "ref")) : cs }));
    return sort === "key" ? out.sort((a, b) => b.cols.length - a.cols.length) : out;
  }, [cols, sort]);

  // ---------------------------------------------------------------- time in view
  const clamp = useCallback(
    (v: View): View => {
      const w = Math.min(all, Math.max(MIN_PERIODS, v.x1 - v.x0));
      const x0 = Math.max(first, Math.min(last - w, v.x0));
      return { x0, x1: x0 + w };
    },
    [first, last, all],
  );
  const onView = useCallback((v: View) => setView(clamp(v)), [clamp]);
  useEffect(() => {
    if (!prof || !n) return;
    // a header link asks for the time that was in view on the page before
    setView(span ? clamp({ x0: periodOf(prof, span[0]), x1: periodOf(prof, span[1] - 1) + 1 }) : { x0: first, x1: last });
  }, [prof]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!prof || !view) return;
    onSpan([prof.starts[Math.floor(view.x0)], prof.ends[Math.min(n - 1, Math.ceil(view.x1) - 1)]]);
  }, [prof, view, n, onSpan]);
  useEffect(() => {
    const el = main.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const zoom = e.ctrlKey || e.metaKey;
      const cv = (e.target as Element).closest?.(".key-plot");
      if (zoom) e.preventDefault(); // never the browser's own zoom, also beside a panel
      if (!cv || (!zoom && !e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY))) return; // the page scrolls
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const plotW = Math.max(10, r.width - LEFT);
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      setView((v) => {
        if (!v) return v;
        const w = v.x1 - v.x0;
        if (!zoom) {
          const d = (((e.deltaX || e.deltaY) * k) / plotW) * w;
          return clamp({ x0: v.x0 + d, x1: v.x1 + d });
        }
        const share = Math.max(0, Math.min(1, (e.clientX - r.left - LEFT) / plotW));
        const to = Math.min(all, Math.max(MIN_PERIODS, w * Math.exp(e.deltaY * k * 0.003)));
        const x0 = v.x0 + share * (w - to);
        return clamp({ x0, x1: x0 + to });
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clamp, all]);
  const zoomedIn = !!view && view.x1 - view.x0 < all - 1e-6;
  /** A time span f times narrower (or wider), around a share of the plot's width: its middle by default. */
  const zoomTo = useCallback(
    (f: number, share = 0.5) =>
      setView((v) => {
        if (!v) return v;
        const w = v.x1 - v.x0;
        const to = Math.min(all, Math.max(MIN_PERIODS, w / f));
        const x0 = v.x0 + share * (w - to);
        return clamp({ x0, x1: x0 + to });
      }),
    [all, clamp],
  );
  useViewKeys({
    zoom: (f) => zoomTo(f),
    home: () => all && setView({ x0: first, x1: last }),
    pan: (dx, dy) => {
      if (dy) main.current?.scrollBy({ top: dy * 0.2 * main.current.clientHeight });
      else setView((v) => v && clamp({ x0: v.x0 + dx * 0.2 * (v.x1 - v.x0), x1: v.x1 + dx * 0.2 * (v.x1 - v.x0) }));
    },
  });

  // ---------------------------------------------------------------- selection
  const dayAt = prof && day ? periodOfDay(prof, day) : -1;
  const range: [number, number] | null = prof && dayAt >= 0 ? (win ? [periodOf(prof, win[0]), periodOf(prof, win[1] - 1)] : [dayAt, dayAt]) : null;
  const sel = cols.find((c) => c.table === table && c.column === column) ?? null;
  const selWin: Win | null = prof && range ? (win ?? [prof.starts[range[0]], prof.ends[range[1]]]) : null;
  const hashFor = (c: KeyColumn, a: number, b: number) =>
    keysHash({ table: c.table, column: c.column, day: prof!.labels[a], win: a === b && prof!.grain === "day" ? null : [prof!.starts[a], prof!.ends[b]] });
  const clicked = useRef(false);
  const onPick = (c: KeyColumn, a: number, b: number) => {
    const to = hashFor(c, a, b);
    clicked.current = to !== window.location.hash;
    navigate(to, true);
  };
  // a link, or a table picked in the bar, brings its panel into view; a click on a panel leaves the page where it is
  const ready = !!prof && !!view;
  useEffect(() => {
    if (clicked.current) {
      clicked.current = false;
      return;
    }
    if (!ready || !table) return;
    const c = cols.find((x) => x.table === table && x.column === column) ?? groups.flatMap((g) => g.cols).find((x) => x.table === table);
    if (c) main.current?.querySelector(`[data-key="${CSS.escape(idOf(c))}"]`)?.scrollIntoView({ block: "nearest" });
  }, [ready, table, column, day]); // eslint-disable-line react-hooks/exhaustive-deps

  const judge = (c: KeyColumn, verdict: KeyVerdict["verdict"] | null) => {
    setSaid(null);
    api.judgeKey({ subject: idOf(c), target: targetOf(c), verdict }).then(setVerdicts, (e) => setSaid(String(e.message ?? e)));
  };
  const propose = (c: KeyColumn, a: number, b: number) => {
    const t = catalog.tables.find((x) => x.name === c.table)!;
    const w: Win = selWin ?? [prof!.starts[a], prof!.ends[b]];
    const at = readAt(c, a, b);
    // red rows that all lie in a range of their own: the rule names the range, not every row of the time
    const far = c.findings.find((f) => f.what === "range" && f.i <= b && f.last >= a);
    const predicate: Predicate = selPredicate(t, w, seg);
    if (far?.what === "range") predicate.value = { column: c.column, lo: far.lo, hi: far.hi };
    const when = periodText(prof!, a, b);
    setProposal({
      table: t.name,
      predicate,
      title: far?.what === "range" ? `${idOf(c)}: a separate range, ${num(far.lo)} to ${num(far.hi)}, ${when}` : at?.red ? `${idOf(c)}: ${num(at.red)} rows ${redText(c, at.red)}, ${when}` : `${idOf(c)}, ${when}`,
      columns: [c.column],
      snapshot: { source: "keys", grain: prof!.grain, window: w, segment: seg, mode: c.mode, reference: c.ref, kind: c.kind, rows: at?.rows ?? 0, red: at?.red ?? 0, findings: c.findings.filter((f) => f.i <= b && f.last >= a).map(findingText) },
    });
  };

  const found = cols
    .flatMap((c) => [
      ...redRuns(c).map((r) => ({ c, a: r.a, b: r.b, red: r.n, text: `${num(r.n)} ${r.n === 1 ? "row" : "rows"} ${redText(c, r.n)}` })),
      ...c.findings.map((f) => ({ c, a: f.i, b: f.last, red: 0, text: findingText(f) })),
    ])
    .sort((x, y) => y.a - x.a);
  const at = sel && range ? readAt(sel, range[0], range[1]) : null;
  const learned = prof?.columns.find((c) => sel && idOf(c) === idOf(sel) && c.ref) ?? null;
  const selVerdict = learned ? verdictOf(learned) : null;
  const phase = sel && range ? sel.phases.find((p) => p.from <= range[1] && p.to >= range[0]) : null;

  if (err) return <div className="empty">Couldn't load the keys: {err}</div>;
  return (
    <>
      <ViewBar
        tables={catalog.tables}
        table={table}
        allTables="All tables"
        onTable={(t) => navigate(keysHash({ table: t, day, win }), true)}
        segTable={null}
        segments={false}
        splits={[]}
        split={split}
        seg={seg}
        canSplit={false}
        onSeg={() => undefined}
        against={against}
        tz={prof?.tz ?? "UTC"}
        selWin={selWin}
        onRef={prof ? (r) => navigate(keysHash({ table, column, day, win, against: r }), true) : null}
        onHome={() => setView({ x0: first, x1: last })}
        homeOff={!zoomedIn}
      >
        <label className="check small">
          <span className="muted">Order</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="found">what stands out first</option>
            <option value="table">by table</option>
            <option value="key">keys with their references</option>
          </select>
        </label>
      </ViewBar>
      <div className="page-canvas">
        <div
          className="keys-main"
          ref={main}
          onClick={(e) => {
            // empty space clears the selection but keeps the table, as on the other pages
            if ((column || day) && !(e.target as Element).closest(".key-panel, .mark-card-back")) {
              clicked.current = true;
              navigate(keysHash({ table }), true);
            }
          }}
        >
          {!prof || !view ? <LoadingNote>Reading every key…</LoadingNote> : null}
          {prof && !cols.length ? <div className="empty">No key columns here: a column needs whole numbers, at least 100 different ones. Text keys are not shown yet.</div> : null}
          {prof && view
            ? groups.map((g) => (
                <div key={g.name ?? ""} className="key-group">
                  {g.name ? <h2>{g.name}</h2> : null}
                  <div className="key-grid">
                    {g.cols.map((c) => (
                      <Panel
                        key={idOf(c)}
                        c={c}
                        prof={prof}
                        view={view}
                        verdict={verdictOf(c)}
                        picked={sel === c}
                        sel={!table || (table === c.table && (!sel || sel === c)) ? range : null}
                        proposals={proposals.filter((p) => p.table === c.table && p.columns.includes(c.column))}
                        onView={onView}
                        onPick={onPick}
                        onMark={setCard}
                        onZoom={zoomTo}
                      />
                    ))}
                  </div>
                </div>
              ))
            : null}
          {card ? <MarkCard card={card} tz={prof?.tz ?? "UTC"} onClose={() => setCard(null)} /> : null}
        </div>
        <aside className="side">
          <p className="muted small">
            Every key column over time: when the row was written across, the key's value up. Click a {prof?.grain ?? "day"} to read it.
          </p>
          <details className="side-more muted small">
            <summary>How to read this</summary>
            <p>
              The shape tells how a column is numbered. {(Object.keys(KIND_TEXT) as KeyKind[]).map((k) => `${KIND_TEXT[k][0][0].toUpperCase()}${KIND_TEXT[k][0].slice(1)}: ${KIND_TEXT[k][1]}. `)}
            </p>
            <p>
              <b className="key-red">Red</b> cells hold rows that break the column's rule: in a table's own key, a number an earlier row already used; in a reference, a number that no row has in the other table. Brighter red is a larger share of the cell's rows.
            </p>
            <p>
              <span style={{ color: NOTE }}>Amber</span> marks a change in the numbering: numbers that start again, another shape, or a range far from the others. Such a range has a band of its own; the dashed lines are the gap between.
            </p>
            <p>References are learned from the values, so check them: select a panel with a “?” to confirm or reject what it refers to. Text keys are not shown yet.</p>
            <Controls
              items={[
                [<>Scroll, <kbd>↑</kbd><kbd>↓</kbd></>, "more panels"],
                [<>Shift+scroll, drag, <kbd>←</kbd><kbd>→</kbd></>, "pan in time"],
                [<>Ctrl+scroll, pinch, <kbd>+</kbd><kbd>−</kbd></>, "zoom in time"],
                [<kbd>0</kbd>, "whole span"],
                ["Double-click", "zoom in there"],
                ["Click", `read a ${prof?.grain ?? "day"} of a key; beside the panels, clear`],
                ...CTL_SELECT,
              ]}
            />
          </details>
          {sel && prof ? (
            <section className="side-sel">
              <h3>{idOf(sel)}</h3>
              <p>
                {kindText(sel)} · {num(sel.distinct)} different numbers in {num(sel.count)} rows
                {sel.red ? <span className="key-red"> · {num(sel.red)} red</span> : null}
              </p>
              {learned?.ref ? (
                <div className="key-ref">
                  <p>
                    {selVerdict === "rejected" ? "Rejected as a reference to " : selVerdict === "confirmed" ? "Refers to " : "Seems to refer to "}
                    <b>{targetOf(learned)}</b>
                    <span className="muted small">
                      {" "}
                      {pct(learned.ref.share)} of its different numbers are there, and it uses {pct(learned.ref.uses)} of that key's.
                    </span>
                  </p>
                  {selVerdict ? (
                    <button className="link small" onClick={() => judge(learned, null)}>
                      undo
                    </button>
                  ) : (
                    <span className="side-actions">
                      <button onClick={() => judge(learned, "confirmed")}>Confirm</button>
                      <button onClick={() => judge(learned, "rejected")}>Not a reference</button>
                    </span>
                  )}
                  {said ? <p className="err small">Couldn't save that: {said}</p> : null}
                </div>
              ) : null}
              {range ? (
                <>
                  <p>
                    <b>{periodText(prof, range[0], range[1])}</b>
                    {at ? (
                      <>
                        : {num(at.rows)} rows, about {num(at.lo)} to {num(at.hi)}
                        {at.red ? (
                          <span className="key-red">
                            . {num(at.red)} {redText(sel, at.red)}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      ": no rows"
                    )}
                    {phase && sel.phases.length > 1 ? <span className="muted small"> · {KIND_TEXT[phase.kind][0]} since {prof.labels[phase.from]}</span> : null}
                  </p>
                  <span className="side-actions">
                    <button className="primary" onClick={() => propose(sel, range[0], range[1])}>
                      Flag for review…
                    </button>
                    <a className="small" href={shapesHash({ table: sel.table, column: sel.column, day, win })}>
                      on Value Shapes
                    </a>
                  </span>
                  <ProposalList list={proposals.filter((p) => p.table === sel.table && (!p.columns.length || p.columns.includes(sel.column)) && !!selWin && overlaps(winOf(p)!, selWin[0], selWin[1]))} />
                  {seg ? <p className="muted small">The panels show every row; what follows keeps to {segText(seg)}.</p> : null}
                  <SelectionPanel
                    table={catalog.tables.find((x) => x.name === sel.table)!}
                    win={selWin!}
                    tz={prof.tz}
                    column={sel.column}
                    seg={seg}
                    against={against}
                    onSeg={(sg) => navigate(keysHash({ table, column, day, win, seg: sg }), true)}
                  />
                </>
              ) : (
                <p className="muted">Click a {prof.grain} of this panel to read it.</p>
              )}
            </section>
          ) : null}
          {prof ? (
            <section>
              <h4>What stands out</h4>
              {found.length ? (
                <ul className="key-found">
                  {found.map((f, k) => (
                    <li key={k}>
                      <a href={hashFor(f.c, f.a, f.b)}>
                        <b>{idOf(f.c)}</b> <span className="muted">{f.a === f.b ? prof.labels[f.a] : `${prof.labels[f.a]} to ${prof.labels[f.b]}`}</span>
                        <br />
                        <span className={f.red ? "key-red" : "key-note"}>{f.text}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">Every key keeps its rule, and none changes how it is numbered.</p>
              )}
            </section>
          ) : null}
        </aside>
        {proposal ? <ProposeDialog p={proposal} table={catalog.tables.find((t) => t.name === proposal.table)!} onCancel={() => setProposal(null)} onDone={() => setProposal(null)} /> : null}
      </div>
    </>
  );
}

/** A share, never rounded up to all or down to none. */
function pct(v: number): string {
  if (v > 0.995 && v < 1) return ">99 %";
  if (v > 0 && v < 0.01) return "<1 %";
  return `${Math.round(v * 100)} %`;
}
