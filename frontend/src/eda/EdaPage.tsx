import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ROWS_TRACK, type Anomaly, type Catalog, type Contrast, type Counts, type Grain, type Pca, type Predicate, type ScanState, type Truth } from "../api";
import { fmtNum, isoNoZ } from "../format";
import { navigate, type LinkRange } from "../links";
import { countCss, GAP_COLOR, legendGradient, legendPos, markerSize } from "./countScale";
import { DetailPanel } from "./DetailPanel";
import { fmtSeverity, toMarks } from "./findingTicks";
import { ProposeDialog } from "./ProposeDialog";
import { eventPredicate, fmtLocal, Timeline, type TableEvent, type TimelineApi } from "./Timeline";

interface Props {
  catalog: Catalog;
  truth: Truth | null;
  anomalies: Anomaly[];
  focusId: string | null;
  /** "Open in Explore" from the findings list: zoom to this finding and select it. */
  findingId: string | null;
  /** with findingId: open the propose dialog for it once its selection is loaded ("Propose as anomaly…") */
  propose?: boolean;
  /** findings to attach to the anomaly proposed from this link (a group: "Propose as one anomaly…") */
  attach?: string[];
  /** table and time range from a finding link: opened when the finding itself is not in the current scan */
  linkRange: LinkRange | null;
  /** The generic scan (run from the Anomalies page): its findings are ticked on the timeline. */
  scan: ScanState | null;
  onCreated: (a: Anomaly) => void;
  /** attach scan findings to a recorded anomaly */
  onLinkFindings: (ids: string[], anomalyId: string) => void;
}

const parseMs = (s: string | null | undefined) => (s ? Date.parse(s.endsWith("Z") ? s : s + "Z") : NaN);

