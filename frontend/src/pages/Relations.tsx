// Relations: one rule between two columns at a time, that nearly every row follows, and the rows that break it.
// The rule is the headline and the head of the table: its two columns with the operator between them. Below it are
// example rows of one day; in those that break the rule the operator turns. After the dotted line stand other fields
// that set the breaking rows apart from the others of the same time: a clue to the cause, not proof of it.

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type Catalog, type Relation, type RelationField, type RelationRows, type TableInfo } from "../api";
import { dateFormat, isoNoZ } from "../format";
import { navigate, relationsHash } from "../links";
import { LoadingNote } from "../shared/LoadingNote";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { EARLIER } from "../shared/reference";
import { ViewBar } from "../shared/ViewBar";

const DAY = 86_400_000;
const FEW = 6; // rows shown at first …
const FEW_BAD = 4; // … of which at most this many break the rule, if there are others

const num = (n: number) => n.toLocaleString("en-US");
const count = (n: number, one: string) => `${num(n)} ${n === 1 ? one : `${one}s`}`;
const noon = (d: string) => new Date(`${d}T12:00:00Z`);
const day = (d: string, o: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" }) => dateFormat("en-GB", { timeZone: "UTC", ...o }).format(noon(d));
const daysFrom = (a: string, b: string) => Math.round((noon(b).getTime() - noon(a).getTime()) / DAY);

/** A share, never rounded to all or nothing where it is not. */
function share(p: number): string {
  if (p === 0 || p === 1) return `${p * 100}%`;
  if (p > 0.99) return ">99%";
  if (p < 0.001) return "<0.1%";
  return `${p < 0.1 ? (p * 100).toFixed(1) : Math.round(p * 100)}%`;
}

function lasting(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  if (m < 2880) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
  return `${num(Math.round(m / 1440))} days`;
}
const list = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);

/** How far off the breaking rows are, and whether they still come. */
function facts(r: Relation): string {
  if (!r.off || !r.last) return "";
  let off: string;
  if (r.kind === "order") {
    const o = r.off as { median: number; max: number; always: number[] | null };
    off = o.always ? `Always ${list([...new Set(o.always.map(lasting))])} too early.` : lasting(o.median) === lasting(o.max) ? `About ${lasting(o.max)} too early.` : `Usually about ${lasting(o.median)} too early, at most ${lasting(o.max)}.`;
  } else {
    const { kinds, top } = r.off as { kinds: number; top: { a: string; b: string; usual: string; share: number } };
    const what = `${top.b} instead of ${top.usual}, for ${r.a} ${top.a}`;
    off = kinds === 1 ? `Always ${what}.` : top.share >= 0.5 ? `Mostly ${what}.` : `${num(kinds)} different mix-ups, none of them stands out.`;
  }
  const end = r.buckets[r.buckets.length - 1];
  const ago = daysFrom(r.last, end);
  const when = ago <= (r.grain === "week" ? 7 : 2) ? "Still happening when the data ends." : `Last seen ${r.grain === "week" ? "in the week of " : ""}${day(r.last)}, ${num(ago)} days before the data ends.`;
  return `${off} ${when}`;
}

/** The rule as a sentence. */
const says = (r: Relation) => (r.kind === "order" ? `${r.a} is never after ${r.b}` : `Each ${r.a} has exactly one ${r.b}`);
const holds = (f: RelationField) => (f.op === "is_null" ? "empty" : f.op === "midnight" ? "at 00:00" : String(f.value));

/** Whether a cell holds what sets the breaking rows apart. */
function has(f: RelationField, v: unknown): boolean {
  if (f.op === "is_null") return v === null;
  if (f.op === "midnight") return typeof v === "string" && (v.length === 10 || /[ T]00:00(:00(\.0+)?)?$/.test(v));
  return v !== null && String(v) === String(f.value);
}

