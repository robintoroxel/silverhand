// What differs between the copies, one line per kind of duplicate at one scale. The largest kind coils up where it
// dwarfs the others, so that those stay visible; kinds of similar size are plain bars. A click on one keeps to it.

import { useId, useMemo } from "react";
import { coils, LINE, ruler, spiral, WIDTH } from "./kindsSpiral";

export interface Kind {
  id: string;
  n: number;
  /** the columns that differ; null: the kinds that are not named */
  columns: string[] | null;
}

const COLOURS = ["var(--accent)", "var(--blue)", "#b79bf2", "#4fc98a", "#9299a8"];
const num = (n: number) => n.toLocaleString("en-US");
const LETTER = 7.7; // the usual width of one in a label

/** What differs, in at most `fits` letters where that is possible. */
function short(c: string[] | null, fits: number): string {
  if (!c) return "differ in other ways";
  if (!c.length) return "identical in every column";
  const all = `differ in ${c.join(", ")}`;
  if (all.length <= fits) return all;
  return c.length > 1 ? `${c.length} columns differ` : `${all.slice(0, fits - 1)}…`;
}
const full = (k: Kind) => `${num(k.n)} ${!k.columns ? "differ in other ways" : k.columns.length ? `differ in ${k.columns.join(", ")}` : "identical in every column"}`;

export function KindsSpiral({ kinds, picked, onPick }: { kinds: Kind[]; picked: string | null; onPick: (id: string | null) => void }) {
  const id = useId();
  const sizes = kinds.map((k) => k.n).join();
  // the kinds that are not named can be more than the last named one
  const order = useMemo(() => [...kinds].sort((a, b) => b.n - a.n), [kinds]);
  const s = useMemo(() => {
    const n = sizes.split(",").map(Number).sort((a, b) => b - a);
    return coils(n) ? spiral(n) : null;
  }, [sizes]);

  const kind = (i: number, body: React.ReactNode) => {
    const k = order[i];
    const toggle = () => onPick(picked === k.id ? null : k.id);
    return (
      <g
        key={k.id}
        className={picked !== null && picked !== k.id ? "kind off" : "kind"}
        role="button"
        tabIndex={0}
        aria-pressed={picked === k.id}
        aria-label={full(k)}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          toggle();
        }}
      >
        <title>{full(k)}</title>
        {body}
      </g>
    );
  };
  const colour = (i: number) => COLOURS[i % COLOURS.length];

  if (!s) {
    return (
      <svg className="dup-kinds" viewBox={`0 0 ${WIDTH} ${order.length * 58}`} role="group" aria-label="What differs between the copies">
        {order.map((k, i) =>
          kind(
            i,
            <>
              <rect y={i * 58} width={WIDTH} height={54} fill="transparent" />
              <text y={i * 58 + 22}>
                <tspan className="n" fill={colour(i)}>
                  {num(k.n)}
                </tspan>
                <tspan dx={8}>{short(k.columns, 36)}</tspan>
              </text>
              <rect className="line" y={i * 58 + 32} width={Math.max(2, (WIDTH * k.n) / order[0].n)} height={LINE} fill={colour(i)} />
            </>,
          ),
        )}
      </svg>
    );
  }

  const { cx, cy, r } = s.coil;
  const arc = r + 27;
  const rows = ruler(s.scale);
  const foot = s.height - 16;
  return (
    <svg className="dup-kinds" viewBox={`0 0 ${WIDTH} ${Math.ceil(s.height)}`} role="group" aria-label="What differs between the copies">
      <defs>
        <mask id={`${id}m`} maskUnits="userSpaceOnUse" x={0} y={0} width={WIDTH} height={s.height}>
          <path key={sizes} className="roll" d={s.coil.line} pathLength={1} strokeDasharray="1 1" fill="none" stroke="#fff" strokeWidth={20} strokeLinecap="square" />
        </mask>
        <path id={`${id}a`} d={`M${cx - arc},${cy}A${arc},${arc} 0 0 0 ${cx + arc},${cy}`} />
      </defs>
      {kind(
        0,
        <>
          <circle cx={cx} cy={cy} r={r + 8} fill="transparent" />
          <polygon className="line" mask={`url(#${id}m)`} points={s.coil.outline} fill={colour(0)} />
          <text className="n" x={cx} y={cy + 6} textAnchor="middle" style={{ fontSize: Math.min(17, 88 / num(order[0].n).length) }}>
            {num(order[0].n)}
          </text>
          <text>
            <textPath href={`#${id}a`} startOffset="50%" textAnchor="middle">
              {short(order[0].columns, 32)}
            </textPath>
          </text>
        </>,
      )}
      {s.small.map(({ outline, label: l }, i) =>
        kind(
          i + 1,
          <>
            <rect x={l.end ? 14 : l.x - 6} y={l.y - 22} width={190} height={43} fill="transparent" />
            {l.leader ? <path className="leader" d={`M${l.leader[0]}L${l.leader[1]}`} /> : null}
            <polygon className="line" points={outline} fill={colour(i + 1)} />
            <text textAnchor={l.end ? "end" : "start"}>
              <tspan className="n" x={l.x} y={l.y - 3} fill={colour(i + 1)}>
                {num(order[i + 1].n)}
              </tspan>
              <tspan x={l.x} y={l.y + 15}>
                {short(order[i + 1].columns, Math.floor((l.end ? l.x - 10 : WIDTH - l.x) / LETTER))}
              </tspan>
            </text>
          </>,
        ),
      )}
      <path className="ruler" d={`M1,${foot - 5}v10M1,${foot}h${rows * s.scale}m0,-5v10`} />
      <text x={11 + rows * s.scale} y={foot + 5}>
        {rows === 1 ? "1 row" : `${num(rows)} rows`}
      </text>
    </svg>
  );
}
