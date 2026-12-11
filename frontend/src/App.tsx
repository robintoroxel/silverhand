import { useCallback, useEffect, useState } from "react";
import { api, type Anomaly, type Catalog, type Truth } from "./api";
import { EdaPage } from "./eda/EdaPage";
import { ManagePage } from "./manage/ManagePage";
import { useScan } from "./scan";
import { findingStatus } from "./eda/findingTicks";
import { anomalyHash, findingHash, groupHash, navigate, parseRange, rangeHash } from "./links";

function useHash() {
  const [hash, setHash] = useState(window.location.hash || "#/eda");
  useEffect(() => {
    const on = () => setHash(window.location.hash || "#/eda");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [truth, setTruth] = useState<Truth | null>(null);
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
    api.truth().then(setTruth);
    reload();
    const t = setInterval(poll, 4000);
    return () => clearInterval(t);
  }, [reload]);

  const scan = useScan(catalog?.generation);
  const route = hash.startsWith("#/manage") ? "manage" : "eda";
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  const focusId = params.get("focus");
  const findingId = params.get("finding");
  const linkRange = parseRange(params);
  const linkView = params.get("view");
  const anomalyId = params.get("anomaly");
  const groupId = params.get("group");
  const attach = (params.get("attach") ?? "").split(",").filter(Boolean);
  const propose = params.get("propose") === "1";
  const nOpen = (scan.scan?.findings ?? []).filter((f) => findingStatus(f, anomalies) === "open").length;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">✋</span> Silver Hand
        </div>
        <nav>
          <a href="#/eda" className={route === "eda" ? "active" : ""}>
            Explore
          </a>
          <a href="#/manage" className={route === "manage" ? "active" : ""}>
            Anomalies <span className="count" title="recorded anomalies, not rejected">{anomalies.filter((a) => a.status !== "rejected").length}</span>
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
        route === "eda" ? (
          <EdaPage catalog={catalog} truth={truth} anomalies={anomalies} focusId={focusId} findingId={findingId} propose={propose} attach={attach} linkRange={linkRange} scan={scan.scan} onCreated={reload} onLinkFindings={(ids, aid) => scan.link(ids, aid)} />
        ) : (
          <ManagePage
            anomalies={anomalies}
            anomaliesLoaded={anomaliesLoaded}
            reload={reload}
            openInEda={(id) => (window.location.hash = `#/eda?focus=${id}`)}
            scan={scan}
            sel={findingId ? { kind: "finding", id: findingId } : anomalyId ? { kind: "anomaly", id: anomalyId } : groupId ? { kind: "group", id: groupId } : null}
            linkRange={linkRange}
            linkView={linkView}
            select={(f, how) => navigate(f ? findingHash("manage", f, how.view) : "#/manage", how.replace)}
            selectAnomaly={(id, how) => navigate(anomalyHash(id), how.replace)}
            selectGroup={(key, how) => navigate(groupHash(key), how.replace)}
            openRange={(r) => navigate(rangeHash(r))}
            proposeRange={(r, ids) => navigate(`${rangeHash(r)}&propose=1&attach=${ids.join(",")}`)}
            openFinding={(f) => navigate(findingHash("eda", f))}
            proposeFinding={(f) => navigate(findingHash("eda", f) + "&propose=1")}
          />
        )
      ) : null}
    </div>
  );
}
