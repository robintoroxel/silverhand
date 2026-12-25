// Duplicates: click the columns that make a row unique, and the table shows the rows that share them, next to each
// other, with the time that lies between them. Orange columns must match, cells on blue hold a value of their own.
// Under each name stands how unique the column is by itself, whatever is chosen.
// When nothing repeats, the chosen columns click shut in green. What differs tells the kinds of duplicates apart
// (copies, the same record loaded again, other records under a wrong key), so they can be looked at one kind at a time:
// beside the table as lines at one scale (KindsSpiral.tsx), or as a row of buttons where the window is narrow.

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, currentDataset, type Catalog, type ColumnRepeats, type DuplicateRows, type TableInfo } from "../api";
import { dateFormat, fmtDuration, isoNoZ } from "../format";
import { dupesHash, navigate, type Segment } from "../links";
import { LoadingNote } from "../shared/LoadingNote";
import { ProposeDialog, type Proposal } from "../shared/ProposeDialog";
import { EARLIER } from "../shared/reference";
import { useSplits } from "../shared/segments";
import { segClause } from "../shared/SelectionPanel";
import { ViewBar } from "../shared/ViewBar";
import { KindsSpiral, type Kind } from "./KindsSpiral";

const MORE = 180; // groups added by "show more"
const FIRST = 60;
const MOST = 600; // the server's limit
/** Columns that say when or how a row was loaded: a copy loaded again differs in them. */
const LOAD = /^(ingested|uploaded|loaded|landed|imported)_at$|_file$/;

const num = (n: number) => n.toLocaleString("en-US");
const count = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const day = (k: string, o: Intl.DateTimeFormatOptions) => dateFormat("en-GB", { timeZone: "UTC", ...o }).format(new Date(`${k}T12:00:00Z`));
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Names in a sentence: "a, b and c", or how many where they are more than three. */
function Names({ cols, cls, many }: { cols: string[]; cls: string; many: string }) {
  if (cols.length > 3) return <b className={cls}>{`${cols.length} ${many}`}</b>;
  return (
    <>
      {cols.map((c, i) => (
        <span key={c}>
          {i ? (i === cols.length - 1 ? " and " : ", ") : ""}
          <b className={cls}>{c}</b>
        </span>
      ))}
    </>
  );
}

const span = (ms: number) => (ms > 0 && ms < 1000 ? "under 1 s" : fmtDuration(ms).replace(".0 ", " "));

/** Per column, the rows of a group whose value differs: from the most frequent one, or all of them where none is more frequent than the others. */
function odd(g: DuplicateRows["sample"][number], cols: string[]): (Set<number> | null)[] {
  return cols.map((c, i) => {
    if (!g.differs.includes(c)) return null;
    const n = new Map<unknown, number>();
    for (const row of g.rows) n.set(row[i], (n.get(row[i]) ?? 0) + 1);
    if (n.size < 2) return null; // it differs in a row that is not shown
    const top = Math.max(...n.values());
    const usual = [...n].filter(([, k]) => k === top);
    return new Set(g.rows.flatMap((row, j) => (usual.length === 1 && row[i] === usual[0][0] ? [] : [j])));
  });
}

/** Far from the median gap of its kind (three times as long, or a third): this group probably has another cause. */
const unusual = (ms: number, median: number) => Math.abs(ms - median) >= 1000 && (ms > 3 * median || ms < median / 3);

/** Between two rows of a group: an arrow and the time from one to the other, with the usual time only where this one is far from it. */
function Gap({ ms, by, median, span: width }: { ms: number | null; by: string; median: number | null; span: number }) {
  const far = ms !== null && median !== null && unusual(ms, median);
  return (
    <tr className={far ? "gap far" : "gap"}>
      <td colSpan={width}>
        <span title={`Measured in ${by}`}>
          <i aria-hidden="true">↓</i>
          {ms === null ? `no ${by} to compare` : ms === 0 ? `same ${by}` : <><b>{span(ms)}</b> later</>}
          {far ? <em>, usually {median ? span(median) : `the same ${by}`}</em> : null}
        </span>
      </td>
    </tr>
  );
}

