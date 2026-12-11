// Client tile cache: LRU over quantile + raw tiles, a small fetch queue, and
// lazily-built GPU buffers per (tile, column).

import { fetchQuantileTile, fetchRawTile, type ColumnInfo, type QuantileTile, type RawTile } from "../api";
import { Gl, RectBuilder, type PointHandle, type RectHandle } from "../gl/renderer";
import { CAT_PALETTE } from "../gl/renderer";

type RGB = [number, number, number];
const NULL_RED: RGB = [0.93, 0.3, 0.32];

export interface QEntry {
  key: string;
  status: "loading" | "ok" | "error";
  tile?: QuantileTile;
  gpu: Map<string, RectHandle>;
}

export interface REntry {
  key: string;
  status: "loading" | "ok" | "error";
  raw?: RawTile;
  origin: number;
  gpu: Map<string, { pts: PointHandle; nulls: PointHandle }>;
}

const MAX_QUANT = 600;
const MAX_RAW = 80;
const CONCURRENCY = 8;
export const RAW_LIMIT = 60_000;

export class TileManager {
  private q = new Map<string, QEntry>();
  private r = new Map<string, REntry>();
  private queue: { key: string; run: () => Promise<void>; prio: number }[] = [];
  private active = 0;
  generation = 0;

  constructor(
    private gl: () => Gl | null,
    private onChange: () => void,
  ) {}

  reset(generation: number) {
    this.generation = generation;
    const gl = this.gl();
    for (const e of this.q.values()) e.gpu.forEach((h) => gl?.deleteRects(h));
    for (const e of this.r.values())
      e.gpu.forEach((h) => {
        gl?.deletePoints(h.pts);
        gl?.deletePoints(h.nulls);
      });
    this.q.clear();
    this.r.clear();
    this.queue = [];
  }

