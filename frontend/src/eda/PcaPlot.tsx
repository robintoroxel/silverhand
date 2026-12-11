// Scores over time for before | selected | after, drawn with the track renderer: PCA's T² and Q, and the
// classifier's per-row score. Zoomable, with the scan's finding ticks above.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Pca } from "../api";
import { declutter, describe, TICK_H, type Mark } from "./findingTicks";
import { fmtNum, fmtTime } from "../format";
import { Gl, RectBuilder } from "../gl/renderer";

export const WINDOW_COLORS: Record<string, [number, number, number]> = {
  before: [0.47, 0.62, 0.9],
  selected: [0.98, 0.72, 0.3],
  after: [0.42, 0.82, 0.66],
};

const css = (c: [number, number, number]) => `rgb(${c.map((v) => Math.round(v * 255)).join(",")})`;
const lg = (v: number) => Math.log10(Math.max(v, 1e-4));

export interface ScorePanel {
  label: string;
  note: string;
  limit: number;
  /** One array per window, in the order of `windows`. */
  values: number[][];
  /** Plot log10 of the values (positive scores such as T² and Q). */
  log: boolean;
}

interface PlotProps {
  height?: number;
  /** The scan's findings on this table: ticks above the plot, coloured by status. */
  marks?: Mark[];
}

export function PcaPlot({ pca, ...rest }: PlotProps & { pca: Pca }) {
  const panels: ScorePanel[] = [
    { label: "T²", note: `log scale · limit ${fmtNum(pca.t2_limit)} (α=${pca.alpha})`, limit: pca.t2_limit, values: pca.windows.map((w) => w.t2), log: true },
    { label: "Q (SPE)", note: `log scale · limit ${fmtNum(pca.q_limit)} (α=${pca.alpha})`, limit: pca.q_limit, values: pca.windows.map((w) => w.q), log: true },
  ];
  return <ScorePlot windows={pca.windows} panels={panels} {...rest} />;
}

