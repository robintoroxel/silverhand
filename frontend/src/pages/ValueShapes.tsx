// Value Shapes: every value of a column reduced to its shape (A capitals, a lower case, 9 digits), one river per
// column, one stacked bar per period (day, week or month, from the data's span). Usual shapes in calm slate,
// rare ones in hot colours (one hue per shape), nulls as dark gaps on top. Click a bar to read that period,
// see the scan's format-shape findings on it, and propose an anomaly.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Anomaly, type Catalog, type ScanState, type ShapeColumn, type ShapeProfile } from "../api";
import { fmtSeverity, toMarks, type Mark } from "../shared/findings";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { prepare, useSize } from "../shared/canvas";
import { dayOf, findingHash, fitsShapes, navigate, shapesHash } from "../links";
import { fmtNum, fmtPct, isoNoZ } from "../format";
import { fmtDay } from "./time";

const LW = 200; // label column, px
const TH = 24; // table header row
const RH = 30; // river height
const RG = 8; // gap above a river (finding ticks live here)
const BG = "#0f1114";
const NULL = "#050607";
const SLATE = ["#7d8a9c", "#5d6b7e", "#9aa6b6", "#4a5566", "#b4bfcc", "#3d4654"];
const HOT = ["#ff5252", "#ffab40", "#ffe040", "#ff4fa3", "#d46bff", "#40c4ff", "#69f0ae", "#ff7a45"];
const QUIET = "#2b3038";

interface Col {
  c: ShapeColumn;
  id: string; // table.column
  counts: Float64Array[]; // per shape, per period
  nonnull: Float64Array;
  color: string[]; // per shape
  rare: boolean; // has a rare shape anywhere
  order: number[]; // drawing order: usual by size, then rare
}

function prepCols(p: ShapeProfile): Col[] {
  const n = p.starts.length;
  return p.columns.map((c) => {
    const counts = c.shapes.map((s) => {
      const a = new Float64Array(n);
      for (const [i, k] of s.cells) a[i] = k;
      return a;
    });
    const nonnull = new Float64Array(n);
    counts.forEach((a) => a.forEach((v, i) => (nonnull[i] += v)));
    let u = 0;
    let r = 0;
    const color = c.shapes.map((s) => (s.usual ? SLATE[u++ % SLATE.length] : HOT[r++ % HOT.length]));
    const idx = c.shapes.map((_, i) => i);
    const order = [...idx.filter((i) => c.shapes[i].usual), ...idx.filter((i) => !c.shapes[i].usual)];
    return { c, id: `${c.table}.${c.column}`, counts, nonnull, color, rare: c.shapes.some((s) => !s.usual), order };
  });
}

type Row = { kind: "table"; table: string; y: number } | { kind: "col"; col: Col; y: number };

interface Props {
  catalog: Catalog;
  scan: ScanState | null;
  anomalies: Anomaly[];
  table: string | null;
  column: string | null;
  day: string | null;
  findingId: string | null;
  onCreated: () => void;
  onLink: (ids: string[], anomalyId: string) => Promise<void>;
}