/** How unique a column is by itself: a short label, and the sentence behind it. Null: it mostly repeats, or is not counted yet. */
function alone(c: ColumnRepeats[string] | undefined): { label: string; title: string } | null {
  if (!c) return null;
  const empty = c.empty ? `, ${num(c.empty)} empty` : "";
  if (c.repeats) return { label: count(c.repeats, "repeat"), title: `By itself: ${count(c.repeats, "row repeats", "rows repeat")} the value of another row${empty}` };
  return { label: `unique${empty}`, title: `By itself: no value occurs twice${empty}. That alone does not make it the key` };
}

/** The key picked last for a table, in this browser. */
const memory = (table: string) => `sh.key.${currentDataset ?? ""}.${table}`;
function recall(t: TableInfo): string[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(memory(t.name)) ?? "null");
    return Array.isArray(v) && v.length && v.every((c) => t.columns.some((x) => x.name === c)) ? v : null;
  } catch {
    return null;
  }
}

/** The table last looked at here: a link without one (from Daily Counts with no day picked) comes back to it. */
const TABLE = `sh.dupes.${currentDataset ?? ""}`;
function lastTable(): string | null {
  try {
    return localStorage.getItem(TABLE);
  } catch {
    return null;
  }
}

export function Duplicates({ catalog, table, keyCols, pattern, on, seg }: {
  catalog: Catalog;
  table: string | null;
  /** the chosen columns, comma-separated; null: none in the URL yet */
  keyCols: string | null;
  pattern: string | null;
  on: string | null;
  seg: Segment | null;
}) {
  const t = catalog.tables.find((x) => x.name === (table ?? lastTable())) ?? [...catalog.tables].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
  const cols = useMemo(() => t.columns.map((c) => c.name), [t]);
  const key = useMemo(() => {
    const want = keyCols === null ? (recall(t) ?? t.key) : keyCols.split(",");
    return cols.filter((c) => want.includes(c));
  }, [keyCols, t, cols]);
  useEffect(() => {
    try {
      localStorage.setItem(TABLE, t.name);
    } catch {
      /* only a convenience */
    }
  }, [t]);
  // a key remembered from an earlier visit goes into the URL, so that a copied link shows the same
  useEffect(() => {
    if (keyCols === null && !sameSet(key, t.key)) navigate(dupesHash({ table: t.name, key }), true);
  }, [keyCols, key, t]);
  const where = useMemo(() => (seg ? [segClause(t, seg)] : []), [t, seg?.column, seg?.value, seg?.not?.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const splits = useSplits(t.name);

  const asked = JSON.stringify([catalog.generation, t.name, key, where]); // what the numbers are about; the rest only narrows them
  const scope = JSON.stringify([catalog.generation, t.name, where]); // the rows looked at, whatever the key
  const [limit, setLimit] = useState(FIRST);
  const [facts, setFacts] = useState<{ scope: string; columns: ColumnRepeats } | null>(null);
  const [got, setGot] = useState<{ asked: string; scope: string; r: DuplicateRows } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [snap, setSnap] = useState(false);
  const [without, setWithout] = useState<{ asked: string; cols: string[]; extra: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => setLimit(FIRST), [asked, pattern, on]);
  const last = useRef<{ table: string; unique: boolean } | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    setBusy(true);
    api.duplicates(t.name, { key, where, pattern, on, limit }, stop.signal).then(
      (r) => {
        const unique = key.length > 0 && !r.groups;
        // the click: only when a choice of columns has just become unique, not when the page opens on one
        setSnap(unique && last.current?.table === t.name && !last.current.unique);
        last.current = { table: t.name, unique };
        setGot({ asked, scope, r });
        setErr(null);
        setBusy(false);
      },
      (e) => {
        if (stop.signal.aborted) return;
        setErr(String((e as Error).message ?? e));
        setBusy(false);
      },
    );
    return () => stop.abort();
  }, [asked, pattern, on, limit]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [asked, pattern, on]);

  // how unique each column is by itself: after the first answer about these rows, so that it does not wait for this
  const ready = got?.scope === scope;
  useEffect(() => {
    if (!ready) return;
    const stop = new AbortController();
    api.duplicateColumns(t.name, where, stop.signal).then((x) => setFacts({ scope, columns: x.columns }), () => undefined); // the page works without
    return () => stop.abort();
  }, [ready, scope]); // eslint-disable-line react-hooks/exhaustive-deps

  const fresh = got?.asked === asked; // else the numbers are still those of the columns before
  const r = got && got.r.table === t.name ? got.r : null;
  const unique = !!r && fresh && key.length > 0 && !r.groups;

  // unique only by the time of loading: the same rows loaded twice would pass
  const load = key.filter((c) => LOAD.test(c));
  const rest = key.filter((c) => !LOAD.test(c));
  useEffect(() => {
    if (!unique || !load.length || !rest.length) return;
    const stop = new AbortController();
    api.duplicates(t.name, { key: rest, where, limit: 1 }, stop.signal).then((x) => setWithout({ asked, cols: load, extra: x.extra }), () => undefined);
    return () => stop.abort();
  }, [unique, asked]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (k: string[]) => {
    try {
      if (sameSet(k, t.key) || !k.length) localStorage.removeItem(memory(t.name));
      else localStorage.setItem(memory(t.name), JSON.stringify(k));
    } catch {
      /* the key is in the URL as well */
    }
    navigate(dupesHash({ table: t.name, key: cols.filter((c) => k.includes(c)) }), true);
  };
  const toggle = (c: string) => pick(key.includes(c) ? key.filter((x) => x !== c) : [...key, c]);
  const narrow = (o: { pattern?: string | null; on?: string | null }) => navigate(dupesHash({ table: t.name, key, pattern, on, ...o }), true);

  // the duplicates a proposal is about: the picked pattern, or the only one there is
  const one = r && !r.rest && r.patterns.length === 1 ? r.patterns[0] : (r?.patterns.find((p) => p.id === pattern) ?? null);
  const flag = () => {
    const s = r?.shown;
    if (!r || !s) return;
    const w = [...where, ...(s.from === null ? [{ column: t.x, op: "is_null" }] : [])];
    const what = !one ? "" : !one.columns.length ? ", identical in every column" : `, ${one.columns.length > 3 ? `${one.columns.length} columns differ` : `differ in ${one.columns.join(", ")}`}`;
    // copies, or the same record loaded again: the rule removes rows alike in everything else, so others with the
    // key stay. Where something else differs, whether they are copies is for someone who knows the data to say
    const copies = !!one && one.columns.every((c) => LOAD.test(c));
    setProposal({
      table: t.name,
      predicate: {
        table: t.name,
        ...(s.from !== null && s.to !== null && !s.undated ? { time: { column: t.x, start: isoNoZ(Math.floor(s.from / 1000) * 1000), end: isoNoZ(Math.floor(s.to / 1000) * 1000 + 1000) } } : {}),
        ...(w.length ? { where: w } : {}),
      },
      title: `${t.name}: ${count(s.extra, "duplicate")} by ${key.length > 3 ? `${key.length} columns` : key.join(", ")}${what}`,
      description: `${num(s.extra)} rows repeat the ${key.join(", ")} of another row${what}.`,
      columns: key,
      snapshot: { source: "duplicates", key, differs: one?.columns ?? null, duplicates: s.extra, day: on },
      scope: "one-off",
      ...(copies ? { countermeasure: { kind: "dedupe", params: { keys: cols.filter((c) => !one.columns.includes(c)) } } } : {}),
    });
  };

  const groups = useMemo(() => (r ? r.sample.map((g) => ({ g, marks: odd(g, r.columns) })) : []), [r]);
  const differs = r?.shown?.differs ?? {};
  const G = r?.shown?.groups ?? 0;
  const kinds = useMemo<Kind[]>(
    () => (r && !r.broad ? [...r.patterns.map((p) => ({ id: p.id, n: p.extra, columns: p.columns })), ...(r.rest ? [{ id: "rest", n: r.rest, columns: null }] : [])] : []),
    [r],
  );
  const apart = kinds.length === 1 ? r?.patterns[0] : r?.patterns.find((p) => p.id === pattern);
  const hint = (c: string) => {
    if (key.includes(c)) return unique ? (key.length > 1 ? "✓ unique together" : "✓ chosen") : "✓ must match";
    if (!key.length) return "click to match";
    if (!r || !fresh) return "…";
    if (!r.groups) return "ignored";
    if (r.broad || !G) return "";
    const n = differs[c] ?? 0;
    return !n ? `same in all ${num(G)}` : n === G ? `differs in all ${num(G)}` : `differs in ${num(n)} of ${num(G)}`;
  };
  const choose = (c: string) => {
    if (String(window.getSelection())) return; // selecting text to copy is not a click
    toggle(c);
  };
  const cell = (v: unknown) => (v === null ? "–" : String(v));

  return (
    <>
      <ViewBar
        tables={catalog.tables}
        table={t.name}
        allTables={null}
        onTable={(x) => navigate(dupesHash({ table: x }), true)}
        segTable={t.name}
        splits={splits}
        split={null}
        seg={seg}
        canSplit={false}
        onSeg={(_, sg) => navigate(dupesHash({ table: t.name, key, seg: sg }), true)}
        against={EARLIER}
        tz="UTC"
        selWin={null}
        onRef={null}
      />
      <div className={`dup${unique ? " unique" : ""}${busy && !fresh ? " stale" : ""}`}>
        <div className="dup-top">
          <div className="dup-line">
            <h1 aria-live="polite">
              {!key.length ? (
                "Click the columns that make a row unique"
              ) : !r ? (
                "Looking for duplicates…"
              ) : unique ? (
                <>
                  <b>Unique</b>, no duplicates
                </>
              ) : (
                <>
                  <b>{num(r.extra)}</b> {r.extra === 1 ? "duplicate" : "duplicates"}
                </>
              )}
            </h1>
            <button onClick={() => pick(cols)}>All columns</button>
            <button onClick={() => pick([])}>Clear</button>
            <button className="primary" disabled={busy || !fresh || !G} onClick={flag} title="Record these duplicates for someone who knows the data; copies come with a rule that removes them">
              Flag for review…
            </button>
          </div>
          <p>
            {err ? (
              <span className="dup-err">Can't check this: {err}</span>
            ) : !key.length ? (
              "The rows that repeat show up here at once."
            ) : !r || !fresh ? (
              "…"
            ) : unique ? (
              <>
                Every row has its own <Names cols={key} cls="k" many="chosen columns" />.{" "}
                {without?.asked === asked && without.extra ? (
                  <>
                    But only because of <Names cols={without.cols} cls="d" many="columns" />: a row loaded again gets another one.{" "}
                    <button className="link" onClick={() => pick(rest)}>
                      Take {without.cols.length > 1 ? "them" : "it"} out
                    </button>
                  </>
                ) : sameSet(key, t.key) ? (
                  "Copies saved under a new ID would not show up here: try other columns to find them."
                ) : null}
              </>
            ) : r.broad ? (
              <>
                {Math.round((100 * r.inside) / r.rows)}% of all rows share their <Names cols={key} cls="k" many="chosen columns" /> with another row, so this does not make a row unique. Add a column.
              </>
            ) : (
              <>
                Rows with the same <Names cols={key} cls="k" many="chosen columns" />. The other columns may be equal or not:
              </>
            )}
            {r && fresh && r.empty ? <span> {count(r.empty, "row")} without a key left out.</span> : null}
          </p>
          <div className="dup-pats" role="group" aria-label="What differs between the copies">
            {r && fresh && !r.broad && r.groups ? (
              <>
                {r.patterns.length > 1 ? (
                  <button className={pattern === null ? "on" : ""} aria-pressed={pattern === null} onClick={() => narrow({ pattern: null, on: null })}>
                    All <b>{num(r.extra)}</b>
                  </button>
                ) : null}
                {r.patterns.map((p) => (
                  <button key={p.id} className={pattern === p.id ? "on" : ""} aria-pressed={pattern === p.id} onClick={() => narrow({ pattern: pattern === p.id ? null : p.id, on: null })}>
                    <b>{num(p.extra)}</b>{" "}
                    {p.columns.length ? (
                      <>
                        differ in <Names cols={p.columns} cls="d" many="columns" />
                      </>
                    ) : (
                      "identical in every column"
                    )}
                    {p.median ? <span title={`The median time from one row to the next, in ${p.by}`}> · typically {span(p.median)} apart</span> : null}
                  </button>
                ))}
                {r.rest ? (
                  <button className={pattern === "rest" ? "on" : ""} aria-pressed={pattern === "rest"} onClick={() => narrow({ pattern: pattern === "rest" ? null : "rest", on: null })}>
                    <b>{num(r.rest)}</b> differ in other ways
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
          {r ? <Bars r={r} on={on} onPick={(b) => narrow({ on: b === on ? null : b })} /> : null}
        </div>
        <div className="dup-body" ref={body}>
          {r ? (
            <table onMouseOver={(e) => hoverColumn(e.currentTarget, e.target)} onMouseLeave={(e) => hoverColumn(e.currentTarget, null)}>
              <thead className={snap && unique ? "snap" : ""}>
                <tr>
                  <th className="n" />
                  {cols.map((c) => {
                    const a = facts?.scope === scope ? alone(facts.columns[c]) : null;
                    return (
                      <th key={c} data-c={c} className={key.includes(c) ? "on" : ""}>
                        <button aria-pressed={key.includes(c)} onClick={() => toggle(c)}>
                          {c}
                          <small title={a?.title}>{a?.label}</small>
                          <small className={!key.includes(c) && fresh && differs[c] ? "d" : ""}>{hint(c)}</small>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              {r.example ? (
                <tbody className="ex">
                  <tr>
                    <td className="n">example</td>
                    {r.example.map((v, i) => (
                      <td key={cols[i]} data-c={cols[i]} className={key.includes(cols[i]) ? "on" : ""} onClick={() => choose(cols[i])}>
                        {cell(v)}
                      </td>
                    ))}
                  </tr>
                </tbody>
              ) : null}
              {groups.map(({ g, marks }, gi) => (
                <tbody key={gi} className="g">
                  {g.rows.map((row, j) => (
                    <Fragment key={j}>
                      {j && g.by ? <Gap ms={g.gaps[j - 1] ?? null} by={g.by} median={g.median} span={cols.length + 1} /> : null}
                      <tr>
                        <td className="n">{j ? "" : `${num(g.n)}×`}</td>
                        {row.map((v, i) => (
                          <td key={cols[i]} data-c={cols[i]} className={key.includes(cols[i]) ? "on" : marks[i]?.has(j) ? "d" : j && v === g.rows[j - 1][i] ? "same" : ""} title={v === null ? undefined : String(v)} onClick={() => choose(cols[i])}>
                            {cell(v)}
                          </td>
                        ))}
                      </tr>
                    </Fragment>
                  ))}
                  {g.n > g.rows.length ? (
                    <tr>
                      <td className="n" />
                      <td className="n" colSpan={cols.length}>
                        and {count(g.n - g.rows.length, "more row")}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              ))}
            </table>
          ) : err ? null : (
            <LoadingNote>Looking for duplicates…</LoadingNote>
          )}
          {r && r.shown && r.shown.groups > r.sample.length ? (
            <div className="dup-more">
              {r.sample.length < MOST ? (
                <button onClick={() => setLimit(Math.min(MOST, r.sample.length + MORE))}>Show more</button>
              ) : null}{" "}
              <span className="muted">
                {num(r.sample.length)} of {num(r.shown.groups)} shown
              </span>
            </div>
          ) : null}
        </div>
        {/* always there, also when empty: a column just clicked must not move away from under the pointer */}
        <aside className="dup-side">
          <h2>What differs between the copies</h2>
          {kinds.length ? (
            <>
              <KindsSpiral kinds={kinds} picked={pattern} onPick={(p) => narrow({ pattern: p, on: null })} />
              <p>
                {kinds.length > 1 ? (pattern === null ? "Click a line to see only those rows. " : "Click it again to see all. ") : null}
                {apart?.median ? <span title={`The median time from one row to the next, in ${apart.by}`}>Typically {span(apart.median)} apart.</span> : null}
              </p>
            </>
          ) : (
            <p>{!key.length || !r ? "The kinds of duplicates show up here." : r.broad ? "Too many rows repeat to compare them." : "No duplicates."}</p>
          )}
        </aside>
      </div>
      {proposal ? <ProposeDialog p={proposal} table={t} onCancel={() => setProposal(null)} onDone={() => setProposal(null)} /> : null}
    </>
  );
}

/** Lights up the column under the pointer: anywhere in it is a click on it. Straight on the cells, as thousands of them would be slow to draw again. */
function hoverColumn(el: HTMLTableElement, at: EventTarget | null) {
  const c = (at as HTMLElement | null)?.closest<HTMLElement>("[data-c]")?.dataset.c ?? null;
  if (el.dataset.over === (c ?? "")) return;
  el.dataset.over = c ?? "";
  el.querySelectorAll(".over").forEach((x) => x.classList.remove("over"));
  if (c !== null) el.querySelectorAll(`[data-c="${CSS.escape(c)}"]`).forEach((x) => x.classList.add("over"));
}

/** Rows per day (or week), the duplicates among them in orange, with one label: the bar pointed at, the picked one, or the one with the most duplicates. */
function Bars({ r, on, onPick }: { r: DuplicateRows; on: string | null; onPick: (b: string) => void }) {
  const [at, setAt] = useState<number | null>(null);
  const N = r.buckets.length;
  const top = Math.max(1, ...r.counts);
  const most = r.dupes.reduce((a, n, i) => (n > r.dupes[a] ? i : a), 0);
  const i = at !== null && at < N ? at : on && r.buckets.includes(on) ? r.buckets.indexOf(on) : r.dupes[most] ? most : null;
  const x = i === null ? 0 : (100 * (i + 0.5)) / N;
  const long = N > 0 && r.buckets[0].slice(0, 4) !== r.buckets[N - 1].slice(0, 4);
  // a label where a month starts (a quarter, or a year, where months stand too close), except too near the right edge
  const step = r.grain === "day" ? 1 : N > 160 ? 12 : 3;
  const months = r.buckets.flatMap((b, j) => {
    const m = Number(b.slice(5, 7));
    if (!j || b.slice(0, 7) === r.buckets[j - 1].slice(0, 7) || (m - 1) % step || j > N * 0.96) return [];
    return [{ j, text: step === 12 ? b.slice(0, 4) : day(b, { month: "short", ...(long && m === 1 ? { year: "numeric" } : {}) }) }];
  });
  return (
    <div className="dup-chart">
      <div className="dup-cap">
        <b>Rows per {r.grain}</b>
        <span>
          One bar is one {r.grain}. {r.dupes[most] ? <><b className="k">Orange</b> is duplicates; click it to see only that {r.grain}.</> : r.broad ? null : "Duplicates would show in orange."}
        </span>
        {on ? (
          <button className="on" onClick={() => onPick(on)} title={`Show every ${r.grain} again`}>
            {day(on, { day: "numeric", month: "short", year: "numeric" })} ×
          </button>
        ) : null}
      </div>
      <div className="dup-tip">
        {i !== null ? (
          <>
            <i style={{ left: `${x}%` }} />
            <span style={{ left: `${x}%`, transform: `translateX(-${x}%)` }}>
              {r.grain === "week" ? "week of " : ""}
              {day(r.buckets[i], { weekday: r.grain === "day" ? "short" : undefined, day: "numeric", month: "short", year: "numeric" })}: {count(r.counts[i], "row")}
              {r.dupes[i] ? (
                <>
                  , <b className="k">{count(r.dupes[i], "duplicate")}</b>
                </>
              ) : null}
            </span>
          </>
        ) : null}
      </div>
      <div className="dup-bars" onPointerLeave={() => setAt(null)}>
        {r.buckets.map((b, j) => {
          const d = Math.min(r.counts[j], r.dupes[j]);
          return (
            <i key={b} className={`${d ? "has" : ""}${b === on ? " sel" : ""}`} onPointerEnter={() => setAt(j)} onClick={d ? () => onPick(b) : undefined}>
              {d ? <s style={{ height: `${(100 * d) / top}%` }} /> : null}
              <u style={{ height: `${(100 * (r.counts[j] - d)) / top}%` }} />
            </i>
          );
        })}
      </div>
      <div className="dup-months">
        {months.map((m) => (
          <span key={m.j} style={{ left: `${(100 * m.j) / N}%` }}>
            {m.text}
          </span>
        ))}
      </div>
    </div>
  );
}
