// Proposals filed as GitHub issues (GET /api/proposals), and the GitHub mark that shows them on the diagrams.
// A mark sits on the cells a proposal's time window covers, in its status colour; clicking it opens the issue.

import { useEffect, useState } from "react";
import { api, type ProposalInfo } from "../api";

export type { ProposalInfo };

/** fired after Flag for review files one, so every page fetches the list again */
export const PROPOSALS_CHANGED = "silverhand:proposals";

export const STATUS_COLOR: Record<ProposalInfo["status"], string> = {
  proposed: "#e6edf3",
  "in-review": "#f2c14e",
  deployed: "#3fb950",
  dismissed: "#6e7681",
  closed: "#8b949e",
};

export const STATUS_TEXT: Record<ProposalInfo["status"], string> = {
  proposed: "flagged",
  "in-review": "rule in review",
  deployed: "rule deployed",
  dismissed: "not an anomaly",
  closed: "closed",
};

const TRIAGE_TEXT: Record<NonNullable<ProposalInfo["triage"]>, string> = {
  "needs-triage": "needs triage",
  confirmed: "confirmed",
  expected: "expected",
  duplicate: "duplicate",
  unclear: "unclear",
};

/** where it stands, with the verdict while its issue is open: "flagged · needs triage" */
export const statusText = (p: ProposalInfo) =>
  p.triage && (p.status === "proposed" || p.status === "in-review") ? `${STATUS_TEXT[p.status]} · ${TRIAGE_TEXT[p.triage]}` : STATUS_TEXT[p.status];

/** the proposals drawn on the diagrams: not the ones judged ordinary or closed without a rule */
export const shown = (p: ProposalInfo) => p.status === "proposed" || p.status === "in-review" || p.status === "deployed";

export function useProposals(): { repo: string | null; list: ProposalInfo[] } {
  const [state, setState] = useState<{ repo: string | null; list: ProposalInfo[] }>({ repo: null, list: [] });
  useEffect(() => {
    let live = true;
    const load = (fresh = false) =>
      api.proposals(fresh).then(
        (r) => live && setState({ repo: r.repo, list: r.proposals }),
        () => undefined, // GitHub unreachable: keep what was shown
      );
    load();
    const again = () => load(true);
    // back from GitHub (an issue closed, a rule merged): ask again at once, past the server's last listing
    let asked = 0;
    const back = () => {
      if (document.visibilityState !== "visible" || Date.now() - asked < 2000) return; // focus and visibility come together
      asked = Date.now();
      load(true);
    };
    window.addEventListener(PROPOSALS_CHANGED, again);
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    const every = window.setInterval(() => load(), 60_000);
    return () => {
      live = false;
      window.removeEventListener(PROPOSALS_CHANGED, again);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      window.clearInterval(every);
    };
  }, []);
  return state;
}

/** A proposal's time window, ms: open ends reach as far as the data. Null when it has no time. */
export function winOf(p: ProposalInfo): [number, number] | null {
  if (p.start == null && p.end == null) return null;
  return [p.start ?? -Infinity, p.end ?? Infinity];
}

export const overlaps = (w: [number, number], a: number, b: number) => w[0] < b && w[1] > a;

// GitHub's mark (Octicons mark-github, 16 × 16, MIT licensed)
const MARK = new Path2D(
  "M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z",
);

const ORDER: ProposalInfo["status"][] = ["deployed", "in-review", "proposed", "closed", "dismissed"];

/** A mark drawn on a diagram, for hit testing: its centre and radius in px. */
export interface Mark {
  x: number;
  y: number;
  r: number;
  p: ProposalInfo[];
}

/**
 * The GitHub mark centred at (x, y), `size` px across, in the colour of the most advanced status among `ps`; a
 * small count beside it when several proposals share the place. Returns the mark for hit testing.
 */
export function drawMark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, ps: ProposalInfo[]): Mark {
  const top = ORDER.find((s) => ps.some((p) => p.status === s)) ?? "proposed";
  const r = size / 2;
  ctx.save();
  // a dark disc behind it, so that it reads on white spikes as on dark cells
  ctx.fillStyle = "rgba(7,8,12,0.85)";
  ctx.beginPath();
  ctx.arc(x, y, r + Math.max(1.5, size * 0.12), 0, Math.PI * 2);
  ctx.fill();
  ctx.translate(x - r, y - r);
  ctx.scale(size / 16, size / 16);
  ctx.fillStyle = STATUS_COLOR[top];
  ctx.fill(MARK);
  ctx.restore();
  if (ps.length > 1 && size >= 10) {
    ctx.save();
    ctx.font = `600 ${Math.max(9, Math.round(size * 0.6))}px system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const t = String(ps.length);
    const tx = x + r + 3;
    ctx.fillStyle = "rgba(7,8,12,0.85)";
    ctx.fillRect(tx - 1.5, y - size * 0.4, ctx.measureText(t).width + 3, size * 0.8);
    ctx.fillStyle = STATUS_COLOR[top];
    ctx.fillText(t, tx, y + 0.5);
    ctx.restore();
  }
  return { x, y, r: r + 2, p: ps };
}

export function hitMark(marks: Mark[], px: number, py: number): Mark | null {
  for (let i = marks.length - 1; i >= 0; i--) {
    const m = marks[i];
    if ((px - m.x) ** 2 + (py - m.y) ** 2 <= m.r ** 2) return m;
  }
  return null;
}

/** The text shown over a mark. */
export const markTitle = (m: Mark) => m.p.map((p) => `#${p.number} ${p.title} (${statusText(p)})`).join("\n") + "\nClick for details";