const TIME = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/;
/** A cell, a time short: the year is that of the day below the table, and the full value is in its title. */
function Cell({ v, time, byDay, mark }: { v: unknown; time: boolean; byDay: boolean; mark: RelationField | null }) {
  const on = !!mark && has(mark, v);
  if (v === null) return on ? <mark>empty</mark> : <span className="muted">empty</span>;
  const m = time ? TIME.exec(String(v)) : null;
  if (!m) return on ? <mark>{String(v)}</mark> : <>{String(v)}</>;
  const clock = byDay ? "" : (m[2] ?? "00:00");
  return (
    <>
      {day(m[1], { day: "numeric", month: "short" })}
      {clock ? <> {on ? <mark className="at">{clock}</mark> : clock}</> : null}
    </>
  );
}

const utc = (v: unknown) => Date.parse(`${String(v).replace(" ", "T")}${String(v).length === 10 ? "T00:00" : ""}Z`);

export function Relations({ catalog, table, rel, on }: {
  catalog: Catalog;
  /** only this table's rules; null: every table's */
  table: string | null;
  /** the rule shown; null: the first */
  rel: string | null;
  /** the bar shown, by its first day; null: the one with the most breaking rows */
  on: string | null;
}) {
  const [got, setGot] = useState<{ generation: number; relations: Relation[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.relations().then(
      (r) => {
        if (!live) return;
        setGot({ generation: catalog.generation, relations: r.relations });
        setErr(null);
      },
      (e) => live && setErr(String((e as Error).message ?? e)),
    );
    return () => {
      live = false;
    };
  }, [catalog.generation]);

  const all = useMemo(() => (got?.relations ?? []).filter((r) => !table || r.table === table), [got, table]);
  const at = Math.max(0, all.findIndex((r) => r.id === rel));
  const r = all[at] as Relation | undefined;
  const step = (by: number) => {
    if (all.length > 1) navigate(relationsHash({ table, rel: all[(at + by + all.length) % all.length].id }), true);
  };
  const [proposal, setProposal] = useState<Proposal | null>(null);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (proposal || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest?.("input, select, textarea, .modal")) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") step(e.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  return (
    <>
      <ViewBar
        tables={catalog.tables}
        table={table}
        allTables="every table"
        onTable={(x) => navigate(relationsHash({ table: x }), true)}
        segTable={null}
        splits={[]}
        split={null}
        seg={null}
        canSplit={false}
        onSeg={() => undefined}
        segments={false}
        against={EARLIER}
        tz="UTC"
        selWin={null}
        onRef={null}
      />
      <div className="rel">
        {err && !got ? (
          <p className="rel-err">Can't look for relations: {err}</p>
        ) : !got ? (
          <LoadingNote>Looking for relations between columns…</LoadingNote>
        ) : !r ? (
          <div className="rel-in">
            <h1>No rules found{table ? ` in ${table}` : ""}</h1>
            <p>No two columns {table ? "of it " : ""}have an order or a lookup that nearly every row follows.</p>
            {table ? <button onClick={() => navigate(relationsHash({}), true)}>Show every table</button> : null}
          </div>
        ) : (
          <div className="rel-in">
            <nav className="rel-nav" aria-label="Rules">
              <button onClick={() => step(-1)} disabled={all.length < 2} title="The rule before (←)">
                Previous
              </button>
              <span className="muted" aria-live="polite">
                {at + 1} of {all.length}
              </span>
              <button onClick={() => step(1)} disabled={all.length < 2} title="The next rule (→)">
                Next
              </button>
            </nav>
            <Rule
              key={`${got.generation} ${r.id}`}
              r={r}
              t={catalog.tables.find((t) => t.name === r.table)}
              on={on && r.buckets.includes(on) ? on : null}
              onDay={(d) => navigate(relationsHash({ table, rel: r.id, on: d }), true)}
              onPropose={setProposal}
            />
          </div>
        )}
      </div>
      {proposal ? (
        <ProposeDialog p={proposal} table={catalog.tables.find((t) => t.name === proposal.table)!} onCancel={() => setProposal(null)} onDone={() => setProposal(null)} />
      ) : null}
    </>
  );
}