export function ValueShapes({ catalog, scan, anomalies, table, column, day, findingId, onCreated, onLink }: Props) {
  const [prof, setProf] = useState<ShapeProfile | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wrap, setWrap] = useState<HTMLDivElement | null>(null);
  const size = useSize(wrap);
  const cv = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState<{ x0: number; x1: number; y: number } | null>(null);
  const [hover, setHover] = useState<{ col: Col; i: number; x: number; y: number } | null>(null);
  const [surprises, setSurprises] = useState(false);
  const [onlyRare, setOnlyRare] = useState(() => localStorage.getItem("sh.shapes.onlyRare") === "1");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  useEffect(() => localStorage.setItem("sh.shapes.onlyRare", onlyRare ? "1" : "0"), [onlyRare]);

  useEffect(() => {
    setProf(null);
    api.shapes().then(setProf).catch((e) => setErr(String(e.message ?? e)));
  }, [catalog.generation]);
  const tz = prof?.tz ?? "UTC";
  const n = prof?.starts.length ?? 0;
  const cols = useMemo(() => (prof ? prepCols(prof) : []), [prof]);
  const marks = useMemo(() => toMarks((scan?.findings ?? []).filter(fitsShapes), anomalies), [scan, anomalies]);
  const marksOf = (col: Col) => marks.filter((m) => m.f.table === col.c.table && m.f.column === col.c.column);
  const flagged = useMemo(() => new Set(marks.map((m) => `${m.f.table}.${m.f.column}`)), [marks]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    let y = 0;
    let last = "";
    for (const col of cols) {
      if (onlyRare && !col.rare && !flagged.has(col.id) && col.id !== `${table}.${column}`) continue;
      if (col.c.table !== last) {
        out.push({ kind: "table", table: col.c.table, y });
        y += TH;
        last = col.c.table;
      }
      out.push({ kind: "col", col, y: y + RG });
      y += RG + RH;
    }
    return { list: out, h: y + 12 };
  }, [cols, onlyRare, flagged, table, column]);

  const sel = useMemo(() => {
    const col = cols.find((c) => c.c.table === table && c.c.column === column);
    const i = prof && day ? prof.labels.indexOf(day) : -1;
    return col ? { col, i } : null;
  }, [cols, table, column, day, prof]);

  // first view: everything; a link to a column, period or finding scrolls there
  useEffect(() => {
    if (prof && size.w && !view) setView({ x0: 0, x1: n, y: 0 });
  }, [prof, size.w, view, n]);
  const target = findingId ? (marks.find((m) => m.f.id === findingId)?.f ?? null) : null;
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!prof || !view || !size.h) return;
    if (target && (target.table !== table || target.column !== column || dayOf(target.start, tz) !== day)) {
      const i = periodOf(prof, target.start);
      navigate(shapesHash({ table: target.table, column: target.column, day: prof.labels[Math.max(0, i)], finding: target.id }), true);
      return;
    }
    const k = `${table}.${column}.${day}`;
    if (!sel || shown.current === k) return;
    shown.current = k;
    const r = rows.list.find((x) => x.kind === "col" && x.col === sel.col);
    let { x0, x1, y } = view;
    if (r && (r.y < y || r.y + RH > y + size.h)) y = Math.max(0, r.y - size.h / 3);
    if (sel.i >= 0 && (sel.i < x0 || sel.i >= x1)) {
      const w = x1 - x0;
      x0 = Math.max(0, Math.min(n - w, sel.i - w / 2));
      x1 = x0 + w;
    }
    setView({ x0, x1, y });
  }, [prof, view, size.h, sel, rows, table, column, day, target, tz, n]);

  const plotW = Math.max(10, size.w - LW - 12);
  const xOf = (i: number) => (view ? LW + ((i - view.x0) / (view.x1 - view.x0)) * plotW : 0);
  const iOf = (px: number) => (view ? view.x0 + ((px - LW) / plotW) * (view.x1 - view.x0) : 0);

  // ---------------------------------------------------------------- draw
  useEffect(() => {
    const c = cv.current;
    if (!c || !prof || !view || !size.w) return;
    const ctx = prepare(c, size.w, size.h);
    if (!ctx) return;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, size.w, size.h);
    const i0 = Math.max(0, Math.floor(view.x0));
    const i1 = Math.min(n, Math.ceil(view.x1));
    const bw = plotW / (view.x1 - view.x0);
    const gap = bw > 4 ? 1 : 0;
    ctx.textBaseline = "middle";
    // month ticks
    ctx.fillStyle = "#2a2f36";
    for (let i = i0; i < i1; i++) {
      const lab = prof.labels[i];
      if (prof.grain === "day" ? lab.endsWith("-01") : prof.grain === "week" ? Number(lab.slice(8)) <= 7 && lab.slice(5, 7) === "01" : lab.slice(5, 7) === "01") {
        ctx.fillRect(Math.round(xOf(i)), 0, 1, size.h);
      }
    }
    for (const r of rows.list) {
      const y = r.y - view.y;
      if (y > size.h || y + RH + RG < 0) continue;
      if (r.kind === "table") {
        ctx.fillStyle = "#e8eaee";
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.textAlign = "left";
        const t = catalog.tables.find((x) => x.name === r.table);
        ctx.fillText(`${t?.database ?? ""}.${t?.schema ?? ""}.${r.table}`, 8, y + TH / 2 + 2);
        continue;
      }
      const col = r.col;
      const isSel = sel?.col === col;
      ctx.fillStyle = isSel ? "#ffffff" : "#b5bcc7";
      ctx.font = `${isSel ? 600 : 400} 12px system-ui, sans-serif`;
      ctx.textAlign = "left";
      ctx.fillText(col.c.column, 16, y + RH / 2 - 5);
      ctx.fillStyle = "#6c7480";
      ctx.font = "10px system-ui, sans-serif";
      ctx.fillText(`${col.c.shapes.length} shapes · ${col.c.usual.length} usual${col.c.digits === "exact" ? " · fixed digits" : ""}`, 16, y + RH / 2 + 8);
      for (let i = i0; i < i1; i++) {
        const tot = col.c.rows[i];
        if (!tot) continue;
        const x = xOf(i);
        const w = Math.max(1, bw - gap);
        let yy = y + RH;
        for (const s of col.order) {
          const k = col.counts[s][i];
          if (!k) continue;
          const usual = col.c.shapes[s].usual;
          const h = Math.max(usual ? 0 : 2, (k / tot) * RH);
          ctx.fillStyle = surprises && usual ? QUIET : col.color[s];
          ctx.fillRect(x, yy - h, w, h);
          yy -= h;
        }
        if (yy > y) {
          ctx.fillStyle = NULL;
          ctx.fillRect(x, y, w, yy - y);
        }
      }
      // findings: a bar above the river over the finding's periods, in its status colour
      for (const m of marksOf(col)) {
        const a = periodOf(prof, m.f.start);
        const b = periodOf(prof, m.f.end - 1);
        ctx.fillStyle = m.color;
        ctx.fillRect(xOf(a), y - RG + 2, Math.max(3, xOf(b + 1) - xOf(a) - gap), 4);
      }
      if (isSel && sel.i >= 0) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(xOf(sel.i) - 1, y - 1, Math.max(2, bw - gap) + 2, RH + 2);
      }
      if (hover?.col === col) {
        ctx.strokeStyle = "rgba(255,255,255,0.5)";
        ctx.lineWidth = 1;
        ctx.strokeRect(xOf(hover.i) - 0.5, y - 0.5, Math.max(1, bw - gap) + 1, RH + 1);
      }
    }
    // date axis labels at the top edge
    ctx.fillStyle = "rgba(15,17,20,0.85)";
    ctx.fillRect(LW, 0, plotW + 12, 16);
    ctx.fillStyle = "#8a919c";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "left";
    const every = Math.max(1, Math.ceil(70 / bw));
    for (let i = i0; i < i1; i++) if (i % every === 0) ctx.fillText(prof.labels[i], xOf(i) + 2, 8);
  });

  // ---------------------------------------------------------------- interaction
  const hit = (px: number, py: number): { col: Col; i: number } | null => {
    if (!view || !prof || px < LW) return null;
    const y = py + view.y;
    const r = rows.list.find((x) => x.kind === "col" && y >= x.y - RG && y < x.y + RH);
    if (!r || r.kind !== "col") return null;
    const i = Math.floor(iOf(px));
    return i >= 0 && i < n ? { col: r.col, i } : null;
  };
  const drag = useRef<{ x: number; y: number; v: { x0: number; x1: number; y: number }; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!view) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, v: view, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const g = drag.current;
    if (g) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      if (g.moved) {
        const w = g.v.x1 - g.v.x0;
        setView({ ...clampX(g.v.x0 - (dx / plotW) * w, w), y: clampY(g.v.y - dy) });
        setHover(null);
        return;
      }
    }
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    setHover(h ? { ...h, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onUp = (e: React.PointerEvent) => {
    const g = drag.current;
    drag.current = null;
    if (!g || g.moved || !prof) return;
    const r = (e.currentTarget as Element).getBoundingClientRect();
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    if (!h) return navigate(shapesHash({}), true);
    navigate(shapesHash({ table: h.col.c.table, column: h.col.c.column, day: prof.labels[h.i] }), true);
  };
  /** Time can't be panned or zoomed past the data's ends. */
  const clampX = (x0: number, w: number) => {
    const ww = Math.min(n, w);
    const a = Math.max(0, Math.min(n - ww, x0));
    return { x0: a, x1: a + ww };
  };
  const clampY = (y: number) => Math.max(0, Math.min(Math.max(0, rows.h - size.h), y));
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      setView((v) => {
        if (!v) return v;
        if (e.ctrlKey || e.metaKey) {
          const f = Math.exp(e.deltaY * k * 0.003);
          const px = e.clientX - r.left;
          const at = v.x0 + ((px - LW) / plotW) * (v.x1 - v.x0);
          const w = Math.min(n, Math.max(6, (v.x1 - v.x0) * f));
          return { ...v, ...clampX(at - ((px - LW) / plotW) * w, w) };
        }
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const w = v.x1 - v.x0;
          const d = ((e.shiftKey ? e.deltaY : e.deltaX) * k * w) / plotW;
          return { ...v, ...clampX(v.x0 + d, w) };
        }
        return { ...v, y: clampY(v.y + e.deltaY * k) };
      });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- panel
  const selI = sel && sel.i >= 0 ? sel.i : null;
  const shapesAt = (col: Col, i: number) =>
    col.c.shapes
      .map((s, j) => ({ s, j, k: col.counts[j][i], ex: s.cells.find((c) => c[0] === i)?.[2] ?? s.example }))
      .filter((x) => x.k > 0)
      .sort((a, b) => b.k - a.k);
  const propose = () => {
    if (!sel || selI === null || !prof) return;
    const t = catalog.tables.find((x) => x.name === sel.col.c.table)!;
    const at = shapesAt(sel.col, selI);
    const rare = at.filter((x) => !x.s.usual);
    const nRare = rare.reduce((a, x) => a + x.k, 0);
    const when = prof.grain === "day" ? fmtDay(prof.labels[selI]) : `the ${prof.grain} of ${prof.labels[selI]}`;
    setProposal({
      table: t.name,
      predicate: { table: t.name, time: { column: t.x, start: isoNoZ(prof.starts[selI]), end: isoNoZ(prof.ends[selI]) } },
      title: rare.length ? `${t.name}.${sel.col.c.column}: ${fmtNum(nRare)} values in an unusual shape (${rare.map((x) => x.s.shape).slice(0, 3).join(", ")}) on ${when}` : `${t.name}.${sel.col.c.column} on ${when}`,
      columns: [sel.col.c.column],
      snapshot: {
        source: "value-shapes",
        period: prof.labels[selI],
        grain: prof.grain,
        usual: sel.col.c.usual,
        shapes: at.slice(0, 12).map((x) => ({ shape: x.s.shape, values: x.k, usual: x.s.usual, example: x.ex })),
      },
      findings: marksOf(sel.col)
        .filter((m) => m.f.start < prof.ends[selI] && m.f.end > prof.starts[selI])
        .map((m) => m.f),
    });
  };

  if (err) return <div className="empty">Couldn't load the value shapes: {err}</div>;

  return (
    <div className="page-canvas">
      <div className="canvas-wrap" ref={setWrap}>
        <canvas ref={cv} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)} />
        {!prof ? <div className="canvas-note">Reading the shape of every value…</div> : null}
        {hover && prof ? <ShapeTip col={hover.col} i={hover.i} x={hover.x} y={hover.y} w={size.w} prof={prof} shapesAt={shapesAt} /> : null}
      </div>
      <aside className="side">
        <div className="side-row">
          <label className="check">
            <input type="checkbox" checked={surprises} onChange={(e) => setSurprises(e.target.checked)} /> only surprises
          </label>
          <label className="check" title="Hide columns that never had a rare shape or a finding">
            <input type="checkbox" checked={onlyRare} onChange={(e) => setOnlyRare(e.target.checked)} /> only columns with rare shapes
          </label>
        </div>
        <p className="muted small">
          Each value is reduced to its shape: <b>A</b> for a run of capitals, <b>a</b> for lower case, <b>9</b> for digits (each run of digits is one 9, unless the column has a fixed layout).
          One bar per {prof?.grain ?? "day"}
          {prof ? ` (decided from the data's span)` : ""}. Usual shapes (≥ {fmtPct(prof?.usual_share ?? 0.05)} of the column's values, or seen on at least half of its days) in{" "}
          <span className="dot" style={{ background: SLATE[0] }} /> slate, rare ones in hot colours <span className="dot" style={{ background: HOT[0] }} />
          <span className="dot" style={{ background: HOT[1] }} />, nulls as dark gaps. A bar above a river marks a scan finding on format shapes, in its status colour. Scroll for more columns, Ctrl+scroll or pinch to zoom time,
          drag to pan, click a bar to read it.
        </p>
        {sel && prof ? (
          <section className="side-sel">
            <h3>
              {sel.col.c.table}.{sel.col.c.column}
            </h3>
            {selI !== null ? (
              <>
                <p>
                  <b>{prof.grain === "day" ? fmtDay(prof.labels[selI]) : `${prof.grain} of ${prof.labels[selI]}`}</b> · {fmtNum(sel.col.c.rows[selI])} rows, {fmtNum(sel.col.c.rows[selI] - sel.col.nonnull[selI])} null
                </p>
                <table className="grid small">
                  <thead>
                    <tr>
                      <th />
                      <th>shape</th>
                      <th className="num">values</th>
                      <th className="num">share</th>
                      <th>example</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shapesAt(sel.col, selI).map((x) => (
                      <tr key={x.j} className={x.s.usual ? "" : "rare"}>
                        <td>
                          <span className="dot" style={{ background: sel.col.color[x.j] }} title={x.s.usual ? "usual" : "rare"} />
                        </td>
                        <td className="mono">{x.s.shape}</td>
                        <td className="num">{fmtNum(x.k)}</td>
                        <td className="num">{fmtPct(x.k / Math.max(1, sel.col.nonnull[selI]), 1)}</td>
                        <td className="mono ellipsis" title={x.ex}>
                          {x.ex}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <button className="primary" onClick={propose}>
                  Propose anomaly…
                </button>
              </>
            ) : (
              <p className="muted">Click a bar of this column to read that {prof.grain}.</p>
            )}
            <details>
              <summary className="small">Shape inventory ({sel.col.c.shapes.length})</summary>
              <table className="grid small">
                <thead>
                  <tr>
                    <th />
                    <th>shape</th>
                    <th className="num">share</th>
                    <th>seen</th>
                    <th>example</th>
                  </tr>
                </thead>
                <tbody>
                  {sel.col.c.shapes.map((s, j) => (
                    <tr key={j}>
                      <td>
                        <span className="dot" style={{ background: sel.col.color[j] }} />
                      </td>
                      <td className="mono">{s.shape}</td>
                      <td className="num">{fmtPct(s.share, 2)}</td>
                      <td className="small">
                        <a href={shapesHash({ table: sel.col.c.table, column: sel.col.c.column, day: prof.labels[s.first] })}>{prof.labels[s.first]}</a>
                        {s.last !== s.first ? ` → ${prof.labels[s.last]}` : ""}
                      </td>
                      <td className="mono ellipsis" title={s.example}>
                        {s.example}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
            <FindingList
              title="Format-shape findings on this column"
              marks={marksOf(sel.col)}
              hl={findingId}
              on={selI !== null ? [prof.starts[selI], prof.ends[selI]] : null}
              onPick={(m) => navigate(shapesHash({ table: m.f.table, column: m.f.column, day: prof.labels[Math.max(0, periodOf(prof, m.f.start))], finding: m.f.id }), true)}
              tz={tz}
            />
          </section>
        ) : (
          <FindingList
            title="Format-shape findings"
            marks={[...marks].sort((a, b) => b.f.severity - a.f.severity)}
            hl={findingId}
            on={null}
            tz={tz}
            onPick={(m) => prof && navigate(shapesHash({ table: m.f.table, column: m.f.column, day: prof.labels[Math.max(0, periodOf(prof, m.f.start))], finding: m.f.id }), true)}
            empty={scan?.findings.length ? "None: the scan flagged no unusual shapes." : "Run the tests on the Anomalies page to see findings here."}
          />
        )}
      </aside>
      {proposal ? (
        <ProposeDialog
          p={proposal}
          table={catalog.tables.find((t) => t.name === proposal.table)!}
          onCancel={() => setProposal(null)}
          onDone={async (a, ids) => {
            setProposal(null);
            if (ids.length) await onLink(ids, a.anomaly_id);
            onCreated();
          }}
        />
      ) : null}
    </div>
  );
}

/** Index of the period containing ms (the last period starting at or before it). */
function periodOf(p: ShapeProfile, ms: number): number {
  let lo = 0;
  let hi = p.starts.length - 1;
  if (ms < p.starts[0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (p.starts[mid] <= ms) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function FindingList({ title, marks, hl, on, onPick, tz, empty }: { title: string; marks: Mark[]; hl: string | null; on: [number, number] | null; onPick: (m: Mark) => void; tz: string; empty?: string }) {
  return (
    <section className="side-findings">
      <h4>{title}</h4>
      {marks.length ? (
        <ul className="flist">
          {marks.map((m) => {
            const here = on && m.f.start < on[1] && m.f.end > on[0];
            return (
              <li key={m.f.id} className={`${hl === m.f.id ? "hl" : ""}${on && !here ? " dim" : ""}`}>
                <span className="dot" style={{ background: m.color }} title={m.status} />
                <span className="flist-text" onClick={() => onPick(m)} style={{ cursor: "pointer" }}>
                  <span className="muted">
                    {m.f.table} · {dayOf(m.f.start, tz)}
                  </span>{" "}
                  {m.f.test_label} {fmtSeverity(m.f.severity)} · {m.f.text}
                </span>
                <a href={findingHash(m.f)} title="Open the finding on the Anomalies page">
                  ↗
                </a>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted small">{empty ?? "None."}</p>
      )}
    </section>
  );
}

function ShapeTip({ col, i, x, y, w, prof, shapesAt }: { col: Col; i: number; x: number; y: number; w: number; prof: ShapeProfile; shapesAt: (c: Col, i: number) => { s: ShapeColumn["shapes"][number]; j: number; k: number; ex: string }[] }) {
  const at = shapesAt(col, i);
  const tot = col.c.rows[i];
  return (
    <div className="tip" style={{ left: Math.min(x + 14, w - 300), top: y + 14 }}>
      <b>
        {col.c.column} · {prof.grain === "day" ? fmtDay(prof.labels[i]) : prof.labels[i]}
      </b>
      <div className="muted small">
        {fmtNum(tot)} rows · {fmtNum(tot - col.nonnull[i])} null
      </div>
      {at.slice(0, 8).map((s) => (
        <div key={s.j} className="tip-row">
          <span>
            <span className="dot" style={{ background: col.color[s.j] }} /> <span className="mono">{s.s.shape}</span>
          </span>
          <span>
            {fmtNum(s.k)} · <span className="mono">{s.ex.length > 24 ? s.ex.slice(0, 23) + "…" : s.ex}</span>
          </span>
        </div>
      ))}
      {at.length > 8 ? <div className="muted small">+ {at.length - 8} more shapes</div> : null}
    </div>
  );
}
