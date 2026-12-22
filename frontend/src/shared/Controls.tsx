// The list of what the mouse and the keys do, in every page's side panel: each page lists only what it has.
import type { ReactNode } from "react";

export function Controls({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="ctl-list">
      {items.map(([k, v], i) => (
        <div key={i} className="ctl-row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What every canvas page does the same way. */
export const CTL_SELECT: [ReactNode, ReactNode][] = [
  ["Ctrl+click", "extend the selection to a cell"],
  ["Ctrl+drag", "select a span"],
  ["Click a GitHub mark", "its proposals"],
];
