import { useCallback, useEffect, useState } from "react";
import { api, type Anomaly, type Catalog } from "./api";
import { ManagePage } from "./manage/ManagePage";
import { DailyCounts } from "./pages/DailyCounts";
import { ValueShapes } from "./pages/ValueShapes";
import { WeekLoom } from "./pages/WeekLoom";
import { useScan } from "./scan";
import { findingStatus } from "./shared/findings";
import { anomalyHash, findingHash, groupHash, navigate, parseRange } from "./links";

const VERSION = "0.2.1";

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
    poll();
    reload();
    const t = setInterval(poll, 4000);
    return () => clearInterval(t);
  }, [reload]);

  const scan = useScan(catalog?.generation);
  const route = hash.startsWith("#/manage") ? "manage" : hash.startsWith("#/shapes") ? "shapes" : hash.startsWith("#/loom") ? "loom" : "counts";
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  const findingId = params.get("finding");
  const linkRange = parseRange(params);
  const linkView = params.get("view");
  const anomalyId = params.get("anomaly");
  const groupId = params.get("group");
  const nOpen = (scan.scan?.findings ?? []).filter((f) => findingStatus(f, anomalies) === "open").length;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">✋</span> Silver Hand <span className="version" title="No stable version yet: expect breaking changes">{VERSION}</span>
        </div>
        <nav>
          <a href="#/counts" className={route === "counts" ? "active" : ""}>
            Daily Counts
          </a>
          <a href="#/loom" className={route === "loom" ? "active" : ""}>
            Week Loom
          </a>
          <a href="#/shapes" className={route === "shapes" ? "active" : ""}>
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
        {catalog ? (
          <span className="muted small">
            <span title={catalog.tables.map((t) => `${t.database ?? "default"}.${t.schema ?? "main"}.${t.name}: ${t.rows.toLocaleString()} rows`).join("\n")}>
              {new Set(catalog.tables.map((t) => t.database ?? "default")).size} databases · {catalog.tables.length} tables ·{" "}
              {new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(catalog.tables.reduce((a, t) => a + t.rows, 0))} rows
            </span>{" "}
            · data gen {catalog.generation}
          </span>
        ) : null}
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
          <DailyCounts catalog={catalog} scan={scan.scan} anomalies={anomalies} table={params.get("table")} day={params.get("day")} pick={params.get("pick")} findingId={findingId} onCreated={reload} onLink={(ids, aid) => scan.link(ids, aid)} />
        ) : route === "loom" ? (
          <WeekLoom
            catalog={catalog}
            scan={scan.scan}
            anomalies={anomalies}
            table={params.get("table")}
            day={params.get("day")}
            hour={params.get("hour") != null && params.get("hour") !== "" ? Number(params.get("hour")) : null}
            findingId={findingId}
            onCreated={reload}
            onLink={(ids, aid) => scan.link(ids, aid)}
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
