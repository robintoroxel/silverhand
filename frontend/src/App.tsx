import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, settleDataset, type Anomaly, type Catalog } from "./api";
import { DatasetPicker } from "./shared/DatasetPicker";
import { ManagePage } from "./manage/ManagePage";
import { DailyCounts } from "./pages/DailyCounts";
import { ValueShapes } from "./pages/ValueShapes";
import { WeekdayPatterns } from "./pages/WeekdayPatterns";
import { useScan } from "./scan";
import { findingStatus } from "./shared/findings";
import { anomalyHash, dayOf, findingHash, groupHash, navigate, parseRange, parseSeg, parseSpan, parseWin, type Win } from "./links";
import { NOWHERE, pageLink, remember, type PlaceContext, type Route } from "./place";
import { parseRef } from "./shared/reference";

const VERSION = "0.3.2";

function useHash() {
  const [hash, setHash] = useState(window.location.hash || "#/counts");
  useEffect(() => {
    const on = () => setHash(window.location.hash || "#/counts");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [anomalies, setAnomalies] = useState<Anomaly[]>([]);
  const [anomaliesLoaded, setAnomaliesLoaded] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [dsTz, setDsTz] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .anomalies()
      .then((a) => {
        setAnomalies(a);
        setAnomaliesLoaded(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let gen = -1;
    const poll = () =>
      api
        .catalog()
        .then((c) => {
          setErr(null);
          if (c.generation !== gen) {
            gen = c.generation;
            setCatalog(c);
          }
        })
        .catch((e) => setErr(String(e.message ?? e)));
    // a dataset remembered from an earlier visit may be gone: settle the choice before the first request
    let t: ReturnType<typeof setInterval> | undefined;
    let live = true;
    api
      .datasets()
      .then((list) => {
        const name = settleDataset(list);
        setDsTz(list.datasets.find((d) => d.name === name)?.tz ?? null);
      })
      .catch(() => {})
      .finally(() => {
        if (!live) return;
        poll();
        reload();
        t = setInterval(poll, 4000);
      });
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [reload]);

  const scan = useScan(catalog?.generation);
  const route: Route = hash.startsWith("#/manage") ? "manage" : hash.startsWith("#/shapes") ? "shapes" : /^#\/(weekdays|loom)/.test(hash) ? "loom" : "counts";
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  const findingId = params.get("finding");
  const linkRange = parseRange(params);
  const linkView = params.get("view");
  const anomalyId = params.get("anomaly");
  const groupId = params.get("group");

  // the table, day and finding the header links carry from page to page (place.ts)
  const tz = scan.scan?.tz ?? dsTz ?? "UTC";
  const findings = scan.scan?.findings;
  const placeCtx = useMemo<PlaceContext>(() => {
    const ts = catalog?.tables ?? [];
    const span: [string, string] | null = ts.length ? [dayOf(Math.min(...ts.map((t) => t.x_min)), tz), dayOf(Math.max(...ts.map((t) => t.x_max)), tz)] : null;
    return { tz, span, findings: findings ?? [], anomalies };
  }, [catalog, tz, findings, anomalies]);
  // read again once what a link names has arrived (a finding or anomaly on the Anomalies page); reading twice changes nothing
  const placeKey = `${hash}|${anomalies.length}|${findings?.length ?? 0}`;
  const place = useRef({ key: "", at: NOWHERE });
  if (catalog && place.current.key !== placeKey) place.current = { key: placeKey, at: remember(place.current.at, route, params, placeCtx) };
  /** The current page's own link opens it afresh, as it always did; the others go to the same place. */
  const linkTo = (page: Exclude<Route, "manage">, bare: string) => (route === page ? bare : pageLink(page, place.current.at, placeCtx));
  /** The time in view changes with every frame of a zoom: kept without drawing the header again, read when a link is followed. */
  const onSpan = useCallback((span: Win | null) => {
    place.current.at = { ...place.current.at, span };
  }, []);
  const follow = (page: Exclude<Route, "manage">, bare: string) => (e: React.MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(linkTo(page, bare));
  };
  // what every diagram page shares besides its own cell (links.ts)
  const shared = { win: parseWin(params), seg: parseSeg(params.get("seg")), split: params.get("split"), against: parseRef(params.get("ref")), span: parseSpan(params), onSpan };
  const nOpen = (scan.scan?.findings ?? []).filter((f) => findingStatus(f, anomalies) === "open").length;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">✋</span> Silver Hand <span className="version" title="No stable version yet: expect breaking changes">{VERSION}</span>
        </div>
        <nav>
          <a href={linkTo("counts", "#/counts")} onClick={follow("counts", "#/counts")} className={route === "counts" ? "active" : ""}>
            Daily Counts
          </a>
          <a href={linkTo("loom", "#/weekdays")} onClick={follow("loom", "#/weekdays")} className={route === "loom" ? "active" : ""}>
            Weekday Patterns
          </a>
          <a href={linkTo("shapes", "#/shapes")} onClick={follow("shapes", "#/shapes")} className={route === "shapes" ? "active" : ""}>
            Value Shapes
          </a>
          <a href="#/manage" className={route === "manage" ? "active" : ""}>
            Anomalies <span className="count" title="recorded anomalies, not dismissed">{anomalies.filter((a) => a.status !== "rejected").length}</span>
            {nOpen ? (
              <span className="count open" title="scan findings nobody has decided on yet">
                {nOpen} open
              </span>
            ) : null}
          </a>
        </nav>
        <span className="spacer" />
        <DatasetPicker catalog={catalog} />
      </header>
      {err && !catalog ? (
        <div className="empty">
          Can't reach the API ({err}). Start it with <code>uv run silverhand-api</code>, and generate data with <code>uv run silverhand-synth</code>.
        </div>
      ) : null}
      {catalog && catalog.tables.length === 0 ? (
        <div className="empty">
          No silver tables found. Run <code>uv run silverhand-synth</code>.
        </div>
      ) : null}
      {catalog && catalog.tables.length > 0 ? (
        route === "counts" ? (
          <DailyCounts catalog={catalog} scan={scan.scan} anomalies={anomalies} table={params.get("table")} day={params.get("day")} pick={params.get("pick")} findingId={findingId} onCreated={reload} onLink={(ids, aid) => scan.link(ids, aid)} {...shared} />
        ) : route === "loom" ? (
          <WeekdayPatterns
            catalog={catalog}
            scan={scan.scan}
            anomalies={anomalies}
            table={params.get("table")}
            day={params.get("day")}
            hour={params.get("hour") != null && params.get("hour") !== "" ? Number(params.get("hour")) : null}
            findingId={findingId}
            onCreated={reload}
            onLink={(ids, aid) => scan.link(ids, aid)}
            {...shared}
          />
        ) : route === "shapes" ? (
          <ValueShapes
            catalog={catalog}
            scan={scan.scan}
            anomalies={anomalies}
            table={params.get("table")}
            column={params.get("column")}
            day={params.get("day")}
            findingId={findingId}
            onCreated={reload}
            onLink={(ids, aid) => scan.link(ids, aid)}
            {...shared}
          />
        ) : (
          <ManagePage
            anomalies={anomalies}
            anomaliesLoaded={anomaliesLoaded}
            reload={reload}
            catalog={catalog}
            scan={scan}
            sel={findingId ? { kind: "finding", id: findingId } : anomalyId ? { kind: "anomaly", id: anomalyId } : groupId ? { kind: "group", id: groupId } : null}
            linkRange={linkRange}
            linkView={linkView}
            select={(f, how) => navigate(f ? findingHash(f, how.view) : "#/manage", how.replace)}
            selectAnomaly={(id, how) => navigate(anomalyHash(id), how.replace)}
            selectGroup={(key, how) => navigate(groupHash(key), how.replace)}
          />
        )
      ) : null}
    </div>
  );
}
