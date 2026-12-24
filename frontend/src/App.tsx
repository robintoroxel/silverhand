import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, settleDataset, type Catalog } from "./api";
import { DatasetPicker } from "./shared/DatasetPicker";
import { DailyCounts } from "./pages/DailyCounts";
import { Duplicates } from "./pages/Duplicates";
import { KeysOverTime } from "./pages/KeysOverTime";
import { Relations } from "./pages/Relations";
import { ValueShapes } from "./pages/ValueShapes";
import { WeekdayPatterns } from "./pages/WeekdayPatterns";
import { dayOf, navigate, parseSeg, parseSpan, parseWin, type Win } from "./links";
import { NOWHERE, pageLink, remember, type PlaceContext, type Route } from "./place";
import { parseRef } from "./shared/reference";
import { LoadingNote } from "./shared/LoadingNote";
import { ChangelogDialog } from "./shared/ChangelogDialog";

const VERSION = "0.18.0";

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
  const [err, setErr] = useState<string | null>(null);
  const [dsTz, setDsTz] = useState<string | null>(null);
  const [changelog, setChangelog] = useState(false);
  const closeChangelog = useCallback(() => setChangelog(false), []);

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
        t = setInterval(poll, 4000);
      });
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const route: Route = hash.startsWith("#/shapes") ? "shapes" : hash.startsWith("#/keys") ? "keys" : hash.startsWith("#/duplicates") ? "dupes" : hash.startsWith("#/relations") ? "relations" : /^#\/(weekdays|loom)/.test(hash) ? "loom" : "counts";
  const params = new URLSearchParams(hash.split("?")[1] ?? "");

  // the table, day and window the header links carry from page to page (place.ts)
  const tz = dsTz ?? "UTC";
  const placeCtx = useMemo<PlaceContext>(() => {
    const ts = catalog?.tables ?? [];
    const span: [string, string] | null = ts.length ? [dayOf(Math.min(...ts.map((t) => t.x_min)), tz), dayOf(Math.max(...ts.map((t) => t.x_max)), tz)] : null;
    return { tz, span };
  }, [catalog, tz]);
  const place = useRef({ key: "", at: NOWHERE });
  if (catalog && place.current.key !== hash) place.current = { key: hash, at: remember(place.current.at, route, params, placeCtx) };
  /** The current page's own link opens it afresh, as it always did; the others go to the same place. */
  const linkTo = (page: Route, bare: string) => (route === page ? bare : pageLink(page, place.current.at, placeCtx));
  /** The time in view changes with every frame of a zoom: kept without drawing the header again, read when a link is followed. */
  const onSpan = useCallback((span: Win | null) => {
    place.current.at = { ...place.current.at, span };
  }, []);
  const follow = (page: Route, bare: string) => (e: React.MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(linkTo(page, bare));
  };
  // what every diagram page shares besides its own cell (links.ts)
  const shared = { win: parseWin(params), seg: parseSeg(params.get("seg")), split: params.get("split"), against: parseRef(params.get("ref")), span: parseSpan(params), onSpan };

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">✋</span> Silver Hand <button className="version" title="What changed in each version" onClick={() => setChangelog(true)}>
            {VERSION}
          </button>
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
          <a href={linkTo("keys", "#/keys")} onClick={follow("keys", "#/keys")} className={route === "keys" ? "active" : ""}>
            Keys
          </a>
          <a href={linkTo("dupes", "#/duplicates")} onClick={follow("dupes", "#/duplicates")} className={route === "dupes" ? "active" : ""}>
            Duplicates
          </a>
          <a href={linkTo("relations", "#/relations")} onClick={follow("relations", "#/relations")} className={route === "relations" ? "active" : ""}>
            Relations
          </a>
        </nav>
        <span className="spacer" />
        <DatasetPicker catalog={catalog} />
      </header>
      {changelog ? <ChangelogDialog current={VERSION} onClose={closeChangelog} /> : null}
      {err && !catalog ? (
        <div className="empty">
          Can't reach the API ({err}). Start it with <code>uv run silverhand-api</code>, and generate data with <code>uv run silverhand-synth</code>.
        </div>
      ) : null}
      {!err && !catalog ? (
        <div className="app-wait">
          <LoadingNote>Opening the dataset…</LoadingNote>
        </div>
      ) : null}
      {catalog && catalog.tables.length === 0 ? (
        <div className="empty">
          No silver tables found. Run <code>uv run silverhand-synth</code>.
        </div>
      ) : null}
      {catalog && catalog.tables.length > 0 ? (
        route === "counts" ? (
          <DailyCounts catalog={catalog} table={params.get("table")} day={params.get("day")} pick={params.get("pick")} {...shared} />
        ) : route === "loom" ? (
          <WeekdayPatterns
            catalog={catalog}
            table={params.get("table")}
            day={params.get("day")}
            hour={params.get("hour") != null && params.get("hour") !== "" ? Number(params.get("hour")) : null}
            {...shared}
          />
        ) : route === "dupes" ? (
          <Duplicates catalog={catalog} table={params.get("table")} keyCols={params.get("key")} pattern={params.get("differs")} on={params.get("on")} seg={shared.seg} />
        ) : route === "relations" ? (
          <Relations catalog={catalog} table={params.get("table")} rel={params.get("rel")} on={params.get("on")} />
        ) : route === "keys" ? (
          <KeysOverTime catalog={catalog} table={params.get("table")} column={params.get("column")} day={params.get("day")} {...shared} />
        ) : (
          <ValueShapes
            catalog={catalog}
            table={params.get("table")}
            column={params.get("column")}
            day={params.get("day")}
            {...shared}
          />
        )
      ) : null}
    </div>
  );
}