  private pump() {
    this.queue.sort((a, b) => a.prio - b.prio);
    while (this.active < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      job.run().finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  /** Drop queued (not yet started) jobs; visible tiles get re-requested each frame anyway. */
  clearQueue() {
    for (const j of this.queue) {
      this.q.delete(j.key);
      this.r.delete(j.key);
    }
    this.queue = [];
  }

  quant(table: string, level: number, tile: number, prio = 0, fetchIfMissing = true): QEntry | undefined {
    const key = `${this.generation}|${table}|${level}|${tile}`;
    const e = this.q.get(key);
    if (e) {
      this.q.delete(key);
      this.q.set(key, e);
      return e;
    }
    if (!fetchIfMissing) return undefined;
    const entry: QEntry = { key, status: "loading", gpu: new Map() };
    this.q.set(key, entry);
    const gen = this.generation;
    this.queue.push({
      key,
      prio,
      run: async () => {
        try {
          entry.tile = await fetchQuantileTile(table, level, tile);
          entry.status = "ok";
        } catch {
          entry.status = "error";
        }
        if (gen === this.generation) this.onChange();
      },
    });
    this.evict();
    this.pump();
    return entry;
  }

  raw(table: string, level: number, tile: number, start: number, end: number, prio = 0): REntry {
    const key = `${this.generation}|${table}|${level}|${tile}`;
    const e = this.r.get(key);
    if (e) {
      this.r.delete(key);
      this.r.set(key, e);
      return e;
    }
    const entry: REntry = { key, status: "loading", origin: start, gpu: new Map() };
    this.r.set(key, entry);
    const gen = this.generation;
    this.queue.push({
      key,
      prio,
      run: async () => {
        try {
          entry.raw = await fetchRawTile(table, start, end, RAW_LIMIT);
          entry.status = "ok";
        } catch {
          entry.status = "error";
        }
        if (gen === this.generation) this.onChange();
      },
    });
    this.evict();
    this.pump();
    return entry;
  }

  private evict() {
    const gl = this.gl();
    while (this.q.size > MAX_QUANT) {
      const [k, e] = this.q.entries().next().value as [string, QEntry];
      e.gpu.forEach((h) => gl?.deleteRects(h));
      this.q.delete(k);
    }
    while (this.r.size > MAX_RAW) {
      const [k, e] = this.r.entries().next().value as [string, REntry];
      e.gpu.forEach((h) => {
        gl?.deletePoints(h.pts);
        gl?.deletePoints(h.nulls);
      });
      this.r.delete(k);
    }
  }

  // ------------------------------------------------------------ GPU buffers
  rowsHandle(e: QEntry, color: RGB): RectHandle | null {
    const gl = this.gl();
    if (!gl || !e.tile) return null;
    let h = e.gpu.get("__rows");
    if (h) return h;
    const t = e.tile;
    const b = new RectBuilder();
    const w = t.bin_ms;
    for (let i = 0; i < t.bins; i++) {
      const n = t.count[i];
      if (n > 0) b.push(i * w, (i + 1) * w, 0, n, color, 0.55, 0);
    }
    h = gl.rects(b.build());
    e.gpu.set("__rows", h);
    return h;
  }

  columnHandle(e: QEntry, col: ColumnInfo, color: RGB): RectHandle | null {
    const gl = this.gl();
    if (!gl || !e.tile) return null;
    let h = e.gpu.get(col.name);
    if (h) return h;
    const t = e.tile;
    const c = t.columns[col.name];
    if (!c) return null;
    const b = new RectBuilder();
    const w = t.bin_ms;
    const f = c.fields;
    const light: RGB = [Math.min(1, color[0] * 0.6 + 0.45), Math.min(1, color[1] * 0.6 + 0.45), Math.min(1, color[2] * 0.6 + 0.45)];
    // value-bin edges in data units (the shader applies the signed log again for log columns)
    const dr = t.density?.range[col.name];
    const dens =
      dr && t.density.bins > 0 && f.h0
        ? {
            k: t.density.bins,
            edges: Array.from({ length: t.density.bins + 1 }, (_, j) => {
              const e = dr[0] + ((dr[1] - dr[0]) * j) / t.density.bins;
              return col.log ? Math.sign(e) * Math.expm1(Math.abs(e)) : e;
            }),
          }
        : null;
    for (let i = 0; i < t.bins; i++) {
      const rows = t.count[i];
      if (rows <= 0) continue;
      const x0 = i * w;
      const x1 = x0 + w;
      const n = f.n[i];
      if (c.kind === "numeric" && n > 0 && dens) {
        // density: how many rows sit at each height, the zoomed-out view of what the dots show
        let max = 0;
        for (let j = 0; j < dens.k; j++) max = Math.max(max, f[`h${j}`][i]);
        if (max > 0) {
          for (let j = 0; j < dens.k; j++) {
            const cnt = f[`h${j}`][i];
            if (cnt > 0) b.push(x0, x1, dens.edges[j], dens.edges[j + 1], color, 0.06 + 0.62 * Math.sqrt(cnt / max), 0);
          }
        }
        b.push(x0, x1, f.q2[i], 1.25, light, 0.9, 3);
      } else if (c.kind === "numeric" && n > 0) {
        b.push(x0, x1, f.q0[i], f.q4[i], color, 0.22, 0);
        b.push(x0, x1, f.q1[i], f.q3[i], color, 0.5, 0);
        b.push(x0, x1, f.q2[i], 1.5, light, 0.95, 3);
      } else if (c.kind === "boolean" && n > 0) {
        b.push(x0, x1, 0, f.rate[i], color, 0.6, 1); // share true, 0–100 %: an area, not a value line
      } else if (c.kind === "categorical" && n > 0) {
        let cum = 0;
        const k = col.categories.length;
        for (let j = 0; j <= k; j++) {
          const s = f[`s${j}`][i];
          if (s > 0) {
            b.push(x0, x1, cum, cum + s, CAT_PALETTE[j === k ? 9 : Math.min(j, 8)], 0.9, 1);
            cum += s;
          }
        }
      }
      const nullFrac = rows > 0 ? (rows - n) / rows : 0;
      if (nullFrac > 0.0005) b.push(x0, x1, 0, 3, NULL_RED, 0.3 + 0.7 * nullFrac, 2);
    }
    h = gl.rects(b.build());
    e.gpu.set(col.name, h);
    return h;
  }

  pointHandles(e: REntry, col: ColumnInfo): { pts: PointHandle; nulls: PointHandle } | null {
    const gl = this.gl();
    if (!gl || !e.raw || e.raw.tooMany) return null;
    let h = e.gpu.get(col.name);
    if (h) return h;
    const ys = e.raw.columns[col.name];
    if (!ys) return null;
    const x = e.raw.x;
    let nv = 0;
    for (let i = 0; i < ys.length; i++) if (!Number.isNaN(ys[i])) nv++;
    const px = new Float32Array(nv);
    const py = new Float32Array(nv);
    const nx = new Float32Array(ys.length - nv);
    let a = 0;
    let z = 0;
    for (let i = 0; i < ys.length; i++) {
      if (Number.isNaN(ys[i])) nx[z++] = x[i] - e.origin;
      else {
        px[a] = x[i] - e.origin;
        py[a++] = ys[i];
      }
    }
    h = { pts: gl.points(px, py), nulls: gl.points(nx, new Float32Array(nx.length)) };
    e.gpu.set(col.name, h);
    return h;
  }
}