export function EdaPage({ catalog, truth, anomalies, focusId, findingId, propose, attach = [], linkRange, scan, onCreated, onLinkFindings }: Props) {
  const [selection, setSelection] = useState<Predicate | null>(null);
  const [focusCol, setFocusCol] = useState<string | null>(null);
  const [showTruth, setShowTruth] = useState(() => localStorage.getItem("sh.truth") === "1");
  const [trackH, setTrackH] = useState(46);
  const [proposing, setProposing] = useState<{ contrast: Contrast | null; pca: Pca | null } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [autoPropose, setAutoPropose] = useState(false);
  const marks = useMemo(() => toMarks(scan?.findings ?? [], anomalies), [scan, anomalies]);
  const [refWindows, setRefWindows] = useState<{ table: string; windows: [number, number][] } | null>(null);
  const tl = useRef<TimelineApi | null>(null);
  const [view, setView] = useState<"bands" | "heat">(() => (localStorage.getItem("sh.view") === "heat" ? "heat" : "bands"));
  const [grain, setGrain] = useState<Grain>(() => (localStorage.getItem("sh.grain") === "hour" ? "hour" : "day"));
  const [counts, setCounts] = useState<Record<Grain, Record<string, Counts>>>({ day: {}, hour: {} });

  useEffect(() => {
    localStorage.setItem("sh.view", view);
    localStorage.setItem("sh.grain", grain);
  }, [view, grain]);

  // Count cells per table, fetched once per grain when row-count mode is first shown.
  const loaded = Object.keys(counts[grain]).length > 0;
  useEffect(() => {
    if (view !== "heat" || loaded) return;
    let live = true;
    Promise.all(catalog.tables.map((t) => api.counts(t.name, grain))).then((cs) => {
      if (live) setCounts((prev) => ({ ...prev, [grain]: Object.fromEntries(cs.map((c) => [c.table, c])) }));
    });
    return () => {
      live = false;
    };
  }, [catalog, view, grain, loaded]);

  const events = useMemo<TableEvent[]>(
    () =>
      Object.values(counts[grain])
        .flatMap((c) => c.events.map((e) => ({ ...e, table: c.table })))
        .sort((x, y) => x.start - y.start),
    [counts, grain],
  );

  const openEvent = useCallback(
    (ev: TableEvent) => {
      const t = catalog.tables.find((x) => x.name === ev.table);
      if (!t) return;
      const pad = Math.max((ev.end - ev.start) * 3, grain === "day" ? 3 * 86_400_000 : 6 * 3_600_000);
      tl.current?.setView(ev.start - pad, ev.end + pad);
      setSelection(eventPredicate(ev, t));
      setFocusCol(ev.track === ROWS_TRACK ? null : ev.track);
    },
    [catalog, grain],
  );

  // "Open in Explore" from the findings list on the Anomalies page
  const findingsLoaded = !!scan;
  useEffect(() => {
    const f = scan?.findings.find((x) => x.id === findingId);
    if (!f) {
      // a link to a finding this scan does not have (or to a bare range): open the stretch it pointed at
      const t = linkRange && catalog.tables.find((x) => x.name === linkRange.table);
      if (!linkRange || !t || (findingId && !findingsLoaded)) return;
      const pad = Math.max((linkRange.end - linkRange.start) * 3, 6 * 3_600_000);
      setTimeout(() => tl.current?.setView(linkRange.start - pad, linkRange.end + pad), 50);
      setSelection({ table: t.name, time: { column: t.x, start: isoNoZ(linkRange.start), end: isoNoZ(linkRange.end) } });
      if (propose && !findingId) {
        setAutoPropose(true);
        navigate(window.location.hash.replace(/&propose=1/, ""), true);
      }
      if (findingId) {
        setToast("That finding is not in the current scan: showing the time range the link pointed at.");
        setTimeout(() => setToast(null), 5000);
      }
      return;
    }
    const pad = Math.max((f.end - f.start) * 3, f.grain === "day" ? 3 * 86_400_000 : 6 * 3_600_000);
    setTimeout(() => tl.current?.setView(f.start - pad, f.end + pad), 50);
    setSelection(f.predicate);
    setFocusCol(f.column);
    if (propose) {
      setAutoPropose(true);
      // once: reloading the page or going back must not open the dialog again
      navigate(window.location.hash.replace(/&propose=1/, ""), true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findingId, findingsLoaded, linkRange?.table, linkRange?.start, linkRange?.end]);

  useEffect(() => localStorage.setItem("sh.truth", showTruth ? "1" : "0"), [showTruth]);

  // proposing from the finding opened here (same table): its words seed the dialog
  const opened = findingId ? scan?.findings.find((x) => x.id === findingId) : null;
  const members = (scan?.findings ?? []).filter((x) => attach.includes(x.id) && x.table === selection?.table).sort((p, q) => q.severity - p.severity);
  const seed = members.length > 1
    ? {
        title: `${members[0].table}: ${members.map((m) => m.test_label).filter((v, i, a) => a.indexOf(v) === i).slice(0, 3).join(", ")} in one window`,
        description: `From ${members.length} scan findings over the same window:\n${members.map((m) => `- ${m.test_label} ${fmtSeverity(m.severity)}: ${m.text} (${m.id})`).join("\n")}`,
        column: members.find((m) => m.column)?.column ?? null,
      }
    : opened && selection?.table === opened.table
      ? {
          title: `${opened.test_label} in ${opened.table}${opened.column ? `.${opened.column}` : ""}`,
          description: `From scan finding ${opened.id} (${opened.test_label}, ${fmtSeverity(opened.severity)} normal): ${opened.text}`,
          column: opened.column,
        }
      : null;

  // "Open in EDA" from the management page
  useEffect(() => {
    if (!focusId) return;
    api.anomaly(focusId).then((a) => {
      const t = catalog.tables.find((x) => x.name === a.table_name);
      const s = parseMs(a.predicate.time?.start) || t?.x_min || 0;
      const e = parseMs(a.predicate.time?.end) || t?.x_max || s + 1;
      const pad = Math.max((e - s) * 0.8, 60_000);
      setTimeout(() => tl.current?.setView(s - pad, e + pad), 50);
      setSelection(a.predicate);
    });
  }, [focusId, catalog]);

  const select = useCallback((p: Predicate | null) => {
    setSelection(p);
    setFocusCol(null);
  }, []);

  const capture = useCallback(() => (selection ? tl.current?.capture(selection) ?? null : null), [selection]);

  return (
    <div className="eda">
      <div className="toolbar">
        <span className="hint">
          <kbd>wheel</kbd> scroll · <kbd>ctrl</kbd>+wheel / pinch zoom · <kbd>shift</kbd>+wheel or <kbd>drag</kbd> pan · <kbd>shift</kbd>+drag select (snaps to axis ticks, <kbd>alt</kbd> = free; up/down too for a value range) ·{" "}
          dbl-click header fit y · <kbd>f</kbd> fit all · <kbd>esc</kbd> clear
        </span>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="view">
          <button className={view === "bands" ? "active" : ""} onClick={() => setView("bands")} title="Quantile bands, dots when zoomed in">
            values
          </button>
          <button className={view === "heat" ? "active" : ""} onClick={() => setView("heat")} title="Row counts per bin: find gaps and spikes">
            row counts
          </button>
        </div>
        {view === "heat" ? (
          <>
            <div className="seg" role="group" aria-label="grain">
              <button className={grain === "day" ? "active" : ""} onClick={() => setGrain("day")} title="One cell per calendar day in the reporting time zone">
                day
              </button>
              <button className={grain === "hour" ? "active" : ""} onClick={() => setGrain("hour")} title="One cell per hour: intraday bursts and gaps">
                hour
              </button>
            </div>
            <CountLegend />
          </>
        ) : null}
        <label className="toggle" title="Show the planted anomalies and decoys from data/truth.json">
          <input type="checkbox" checked={showTruth} onChange={(e) => setShowTruth(e.target.checked)} />
          show planted anomalies <span className="muted">(spoilers)</span>
        </label>
        <label>
          track height <input type="range" min={26} max={120} value={trackH} onChange={(e) => setTrackH(+e.target.value)} />
        </label>
      </div>
      <div className={`eda-main${selection || view === "heat" ? " with-detail" : ""}${!selection && view === "heat" ? " events-mode" : ""}`}>
        <Timeline
          catalog={catalog}
          truth={truth}
          anomalies={anomalies}
          showTruth={showTruth}
          selection={selection}
          onSelect={select}
          focus={selection && focusCol ? { table: selection.table, column: focusCol } : null}
          trackH={trackH}
          apiRef={tl}
          heat={{ on: view === "heat", grain }}
          counts={counts[grain]}
          refWindows={selection ? refWindows : null}
          marks={marks}
        />
        {selection ? (
          <DetailPanel catalog={catalog} predicate={selection} onChange={select} onFocus={setFocusCol} onPropose={(p) => {
              setAutoPropose(false);
              setProposing(p);
            }}
            autoPropose={autoPropose}
            onRef={setRefWindows} marks={marks.filter((m) => m.f.table === selection.table)} />
        ) : view === "heat" ? (
          <EventsPanel events={events} counts={counts[grain]} grain={grain} loading={!loaded} anomalies={anomalies} onOpen={openEvent} />
        ) : null}
      </div>
      {proposing && selection ? (
        <ProposeDialog
          table={catalog.tables.find((t) => t.name === selection.table)!}
          predicate={selection}
          contrast={proposing.contrast}
          pca={proposing.pca}
          capture={capture}
          seed={seed}
          onCancel={() => setProposing(null)}
          onDone={(a) => {
            setProposing(null);
            // proposed from a finding opened here (same table, overlapping time): attach the finding to it
            const f = findingId ? scan?.findings.find((x) => x.id === findingId) : null;
            const st = parseMs(selection?.time?.start);
            const en = parseMs(selection?.time?.end);
            const withFinding = f && selection?.table === f.table && !(st >= f.end) && !(en <= f.start);
            // proposed from a group link: its findings on this table come along
            const group = (scan?.findings ?? []).filter((x) => attach.includes(x.id) && x.table === selection?.table).map((x) => x.id);
            const ids = [...new Set([...(withFinding ? [f.id] : []), ...group])];
            if (ids.length) onLinkFindings(ids, a.anomaly_id);
            onCreated(a);
            setToast(`Proposed "${a.title}"${ids.length ? `, with ${ids.length === 1 ? "the finding" : `${ids.length} findings`} attached` : ""}. It's on the Anomalies page.`);
            setTimeout(() => setToast(null), 3500);
          }}
        />
      ) : null}
      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  );
}

const css = (c: number[]) => `rgb(${c.map((v) => Math.round(v * 255)).join(",")})`;

function CountLegend() {
  const ticks: [number, string][] = [
    [0.1, "0.1×"],
    [1, "1×"],
    [10, "10×"],
    [100, "100×"],
  ];
  return (
    <span className="heat-legend" title="Cell colour: rows in the cell ÷ median of the same weekday (± 9 weeks). Cyan square: nothing arrived where ≥ 10 were expected.">
      <i className="gap-swatch" style={{ background: css(GAP_COLOR) }} /> gap
      <span className="count-scale">
        <i style={{ background: legendGradient() }} />
        {ticks.map(([m, l]) => (
          <b key={l} style={{ left: `${legendPos(m)}%` }}>
            {l}
          </b>
        ))}
      </span>
      vs weekday median
    </span>
  );
}

const overlaps = (ev: TableEvent, a: Anomaly) => {
  if (a.table_name !== ev.table || a.status === "rejected") return false;
  const s = Date.parse((a.predicate.time?.start ?? "") + "Z");
  const e = Date.parse((a.predicate.time?.end ?? "") + "Z");
  return !(e <= ev.start || s >= ev.end);
};

function EventsPanel({
  events,
  counts,
  grain,
  loading,
  anomalies,
  onOpen,
}: {
  events: TableEvent[];
  counts: Record<string, Counts>;
  grain: Grain;
  loading: boolean;
  anomalies: Anomaly[];
  onOpen: (ev: TableEvent) => void;
}) {
  const any = Object.values(counts)[0];
  const tz = any?.tz ?? "UTC";
  const rule = any?.rule;
  return (
    <div className="detail events">
      <div className="detail-head">
        <b>Count events</b>
        <span className="muted">
          {loading
            ? "loading…"
            : `${events.length} at ${grain} grain · ${tz}` +
              (rule ? ` · spike > ${rule.multiple}× and ≥ ${rule.min_rows} rows · gap = 0 where median ≥ ${rule.gap_baseline}` : "") +
              " · baseline: same weekday, ± 9 weeks · unfinished periods excluded"}
        </span>
      </div>
      <div className="detail-body">
        {!loading && events.length === 0 ? <p className="muted">No spikes or gaps at this grain.</p> : null}
        <table className="events-table">
          <thead>
            <tr>
              <th />
              <th>when ({tz})</th>
              <th>table</th>
              <th>track</th>
              <th>kind</th>
              <th className="num">rows</th>
              <th className="num">median</th>
              <th className="num">peak</th>
              <th className="num">cells</th>
            </tr>
          </thead>
          <tbody>
            {events.map((ev, i) => {
              const known = anomalies.some((a) => overlaps(ev, a));
              const d = ev.kind === "gap" ? 7 : Math.max(6, Math.min(22, markerSize(ev.multiple)));
              return (
                <tr key={i} onClick={() => onOpen(ev)} title="Zoom to this event and select it">
                  <td>
                    <i
                      className="ev-marker"
                      style={{
                        width: d,
                        height: d,
                        borderRadius: ev.kind === "gap" ? 1 : "50%",
                        background: ev.kind === "gap" ? css(GAP_COLOR) : countCss(Math.log10(ev.multiple)),
                        outline: known ? "2.5px solid #4caf50" : undefined,
                      }}
                    />
                  </td>
                  <td>
                    {fmtLocal(ev.start, tz, grain)}
                    {ev.cells > 1 ? <span className="muted"> → {fmtLocal(ev.end - 1, tz, grain)}</span> : null}
                  </td>
                  <td>{ev.table}</td>
                  <td>{ev.track === ROWS_TRACK ? <span className="muted">rows</span> : ev.track}</td>
                  <td className={`ev-${ev.kind}`}>
                    {ev.kind}
                    {known ? <span className="muted"> · recorded</span> : null}
                  </td>
                  <td className="num">{ev.n.toLocaleString()}</td>
                  <td className="num">{fmtNum(ev.median)}</td>
                  <td className="num">{ev.kind === "gap" ? "–" : `×${fmtNum(ev.multiple, 3)}`}</td>
                  <td className="num">{ev.cells}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
