// What a GitHub mark stands for, read before leaving for GitHub: a small card at the mark with each proposal's
// status, place and rule, and the links that open the issue or its rule's pull request in a new tab.

import { useEffect, useRef } from "react";
import { STATUS_COLOR, statusText, type Mark, type ProposalInfo } from "./proposals";
import { fmtWin } from "./SelectionPanel";

/** where a card opens: the mark, and the point clicked (viewport px) */
export interface Card {
  m: Mark;
  x: number;
  y: number;
}

/** the time a proposal covers, in the reporting time zone as on the pages */
function when(p: ProposalInfo, tz: string): string {
  const at = (ms: number) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
  if (p.start == null && p.end == null) return "no time window";
  if (p.end == null) return `from ${at(p.start!)} on`;
  if (p.start == null) return `until ${at(p.end)}`;
  if (p.end - p.start <= 1000) return `exactly ${at(p.start)}`;
  return fmtWin([p.start, p.end], tz);
}

const pullText = (p: NonNullable<ProposalInfo["pull"]>) => (p.merged ? "merged" : p.state === "open" ? (p.draft ? "draft" : "open") : "closed");

export function MarkCard({ card, tz, onClose }: { card: Card; tz: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", key);
    box.current?.querySelector<HTMLAnchorElement>("a.primary")?.focus();
    return () => window.removeEventListener("keydown", key);
  }, [card]);
  // beside the mark, inside the window
  const W = 340;
  const left = Math.max(8, Math.min(card.x + 14, window.innerWidth - W - 8));
  const top = Math.max(8, Math.min(card.y + 14, window.innerHeight - 60 - 150 * Math.min(card.m.p.length, 3)));
  return (
    <div className="mark-card-back" onPointerDown={onClose}>
      <div ref={box} className="mark-card" style={{ left, top, width: W }} onPointerDown={(e) => e.stopPropagation()} role="dialog" aria-label="Proposals on GitHub">
        {card.m.p.map((p) => (
          <section key={p.number}>
            <div className="mark-card-status">
              <span className="dot" style={{ background: STATUS_COLOR[p.status] }} /> {statusText(p)} · issue #{p.number}
            </div>
            <div className="mark-card-title">{p.title}</div>
            <dl>
              <dt>table</dt>
              <dd className="mono">
                {p.table}
                {p.columns.length ? ` · ${p.columns.join(", ")}` : ""}
              </dd>
              {p.symptom ? (
                <>
                  <dt>looks like</dt>
                  <dd>{p.symptom}</dd>
                </>
              ) : null}
              <dt>rows</dt>
              <dd>{when(p, tz)}</dd>
              {p.scope ? (
                <>
                  <dt>scope</dt>
                  <dd>{p.scope === "standing" ? "standing: every load" : "one-off: this incident"}</dd>
                </>
              ) : null}
              <dt>rule</dt>
              <dd>{p.rule_id ? <span className="mono">{p.rule_id}</span> : "none yet"}{p.pull ? ` · pull request #${p.pull.number} ${pullText(p.pull)}` : ""}</dd>
              <dt>filed</dt>
              <dd>{p.created_at.slice(0, 10)}</dd>
            </dl>
            <div className="mark-card-actions">
              <a className="button primary" href={p.url} target="_blank" rel="noopener noreferrer" onClick={onClose}>
                Open issue ↗
              </a>
              {p.pull ? (
                <a className="button" href={p.pull.url} target="_blank" rel="noopener noreferrer" onClick={onClose}>
                  Open rule PR ↗
                </a>
              ) : null}
            </div>
          </section>
        ))}
        <div className="mark-card-foot muted small">
          Opens github.com in a new tab · <button className="link" onClick={onClose}>Close</button> (Esc)
        </div>
      </div>
    </div>
  );
}
