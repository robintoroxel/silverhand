// Related findings, as measured evidence rather than conclusions: which rows two findings share, and what each
// one's number is over its window once the other's rows are left out, next to its earlier weeks. Nothing here
// says "cause", "root" or "incident": shares add up to one, a common outside cause moves several things at once,
// and which of two findings "explains" the other is often symmetric. A person reads the evidence and groups
// (by attaching findings to one recorded anomaly).

import type { Relation, Without } from "../api";
import { fmtNum } from "../format";
import { fmtSeverity, STATUS_LABEL, type Mark } from "../eda/findingTicks";
import { fmtLocal } from "../eda/Timeline";

type F = Mark["f"];

const fmtW = (unit: Without["unit"], v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  if (unit === "rows") return Math.round(v).toLocaleString("en-US");
  if (unit === "share") {
    const p = v * 100;
    return p === 0 ? "0%" : Math.abs(p) >= 10 ? `${p.toFixed(0)}%` : Math.abs(p) >= 1 ? `${p.toFixed(1)}%` : `${Number(p.toPrecision(2))}%`;
  }
  return fmtNum(v);
};

const inRange = (w: Without, v: number | null) => v !== null && w.lo !== null && w.hi !== null && v >= w.lo && v <= w.hi;

/** What leaving the rows out does, in words that only restate the numbers. */
export function withoutVerdict(w: Without): { text: string; moved: boolean } {
  if (!w.n_without) return { text: "nothing of its window is left without those rows", moved: true };
  const before = inRange(w, w.value);
  const after = inRange(w, w.without);
  if (!before && after) return { text: "back within its earlier weeks' range", moved: true };
  if (!before && !after) return { text: "still outside its earlier weeks' range", moved: false };
  return { text: after ? "within its earlier weeks' range either way" : "outside its earlier weeks' range only without them", moved: false };
}

/** A relation with something measured that ties the two (shared rows, or leaving rows out changes the verdict). */
export function isStrong(r: Relation): boolean {
  if (r.rows && r.rows.shared > 0) return true;
  return [r.other_without_this, r.this_without_other].some((w) => w && withoutVerdict(w).moved);
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(a === b ? 0 : 1)}%` : "–");

function WithoutLine({ who, w }: { who: string; w: Without }) {
  const v = withoutVerdict(w);
  return (
    <div className="rel-ev">
      {who}: {fmtW(w.unit, w.value)} → <b>{w.n_without ? fmtW(w.unit, w.without) : "–"}</b>{" "}
      <span className="muted">
        (earlier weeks {fmtW(w.unit, w.lo)} … {fmtW(w.unit, w.hi)})
      </span>{" "}
      · <span className={v.moved ? "rel-moved" : "muted"}>{v.text}</span>
    </div>
  );
}

interface Props {
  f: F;
  tz: string;
  relations: Relation[] | null;
  marks: Mark[];
  onPick: (f: F) => void;
  checked: Set<string>;
  setChecked: (s: Set<string>) => void;
}

export function RelatedFindings({ f, tz, relations, marks, onPick, checked, setChecked }: Props) {
  const byId = new Map(marks.map((m) => [m.f.id, m]));
  const rels = (relations ?? []).filter((r) => byId.has(r.id));
  rels.sort((a, b) => Number(isStrong(b)) - Number(isStrong(a)));
  const overlapping = (m: Mark) => m.f.id !== f.id && m.f.start < f.end && m.f.end > f.start;
  const otherTables = marks.filter((m) => overlapping(m) && m.f.table !== f.table && m.status !== "dismissed").sort((a, b) => b.f.severity - a.f.severity);
  const recurring = marks
    .filter((m) => m.f.id !== f.id && m.f.table === f.table && m.f.test === f.test && m.f.column === f.column && !overlapping(m))
    .sort((a, b) => a.f.start - b.f.start);
  const toggle = (id: string) => {
    const s = new Set(checked);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    setChecked(s);
  };
  const Head = ({ m }: { m: Mark }) => (
    <span className="rel-head">
      <input type="checkbox" checked={checked.has(m.f.id)} onChange={() => toggle(m.f.id)} title="Attach this one too when attaching to an anomaly" />
      <i className="status-dot" style={{ background: m.color }} title={STATUS_LABEL[m.status]} />
      <button className="link" onClick={() => onPick(m.f)} title={`Open it\n${m.f.text}`}>
        {m.f.test_label}
        {m.f.column ? ` · ${m.f.column}` : ""}
        {m.f.entities ? ` · ${m.f.entities.length === 1 ? m.f.entities[0] : `${m.f.entities.length} ${m.f.entity_column}`}` : ""} {fmtSeverity(m.f.severity)}
      </button>
      <span className="muted small">
        {m.f.table !== f.table ? `${m.f.table} · ` : ""}
        {fmtLocal(m.f.start, tz, m.f.grain)}
      </span>
    </span>
  );

  return (
    <div className="fd-related">
      <div className="section-head">
        <h4>
          Related findings <span className="muted small">measured, not interpreted</span>
        </h4>
      </div>
      <p className="muted small fd-note">
        Shared rows, and each number without the other's rows. Whether they are one thing is your call: tick the ones to attach together.
      </p>
      {relations === null ? <p className="muted small">Measuring…</p> : null}
      {relations !== null && rels.length === 0 && otherTables.length === 0 && recurring.length === 0 ? <p className="muted small">No other finding on this table overlaps it in time.</p> : null}
      {rels.map((r) => {
        const m = byId.get(r.id) as Mark;
        const strong = isStrong(r);
        return (
          <div key={r.id} className={`rel${strong ? "" : " faint"}`}>
            <Head m={m} />
            {r.rows ? (
              r.rows.shared > 0 ? (
                <div className="rel-ev">
                  flags <b>{r.rows.shared.toLocaleString()}</b> of the same rows: {pct(r.rows.shared, r.rows.this)} of this finding's {r.rows.this.toLocaleString()},{" "}
                  {pct(r.rows.shared, r.rows.other)} of its {r.rows.other.toLocaleString()}
                </div>
              ) : (
                <div className="rel-ev muted">flags none of the same rows</div>
              )
            ) : null}
            {r.other_without_this ? <WithoutLine who="its number without this finding's rows" w={r.other_without_this} /> : null}
            {r.this_without_other ? <WithoutLine who="this finding's number without its rows" w={r.this_without_other} /> : null}
            {!r.rows && !r.other_without_this && !r.this_without_other ? (
              <div className="rel-ev muted">overlaps in time; neither singles out rows to compare (level, spread or a drop)</div>
            ) : null}
          </div>
        );
      })}
      {otherTables.length ? (
        <>
          <h5>Same time, other tables</h5>
          {otherTables.slice(0, 8).map((m) => (
            <div key={m.f.id} className="rel faint">
              <Head m={m} />
              <div className="rel-ev muted">overlaps in time only: different tables share no rows</div>
            </div>
          ))}
        </>
      ) : null}
      {recurring.length ? (
        <>
          <h5>
            Same test and column at other times <span className="muted small">{recurring.length}</span>
          </h5>
          {recurring.slice(0, 8).map((m) => (
            <div key={m.f.id} className="rel faint">
              <Head m={m} />
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}
