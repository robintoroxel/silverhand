// A scrollbar for the canvas pages, which scroll by redrawing: shows how much is out of view, and can be dragged.

import { useRef } from "react";

const MIN_THUMB = 28; // px

interface Props {
  /** Height of everything, of the part in view, and how far that part is from the top: in one unit of the caller's. */
  total: number;
  shown: number;
  pos: number;
  top: number; // px of the track from the canvas's top
  height: number; // px of the track
  onScroll: (pos: number) => void;
}

export function Scrollbar({ total, shown, pos, top, height, onScroll }: Props) {
  const grab = useRef<number | null>(null); // where in the thumb it is held, px
  if (height <= 0 || total <= shown * 1.005) return null;
  const thumb = Math.min(height, Math.max(MIN_THUMB, (shown / total) * height));
  const free = Math.max(1, height - thumb);
  const at = Math.max(0, Math.min(1, pos / (total - shown))) * free;
  const to = (y: number) => onScroll((Math.max(0, Math.min(free, y)) / free) * (total - shown));
  return (
    <div
      className="scrollbar"
      style={{ top, height }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
        const held = y >= at && y <= at + thumb;
        grab.current = held ? y - at : thumb / 2; // beside the thumb: bring it there
        if (!held) to(y - thumb / 2);
      }}
      onPointerMove={(e) => {
        if (grab.current !== null) to(e.clientY - e.currentTarget.getBoundingClientRect().top - grab.current);
      }}
      onPointerUp={() => (grab.current = null)}
      onPointerCancel={() => (grab.current = null)}
    >
      <div style={{ top: at, height: thumb }} />
    </div>
  );
}