export function ScorePlot({ windows, panels, height = 230, marks = [] }: PlotProps & { windows: { name: string; x: number[] }[]; panels: ScorePanel[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const glRef = useRef<Gl | null>(null);
  const [w, setW] = useState(400);

  useLayoutEffect(() => {
    if (canvas.current && !glRef.current) {
      try {
        glRef.current = new Gl(canvas.current);
      } catch {
        glRef.current = null;
      }
    }
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  useEffect(
    () => () => {
      glRef.current?.gl.getExtension("WEBGL_lose_context")?.loseContext();
      glRef.current = null;
    },
    [],
  );

  const all = windows.flatMap((x) => x.x);
  const x0 = all.length ? Math.min(...all) : 0;
  const x1 = all.length ? Math.max(...all) : 1;
  const panelH = (height - 18) / panels.length;
  const top = (i: number) => i * panelH + (i > 0 ? 18 : 0); // the time axis sits under the first panel

  // zoomable view [v0, v1] within [x0, x1]: ctrl+wheel / pinch zooms, shift+wheel / sideways swipe or drag pans,
  // double-click resets. Plain wheel is left to scroll the panel.
  const [view, setView] = useState<[number, number]>([x0, x1]);
  useEffect(() => setView([x0, x1]), [x0, x1]);
  const [v0, v1] = view[0] >= x0 && view[1] <= x1 && view[1] > view[0] ? view : [x0, x1];
  const clamp = (a: number, b: number): [number, number] => {
    const full = x1 - x0 || 1;
    const span = Math.min(full, Math.max(b - a, Math.min(full, 60_000)));
    const s = Math.max(x0, Math.min(x1 - span, a));
    return [s, s + span];
  };
  const vRef = useRef({ v0, v1, w, clamp });
  vRef.current = { v0, v1, w, clamp };
  useEffect(() => {
    const el = wrap.current!;
    const onWheel = (e: WheelEvent) => {
      const { v0, v1, w, clamp } = vRef.current;
      const msPerPx = (v1 - v0) / w;
      const zoom = e.ctrlKey || e.metaKey;
      const dx = e.shiftKey && !zoom ? e.deltaY || e.deltaX : e.deltaX;
      if (!zoom && Math.abs(dx) < 0.5) return; // plain vertical wheel: let the panel scroll
      e.preventDefault();
      if (zoom) {
        const at = v0 + (e.clientX - el.getBoundingClientRect().left) * msPerPx;
        const f = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.002)));
        setView(clamp(at - (at - v0) * f, at + (v1 - at) * f));
      } else setView(clamp(v0 + dx * msPerPx, v1 + dx * msPerPx));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const drag = useRef<{ x: number; v0: number; v1: number } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, v0, v1 };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const ms = ((e.clientX - d.x) * (d.v1 - d.v0)) / w;
    setView(clamp(d.v0 - ms, d.v1 - ms));
  };
  const zoomed = v0 > x0 || v1 < x1;
  const ranges = panels.map((pn) => {
    const f = pn.log ? lg : (v: number) => v;
    const vals = pn.values.flat().map(f);
    const limit = f(pn.limit);
    let lo = Math.min(limit, ...vals.slice(0, 20000));
    let hi = Math.max(limit, ...vals.slice(0, 20000));
    if (vals.length > 20000) for (const v of vals) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
    const pad = (hi - lo || 1) * 0.06;
    return { lo: lo - pad, hi: hi + pad, limit };
  });

  useEffect(() => {
    const gl = glRef.current;
    if (!gl) return;
    gl.resize(w, height);
    gl.clear([0.075, 0.08, 0.094, 1]);
    const msPerPx = (v1 - v0 || 1) / w;
    const xo = x0 - v0;
    const handles: (() => void)[] = [];
    panels.forEach((pn, pi) => {
      const track: [number, number, number, number] = [0, top(pi) + 2, w, panelH - 4];
      gl.scissor(0, track[1] - 2, w, panelH);
      const r = ranges[pi];
      const bg = new RectBuilder();
      for (const wd of windows) {
        if (!wd.x.length) continue;
        const a = Math.min(...wd.x);
        const b = Math.max(...wd.x);
        bg.push(a - x0, b - x0, 0, 1, WINDOW_COLORS[wd.name], 0.07, 1);
      }
      bg.push(-1e12, 1e12, r.limit, 1.2, [0.95, 0.35, 0.38], 0.9, 3);
      const bh = gl.rects(bg.build());
      gl.drawRects(bh, { xo, msPerPx, track, yr: [r.lo, r.hi] });
      handles.push(() => gl.deleteRects(bh));
      windows.forEach((wd, wi) => {
        if (!wd.x.length) return;
        const xs = new Float32Array(wd.x.map((x) => x - x0));
        const ys = new Float32Array(pn.values[wi].map(pn.log ? lg : (v) => v));
        const ph = gl.points(xs, ys);
        gl.drawPoints(ph, { xo, msPerPx, track, yr: [r.lo, r.hi], mode: 0, color: [...WINDOW_COLORS[wd.name], 0.75], size: wd.x.length > 3000 ? 2.2 : 3 });
        handles.push(() => gl.deletePoints(ph));
      });
    });
    handles.forEach((f) => f());
  });

  const ticks = declutter(
    marks.filter((m) => m.f.start >= v0 && m.f.start <= v1),
    (t) => ((t - v0) / (v1 - v0 || 1)) * w,
    w,
  );

  return (
    <>
    {/* finding ticks in their own lane above the plot, so a tick on a window border or among points stays visible */}
    <div className="pca-ticks" style={{ width: w }}>
      {ticks.map((k) => (
        <div key={k.m.f.id} className="onset-mark" style={{ left: Math.round(k.x) - 1 }} title={describe(k)}>
          <i style={{ height: TICK_H, background: k.m.color }} />
        </div>
      ))}
    </div>
    <div
      className="pca-plot"
      ref={wrap}
      style={{ height, cursor: "grab" }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={() => (drag.current = null)}
      onDoubleClick={() => setView([x0, x1])}
      title="ctrl+wheel / pinch zoom · shift+wheel or drag pan · double-click resets"
    >
      <canvas ref={canvas} />
      {panels.map((pn, pi) => (
        <div key={pn.label} className="pca-label" style={{ top: top(pi) + 2 }}>
          <b>{pn.label}</b> <span className="muted">{pn.note}</span>
        </div>
      ))}
      {ticks.map((k) =>
        panels.map((_, pi) => (
          <div key={`${k.m.f.id}-${pi}`} className="onset-line" style={{ left: Math.round(k.x), top: top(pi), height: panelH - 2, background: k.m.color }} />
        )),
      )}
      <div className="pca-axis" style={{ top: panelH + 1 }}>
        <span>{fmtTime(v0)}</span>
        <span>
          {windows.map((wd) => (
            <span key={wd.name} style={{ color: css(WINDOW_COLORS[wd.name]), marginLeft: 10 }}>
              ● {wd.name}
            </span>
          ))}
        </span>
        <span>
          {zoomed ? (
            <button className="link" onClick={() => setView([x0, x1])} onPointerDown={(e) => e.stopPropagation()} style={{ marginRight: 8 }}>
              reset zoom
            </button>
          ) : null}
          {fmtTime(v1)}
        </span>
      </div>
    </div>
    </>
  );
}