function Rule({ r, t, on, onDay, onPropose }: { r: Relation; t: TableInfo | undefined; on: string | null; onDay: (d: string) => void; onPropose: (p: Proposal) => void }) {
  // the bar with the most breaking rows; without any, the one with the most rows
  const first = useMemo(() => {
    const by = r.broken ? r.breaks : r.counts;
    return r.buckets[by.reduce((a, n, i) => (n > by[a] ? i : a), 0)];
  }, [r]);
  const shown = on ?? first;
  const [got, setGot] = useState<{ on: string; r: RelationRows } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    setOpen(null);
    api.relationRows(r, shown, stop.signal).then(
      (x) => {
        setGot({ on: shown, r: x });
        setErr(null);
      },
      (e) => !stop.signal.aborted && setErr(String((e as Error).message ?? e)),
    );
    return () => stop.abort();
  }, [r, shown]);

  const extra = r.fields.filter((f) => f.column !== r.a && f.column !== r.b);
  const own = (c: string) => r.fields.find((f) => f.column === c) ?? null;
  const isTime = (c: string) => t?.columns.find((x) => x.name === c)?.kind === "timestamp";
  const cols = got?.r.columns ?? [];
  const rows = useMemo(() => {
    const xs = (got?.r.rows ?? []).map((x, i) => ({ ...x, i }));
    if (more) return xs;
    const good = xs.filter((x) => !x.bad);
    const bad = xs.filter((x) => x.bad).slice(0, Math.max(FEW_BAD, FEW - good.length));
    const keep = new Set([...bad, ...good.slice(0, FEW - bad.length)].map((x) => x.i));
    return xs.filter((x) => keep.has(x.i));
  }, [got, more]);
  const width = 3 + (extra.length ? extra.length + 1 : 0);

  const note = (x: RelationRows["rows"][number]): string | null => {
    if (!x.bad) return null;
    if (r.kind === "lookup") return `usually ${String(x.usual)}`;
    const [a, b] = [r.a, r.b].map((c) => utc(x.cells[cols.indexOf(c)]));
    const ms = r.by_day ? (Math.floor(a / DAY) - Math.floor(b / DAY)) * DAY : a - b;
    return Number.isFinite(ms) ? `${lasting(ms)} too early` : null;
  };

  const flag = () => {
    const s = r.scope;
    if (!s || !t) return;
    const broke = r.kind === "order" ? `${r.a} after ${r.b}` : `another ${r.b} for its ${r.a}`;
    const w = r.window;
    const share_ = r.fields.map((f) => `${f.column} ${f.op === "in" ? "= " : ""}${holds(f)} (${share(f.bad)} of them, ${share(f.others)} of the others)`);
    onPropose({
      table: r.table,
      predicate: {
        table: r.table,
        time: { column: t.x, start: isoNoZ(Math.floor(s.from / 1000) * 1000), end: isoNoZ(Math.floor(s.to / 1000) * 1000 + 1000) },
        ...(s.where.length ? { where: s.where } : {}),
      },
      title: `${r.table}: ${broke} in ${count(r.broken, "row")}`,
      description: [
        `${says(r)} in all but ${num(r.broken)} of ${count(r.rows, "row")}.`,
        facts(r),
        w ? `${share(w.share)} of them lie ${w.from === w.to ? `on ${day(w.from)}` : `between ${day(w.from)} and ${day(w.to)}`}.` : "",
        share_.length ? `What they share: ${share_.join("; ")}.` : "",
        `The rows recorded here are ${num(s.rows)}, of which ${num(s.broken)} break the rule.`,
      ]
        .filter(Boolean)
        .join(" "),
      columns: [r.a, r.b],
      snapshot: { source: "relations", rule: r.id, rows: r.rows, broken: r.broken, window: w, fields: r.fields },
      scope: w ? "one-off" : "standing",
      symptom: r.kind === "order" ? "dates-odd" : "columns-disagree",
    });
  };

  return (
    <>
      <div className="rel-head">
        <div>
          <h1>
            {r.kind === "order" ? (
              <>
                <b>{r.a}</b> is never after <b>{r.b}</b>
              </>
            ) : (
              <>
                Each <b>{r.a}</b> has exactly one <b>{r.b}</b>
              </>
            )}
          </h1>
          <p className={r.broken ? "rel-count" : "muted"}>
            {r.broken ? `${num(r.broken)} of ${count(r.rows, "row")} in ${r.table} ${r.broken === 1 ? "breaks" : "break"} it` : `Holds for all ${count(r.rows, "row")} in ${r.table}`}
          </p>
          {r.broken ? <p>{facts(r)}</p> : null}
        </div>
        {r.broken ? (
          <button className="primary" onClick={flag} title="Record these rows for someone who knows the data">
            Flag for review…
          </button>
        ) : null}
      </div>
      <table className={`rel-table${got && got.on !== shown ? " stale" : ""}`}>
        <thead>
          <tr>
            <th className="own">{r.a}</th>
            <th className="op">{r.kind === "order" ? "≤" : "→"}</th>
            <th className="own">{r.b}</th>
            {extra.length ? <th className="cut" /> : null}
            {extra.map((f) => (
              <th key={f.column}>{f.column}</th>
            ))}
          </tr>
          {r.fields.length ? (
            <tr className="shares">
              {[r.a, null, r.b].map((c, i) => {
                const f = c && own(c);
                return <td key={i}>{f ? <Shares f={f} /> : c && c === [r.a, r.b].find((x) => !own(x)) ? <Legend same={!!r.window} /> : null}</td>;
              })}
              {extra.length ? <td className="cut" /> : null}
              {extra.map((f) => (
                <td key={f.column}>
                  <Shares f={f} />
                </td>
              ))}
            </tr>
          ) : null}
        </thead>
        <tbody>
          {rows.map((x) => {
            const cell = (c: string, mark: RelationField | null) => <Cell v={x.cells[cols.indexOf(c)]} time={isTime(c)} byDay={r.by_day && (c === r.a || c === r.b)} mark={mark} />;
            const full = (c: string) => String(x.cells[cols.indexOf(c)] ?? "");
            const why = note(x);
            const toggle = () => setOpen(open === x.i ? null : x.i);
            return (
              <Fragment key={x.i}>
                <tr
                  className={x.bad ? "bad" : ""}
                  tabIndex={0}
                  aria-expanded={open === x.i}
                  title="Show the whole row"
                  onClick={() => !String(window.getSelection()) && toggle()}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    toggle();
                  }}
                >
                  <td title={full(r.a)}>{cell(r.a, own(r.a))}</td>
                  <td className="op">{r.kind === "order" ? (x.bad ? ">" : "≤") : x.bad ? "↛" : "→"}</td>
                  <td title={full(r.b)}>
                    {cell(r.b, own(r.b))}
                    {why ? <small>{why}</small> : null}
                  </td>
                  {extra.length ? <td className="cut" /> : null}
                  {extra.map((f) => (
                    <td key={f.column} title={full(f.column)}>
                      {cell(f.column, f)}
                    </td>
                  ))}
                </tr>
                {open === x.i ? (
                  <tr className="whole">
                    <td colSpan={width}>
                      <dl>
                        {cols.map((c, i) => (
                          <div key={c} className={c === r.a || c === r.b ? "on" : ""}>
                            <dt>{c}</dt>
                            <dd>{x.cells[i] === null ? "empty" : String(x.cells[i])}</dd>
                          </div>
                        ))}
                      </dl>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {err ? <p className="rel-err">Can't show rows: {err}</p> : !got ? <p className="muted">Looking for rows…</p> : null}
      {got && (more || rows.length < got.r.rows.length) ? (
        <button className="rel-quiet" onClick={() => (setMore(!more), setOpen(null))}>
          {more ? "Fewer rows" : "More rows"}
        </button>
      ) : null}
      <Timeline r={r} on={shown} onDay={onDay} />
    </>
  );
}

function Legend({ same }: { same: boolean }) {
  return (
    <span className="rel-legend">
      <span>
        <i className="k" /> breaking
      </span>
      <span>
        <i /> others{same ? ", same days" : ""}
      </span>
    </span>
  );
}

/** How many of the breaking rows, and of the others, hold a value. */
function Shares({ f }: { f: RelationField }) {
  const bar = (p: number, cls: string): ReactNode => (
    <span className={`rel-share ${cls}`}>
      <s>
        <u style={{ width: `${100 * p}%` }} />
      </s>
      {share(p)}
    </span>
  );
  return (
    <>
      <b>{holds(f)}</b>
      {bar(f.bad, "k")}
      {bar(f.others, "")}
    </>
  );
}

/** Every bar of the table's time, brighter where more rows break the rule, with the time that holds most of them marked. */
function Timeline({ r, on, onDay }: { r: Relation; on: string; onDay: (d: string) => void }) {
  const N = r.buckets.length;
  const at = r.buckets.indexOf(on);
  const top = Math.max(1, ...r.breaks);
  const hits = useMemo(() => r.breaks.flatMap((n, i) => (n ? [i] : [])), [r]);
  const before = hits.filter((i) => i < at).pop();
  const after = hits.find((i) => i > at);
  const pct = (i: number) => (100 * i) / N;
  const go = (i: number | undefined) => i !== undefined && onDay(r.buckets[i]);
  const w = r.window && { a: r.buckets.indexOf(r.window.from), b: r.buckets.indexOf(r.window.to) + 1, ...r.window };
  const pick = (e: React.MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * N;
    // a bar is thin: the nearest one with breaking rows counts as hit from a few pixels away
    const near = hits.reduce<number | null>((b, i) => (Math.abs(i + 0.5 - x) * box.width < 7 * N && (b === null || Math.abs(i + 0.5 - x) < Math.abs(b + 0.5 - x)) ? i : b), null);
    go(near ?? Math.min(N - 1, Math.max(0, Math.floor(x))));
  };
  const mid = w ? pct((w.a + w.b) / 2) : 0;
  return (
    <div className="rel-time">
      <div className="rel-day">
        {hits.length ? (
          <button className="rel-quiet" disabled={before === undefined} onClick={() => go(before)} aria-label="The time before with breaking rows" title="The time before with breaking rows">
            ←
          </button>
        ) : null}
        <span>
          {r.grain === "week" ? "Week of " : ""}
          {day(on)}: {r.broken ? `${num(r.breaks[at])} of ${count(r.counts[at], "row")} break it` : count(r.counts[at], "row")}
        </span>
        {hits.length ? (
          <button className="rel-quiet" disabled={after === undefined} onClick={() => go(after)} aria-label="The next time with breaking rows" title="The next time with breaking rows">
            →
          </button>
        ) : null}
      </div>
      <div className="rel-strip" onClick={pick} title={`Click a ${r.grain} to see its rows`}>
        {hits.map((i) => (
          <i key={i} style={{ left: `${pct(i)}%`, width: `max(2px, ${pct(1)}%)`, opacity: 0.35 + 0.65 * Math.sqrt(r.breaks[i] / top) }} />
        ))}
        <b style={{ left: `${pct(at)}%`, width: `max(4px, ${pct(1)}%)` }} />
      </div>
      {w ? (
        <div className="rel-most">
          <i style={{ left: `${pct(w.a)}%`, width: `max(4px, ${pct(w.b - w.a)}%)` }} />
          <span style={{ left: `${mid}%`, transform: `translateX(-${mid}%)` }}>
            {share(w.share)} {w.from === w.to ? (r.grain === "week" ? `in the week of ${day(w.from)}` : `on ${day(w.from)}`) : `between ${day(w.from, { day: "numeric", month: "short" })} and ${day(w.to)}`}
          </span>
        </div>
      ) : null}
      <div className="rel-ends muted">
        <span>{day(r.buckets[0])}</span>
        <span>{day(r.buckets[N - 1])}</span>
      </div>
    </div>
  );
}
