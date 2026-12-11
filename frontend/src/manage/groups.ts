// Automatic groups of scan findings, safe because they claim nothing but rows and time: findings on the same
// table whose windows match (start and end within one bin of the group's most severe finding) describe the
// same rows, so they are one table + time range. No causes, no chaining: a long finding that merely overlaps
// does not pull the others in (it is listed next to the group as overlapping), and nothing groups across
// tables. A person can take a finding out (kept across reruns, `solo`).

import type { Finding } from "../api";
import type { FindingStatus, Mark } from "../eda/findingTicks";

export interface Group {
  /** table~start~end: the window, stable across reruns on the same data */
  key: string;
  table: string;
  start: number;
  end: number;
  grain: Finding["grain"];
  /** most severe first; the first is the anchor the others matched */
  members: Mark[];
  status: Extract<FindingStatus, "open" | "dismissed">;
  severity: number;
}

const BIN: Record<Finding["grain"], number> = { hour: 3_600_000, day: 86_400_000 };

export const groupKey = (table: string, start: number, end: number) => `${table}~${Math.round(start)}~${Math.round(end)}`;

export function parseGroupKey(key: string): { table: string; start: number; end: number } | null {
  const m = /^(.*)~(-?\d+)~(-?\d+)$/.exec(key);
  return m ? { table: m[1], start: Number(m[2]), end: Number(m[3]) } : null;
}

/** Group the findings that are not under a recorded anomaly. Returns the groups (2+ members) and the rest. */
export function groupFindings(loose: Mark[]): { groups: Group[]; single: Mark[] } {
  const cands: Mark[][] = [];
  const single: Mark[] = [];
  for (const m of [...loose].sort((p, q) => q.f.severity - p.f.severity)) {
    if (m.f.solo) {
      single.push(m);
      continue;
    }
    const tol = BIN[m.f.grain] ?? BIN.hour;
    const c = cands.find(([a]) => a.f.table === m.f.table && a.f.grain === m.f.grain && Math.abs(a.f.start - m.f.start) <= tol && Math.abs(a.f.end - m.f.end) <= tol);
    if (c) c.push(m);
    else cands.push([m]);
  }
  const groups: Group[] = [];
  for (const ms of cands) {
    if (ms.length < 2) {
      single.push(ms[0]);
      continue;
    }
    const start = Math.min(...ms.map((m) => m.f.start));
    const end = Math.max(...ms.map((m) => m.f.end));
    groups.push({
      key: groupKey(ms[0].f.table, start, end),
      table: ms[0].f.table,
      start,
      end,
      grain: ms[0].f.grain,
      members: ms,
      status: ms.some((m) => m.status === "open") ? "open" : "dismissed",
      severity: ms[0].f.severity,
    });
  }
  return { groups, single };
}

/** Findings on the group's table that overlap its window without being in it (a long shift, a taken-out one). */
export const overlapping = (g: Group, marks: Mark[]) =>
  marks.filter((m) => m.f.table === g.table && m.f.start < g.end && m.f.end > g.start && !g.members.some((x) => x.f.id === m.f.id));

/** The group as a selection: its table and window (the time column and ISO strings of its members' predicates). */
export function groupPredicate(g: Group) {
  const first = g.members.reduce((a, b) => (b.f.start < a.f.start ? b : a));
  const last = g.members.reduce((a, b) => (b.f.end > a.f.end ? b : a));
  return { table: g.table, time: { column: first.f.predicate.time!.column, start: first.f.predicate.time!.start, end: last.f.predicate.time!.end } };
}
