// The small histogram above the river of a number column with filters, on Value Shapes: the column's values, low to high across (not
// time), with the value filter's bands on it, each as its symbol at the place it cuts. A click opens the filter.

import { useEffect, useRef, useState } from "react";
import { api, type ValueHistogram } from "../api";
import { fmtNum } from "../format";
import { bandText, bandZone, colorOf, fmtV, fromU, KIND_PATH, shownIn, type Band } from "./ValueFilter";

export const HIST_H = 26;
export const HIST_GAP = 8; // between it and the lane or strips under it: their axes differ
const PLATE = "#16171b";
const BAR = "#5b606c";
const ICON_W = 20;
const AT_ONCE = 2; // requests at a time

/** Bands of the value filter per column, kept for this browser tab: closing the filter or the page doesn't lose them. */
const KEY = "sh.shapes.filters";
type Filters = Record<string, Band[]>;
function stored(): Filters {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Filters;
  } catch {
    return {};
  }
}
export function useFilters(dataset: string) {
  const [all, setAll] = useState<Filters>(stored);
  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(all));
    } catch {
      // storage full or blocked: the bands last as long as the page
    }
  }, [all]);
  const key = (id: string) => `${dataset}/${id}`;
  return {
    all,
    of: (id: string): Band[] => all[key(id)] ?? NONE,
    set: (id: string, to: (b: Band[]) => Band[]) => setAll((m) => ({ ...m, [key(id)]: to(m[key(id)] ?? NONE) })),
  };
}
const NONE: Band[] = [];

/** The histograms of the wanted columns, read as they come into view; null: could not be read. */
export function useHistograms(dataset: string, generation: number, wanted: { id: string; table: string; column: string }[]) {
  const scope = `${dataset}/${generation}`;
  const [got, setGot] = useState<{ scope: string; by: Record<string, ValueHistogram | null> }>({ scope, by: {} });
  const by = got.scope === scope ? got.by : {};
  const busy = useRef(new Set<string>());
  useEffect(() => {
    for (const w of wanted) {
      if (busy.current.size >= AT_ONCE) return;
      const k = `${scope}/${w.id}`;
      if (w.id in by || busy.current.has(k)) continue;
      busy.current.add(k);
      const put = (h: ValueHistogram | null) => {
        busy.current.delete(k);
        setGot((g) => ({ scope, by: { ...(g.scope === scope ? g.by : {}), [w.id]: h } }));
      };
      api.values(w.table, w.column).then(put, () => put(null));
    }
  }); // after every draw: the rows in view change with the scroll
  return by;
}

export function drawHistogram(ctx: CanvasRenderingContext2D, h: ValueHistogram | null | undefined, bands: Band[], x: number, y: number, w: number, over: boolean): void {
  ctx.fillStyle = over ? "#20232a" : PLATE;
  ctx.fillRect(x, y, w, HIST_H);
  if (!h?.axis) {
    ctx.fillStyle = "#5f6773";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(h === undefined ? "reading the values…" : h === null ? "couldn't read the values" : "no values", x + 6, y + HIST_H / 2);
    return;
  }
  const ax = h.axis;
  const top = Math.log1p(h.hist.reduce((a, b) => Math.max(a, b), 1));
  ctx.fillStyle = BAR;
  h.hist.forEach((c, i) => {
    if (!c) return;
    const bh = Math.max(2, (Math.log1p(c) / top) * (HIST_H - 2));
    ctx.fillRect(x + (i / h.bins) * w, y + HIST_H - bh, Math.max(1, w / h.bins - 0.6), bh);
  });
  const px = (u: number) => x + Math.max(0, Math.min(1, u)) * w;
  const taken: number[] = []; // symbols already placed: a close one moves aside
  for (const b of bands) {
    const on = shownIn(bands, b);
    const [ua, ub] = bandZone(ax, b);
    const [a, z] = [px(ua), px(ub)];
    ctx.save();
    ctx.globalAlpha = on ? 1 : 0.4;
    ctx.fillStyle = ctx.strokeStyle = colorOf(b);
    if (on && z - a > 1) {
      ctx.globalAlpha = 0.25;
      ctx.fillRect(a, y, z - a, HIST_H);
      ctx.globalAlpha = 1;
    }
    const edges = b.kind === "high" ? [a] : b.kind === "low" ? [z] : b.kind === "notch" ? [a] : [a, z];
    for (const e of edges) ctx.fillRect(Math.min(x + w - 2, Math.max(x, e - 1)), y, 2, HIST_H);
    // its symbol, inside the plot and beside the line it belongs to
    let ix = b.kind === "low" ? z - ICON_W - 4 : b.kind === "band" && z - a > ICON_W + 6 ? (a + z - ICON_W) / 2 : a + 4;
    const inside = (v: number) => Math.max(x + 2, Math.min(x + w - ICON_W - 2, v));
    ix = inside(ix);
    for (let k = 0; k < bands.length && taken.some((t) => Math.abs(t - ix) < ICON_W + 2); k++) ix = inside(ix + (ix > x + w / 2 ? -1 : 1) * (ICON_W + 2));
    taken.push(ix);
    ctx.fillStyle = "rgba(15,17,20,0.88)";
    ctx.beginPath();
    ctx.roundRect(ix, y + 2, ICON_W, 13, 3);
    ctx.fill();
    ctx.translate(ix + 1, y + 3.5);
    ctx.scale(0.75, 0.75);
    ctx.lineWidth = 2.2;
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.stroke(new Path2D(KIND_PATH[b.kind]));
    ctx.restore();
  }
}

/** What the histogram says at a share of its width: the values there, how many, and the bands on the column. */
export function readHistogram(h: ValueHistogram, bands: Band[], share: number, winText: (b: Band) => string) {
  if (!h.axis) return null;
  const i = Math.max(0, Math.min(h.bins - 1, Math.floor(share * h.bins)));
  const at = (u: number) => fmtV(Number(fromU(h.axis!, u).toPrecision(3)));
  return {
    range: `${at(i / h.bins)} … ${at((i + 1) / h.bins)}`,
    count: fmtNum(h.hist[i]),
    bands: bands.map((b) => ({ id: b.id, color: colorOf(b), text: `${bandText(b)}${winText(b)}`, on: shownIn(bands, b) })),
  };
}
