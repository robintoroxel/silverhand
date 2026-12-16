// Ticks for the scan's findings, shared by the timeline axis and the detail view's score plots: one size,
// coloured by status. One lifecycle: open (flagged by the scan, nobody has looked) → proposed (a person
// recorded an anomaly over it) → confirmed → deployed; or dismissed (a person judged it ordinary) or rejected
// (a recorded anomaly turned down). Once an anomaly is recorded over a finding, the tick takes its status.

import type { Anomaly, Finding } from "../api";
import { fmtTime } from "../format";

export const TICK_H = 10;
export const TICK_GAP = 14;

export const STATUS_COLORS: Record<string, string> = {
  open: "#9887ef",
  dismissed: "#4d525c",
  proposed: "#e0b341",
  confirmed: "#5aa2f0",
  deployed: "#43c07a",
  rejected: "#4d525c", // shown as dismissed: a person judged it not an anomaly
};

export type FindingStatus = "open" | "dismissed" | "proposed" | "confirmed" | "deployed" | "rejected";

export const statusColor = (s: FindingStatus) => STATUS_COLORS[s];

export const STATUS_LABEL: Record<FindingStatus, string> = {
  open: "open",
  dismissed: "dismissed",
  proposed: "proposed",
  confirmed: "confirmed",
  deployed: "deployed",
  rejected: "dismissed", // a recorded anomaly rejected after review: one status with dismissed findings on screen
};

/** The status the list filters and counts by: a rejected anomaly is shown as dismissed. */
export const shownStatus = (s: FindingStatus): FindingStatus => (s === "rejected" ? "dismissed" : s);

const ms = (s: string | null | undefined, fallback: number) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : fallback);

/** An anomaly on rows whose time is empty (the "No date" tile): it is at no time, not at all times. */
export const isUndated = (a: Anomaly) => !a.predicate.time && !!a.predicate.where?.some((w) => w.op === "is_null");

/** The recorded anomaly a finding has become: the one a person attached it to, else same table and
 * overlapping time, most overlap wins. A rejected anomaly only claims findings attached to it: rejecting
 * decides about that predicate, not about whatever else the scan flagged nearby. */
export function linkedAnomaly(f: Finding, anomalies: Anomaly[]): Anomaly | null {
  if (f.anomaly_id) {
    const a = anomalies.find((x) => x.anomaly_id === f.anomaly_id);
    if (a) return a;
  }
  let best: Anomaly | null = null;
  let bestOv = 0;
  for (const a of anomalies) {
    if (a.table_name !== f.table || a.status === "rejected" || isUndated(a)) continue;
    const s = ms(a.predicate.time?.start, -Infinity);
    const e = ms(a.predicate.time?.end, Infinity);
    const ov = Math.min(e, f.end) - Math.max(s, f.start);
    if (ov > bestOv) {
      best = a;
      bestOv = ov;
    }
  }
  return best;
}

export function findingStatus(f: Finding, anomalies: Anomaly[]): FindingStatus {
  const a = linkedAnomaly(f, anomalies);
  if (a) return a.status as FindingStatus;
  return f.dismissed ? "dismissed" : "open";
}

/** What the ticks draw: a finding with its status resolved. */
export type Mark = { f: Finding; status: FindingStatus; color: string };

export const toMarks = (fs: Finding[], anomalies: Anomaly[]): Mark[] =>
  fs.map((f) => {
    const status = findingStatus(f, anomalies);
    return { f, status, color: statusColor(status) };
  });

export type Tick = { x: number; m: Mark; more: number };

/** Ticks within [-2, W+2], most severe first; a tick within TICK_GAP px of a kept one is folded into it
 * (counted in `more`), so a zoomed-out view shows only the main findings. */
export function declutter(marks: Mark[], xOf: (t: number) => number, W: number): Tick[] {
  const all = marks.map((m) => ({ m, x: xOf(m.f.start) })).filter((k) => k.x >= -2 && k.x <= W + 2);
  all.sort((p, q) => q.m.f.severity - p.m.f.severity);
  const kept: Tick[] = [];
  for (const k of all) {
    const near = kept.find((t) => Math.abs(t.x - k.x) < TICK_GAP);
    if (near) near.more++;
    else kept.push({ ...k, more: 0 });
  }
  return kept;
}

export const fmtSeverity = (v: number) => `×${v >= 100 ? Math.round(v).toLocaleString("en-US") : v >= 10 ? v.toFixed(0) : v.toFixed(1)}`;

export function describe(k: Tick): string {
  const f = k.m.f;
  return (
    `${f.table} · ${f.test_label} ${fmtSeverity(f.severity)} — ${STATUS_LABEL[k.m.status]}\n${f.text}\n${fmtTime(f.start)} → ${fmtTime(f.end)}` +
    (k.more ? `\n+${k.more} more nearby (zoom in to separate)` : "")
  );
}
