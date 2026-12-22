// Small helpers for the zoomable canvas pages: size tracking with device pixels, the wheel, and a 2D camera.

import { useEffect, useRef, useState, type RefObject } from "react";

/** The CSS size of an element, kept current. */
export function useSize(el: HTMLElement | null): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [el]);
  return size;
}

/**
 * The wheel, the same on every canvas page: Ctrl (or Cmd) + scroll, which is also how browsers report a pinch, zooms
 * at the pointer; plain scroll moves, and Shift+scroll moves sideways. `zoom` gets the factor (> 1 is closer) and the
 * pointer in canvas px, `move` the distance in px.
 */
export function useWheel(cv: RefObject<HTMLCanvasElement | null>, zoom: (f: number, px: number, py: number) => void, move: (dx: number, dy: number) => void) {
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1; // lines, pages or px
      if (e.ctrlKey || e.metaKey) {
        const r = c.getBoundingClientRect();
        zoom(Math.exp(-e.deltaY * k * 0.003), e.clientX - r.left, e.clientY - r.top);
      } else if (e.shiftKey) move((e.deltaY || e.deltaX) * k, 0);
      else move(e.deltaX * k, e.deltaY * k);
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }); // every render: the callbacks close over the page's current state
}

/**
 * The keys, the same on every canvas page: + and − zoom, 0 shows everything, the arrows pan. `pan` gets the direction
 * (−1, 0 or 1 on each axis). Not while typing in a field, nor while a dialog is open.
 */
export function useViewKeys(keys: { zoom: (f: number) => void; home: () => void; pan: (dx: number, dy: number) => void }) {
  const ref = useRef(keys);
  ref.current = keys;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || el.closest?.("input, select, textarea, [contenteditable]") || document.querySelector(".modal-back")) return;
      const k = ref.current;
      if (e.key === "+" || e.key === "=") k.zoom(1.6);
      else if (e.key === "-") k.zoom(1 / 1.6);
      else if (e.key === "0") k.home();
      else {
        const a = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key];
        if (!a) return;
        e.preventDefault();
        k.pan(a[0], a[1]);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
}

/** Size a canvas for the device's pixel ratio and return its 2D context, scaled so that 1 unit = 1 CSS px. */
export function prepare(cv: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
  }
  const ctx = cv.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

/** The text, cut to a width. */
export function cutText(ctx: CanvasRenderingContext2D, text: string, w: number): string {
  if (ctx.measureText(text).width <= w) return text;
  let t = text;
  while (t && ctx.measureText(`${t}…`).width > w) t = t.slice(0, -1);
  return `${t}…`;
}

/** World → screen: x' = (x − cx)·s + w/2. */
export interface Camera {
  cx: number;
  cy: number;
  s: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const fit = (b: Box, w: number, h: number, fill = 0.92): Camera => ({
  cx: b.x + b.w / 2,
  cy: b.y + b.h / 2,
  s: Math.min(w / Math.max(b.w, 1e-9), h / Math.max(b.h, 1e-9)) * fill,
});

/** Zoom by factor f keeping the world point under (px, py) in place. */
export function zoomAt(c: Camera, px: number, py: number, f: number, w: number, h: number, sMin: number, sMax: number): Camera {
  const s = Math.min(sMax, Math.max(sMin, c.s * f));
  const wx = c.cx + (px - w / 2) / c.s;
  const wy = c.cy + (py - h / 2) / c.s;
  return { s, cx: wx - (px - w / 2) / s, cy: wy - (py - h / 2) / s };
}

/** Animate the camera from a to b (log-space zoom), calling set each frame. */
export function fly(a: Camera, b: Camera, set: (c: Camera) => void, ms = 320): () => void {
  const t0 = performance.now();
  let raf = 0;
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    const s = Math.exp(Math.log(a.s) + (Math.log(b.s) - Math.log(a.s)) * e);
    set({ s, cx: a.cx + (b.cx - a.cx) * e, cy: a.cy + (b.cy - a.cy) * e });
    if (k < 1) raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}

/**
 * Keep the content box b in view: along an axis where it is smaller than the view rect it stays centred there
 * (it can't be dragged about), and where it is larger its edges can't come inside the view's edges, so there is
 * never empty space beside it. `view` is in screen px (the part of the w × h canvas the content should fill).
 */
export function clampCam(c: Camera, b: Box, view: Box, w: number, h: number): Camera {
  const axis = (cx: number, lo: number, len: number, vlo: number, vlen: number, full: number) => {
    if (len * c.s <= vlen) return lo + len / 2 - (vlo + vlen / 2 - full / 2) / c.s;
    const min = lo + (full / 2 - vlo) / c.s;
    const max = lo + len + (full / 2 - vlo - vlen) / c.s;
    return Math.min(max, Math.max(min, cx));
  };
  return { s: c.s, cx: axis(c.cx, b.x, b.w, view.x, view.w, w), cy: axis(c.cy, b.y, b.h, view.y, view.h, h) };
}
