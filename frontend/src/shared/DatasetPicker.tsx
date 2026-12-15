// The dataset switch in the header: every dataset under data/, with its size, span and which findings dominate.
// Choosing one reloads the page on it (see switchDataset in api.ts).

import { useEffect, useRef, useState } from "react";
import { api, switchDataset, type Catalog, type DatasetInfo } from "../api";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function DatasetPicker({ catalog }: { catalog: Catalog | null }) {
  const [list, setList] = useState<DatasetInfo[]>([]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api
      .datasets()
      .then((r) => setList(r.datasets))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  const cur = list.find((d) => d.name === catalog?.dataset);
  const rows = catalog ? catalog.tables.reduce((a, t) => a + t.rows, 0) : 0;
  const summary = catalog ? (
    <span title={catalog.tables.map((t) => `${t.database ?? "default"}.${t.schema ?? "main"}.${t.name}: ${t.rows.toLocaleString()} rows`).join("\n")}>
      {new Set(catalog.tables.map((t) => t.database ?? "default")).size} databases · {catalog.tables.length} tables · {compact.format(rows)} rows
    </span>
  ) : null;
  if (list.length <= 1)
    return (
      <span className="muted small">
        {summary} {catalog ? <>· data {catalog.generation.toString(16).padStart(12, "0").slice(0, 7)}</> : null}
      </span>
    );
  return (
    <div className="ds-picker" ref={ref}>
      <button className={open ? "ds-button active" : "ds-button"} onClick={() => setOpen((o) => !o)} title="Switch to another dataset">
        <span className="ds-label">dataset</span> <b>{cur?.title ?? catalog?.dataset ?? "…"}</b> <span className="muted small">{summary}</span> ▾
      </button>
      {open ? (
        <div className="ds-menu" role="menu">
          {list.map((d) => (
            <button
              key={d.name}
              role="menuitemradio"
              aria-checked={d.name === catalog?.dataset}
              className={d.name === catalog?.dataset ? "ds-item current" : "ds-item"}
              onClick={() => (d.name === catalog?.dataset ? setOpen(false) : switchDataset(d.name))}
            >
              <div className="ds-head">
                <b>{d.title}</b>
                <span className="muted small">
                  {d.rows != null ? `${compact.format(d.rows)} rows` : ""}
                  {d.tables != null ? ` · ${d.tables} tables` : ""}
                  {d.span ? ` · ${d.span}` : ""} · {d.tz}
                </span>
                {d.name === catalog?.dataset ? <span className="ds-on">open</span> : null}
              </div>
              <div className="small">{d.description}</div>
              {d.dominant.length ? (
                <div className="ds-dom">
                  <span className="muted small">mostly</span>
                  {d.dominant.map((x) => (
                    <span key={x} className="chip plain">
                      {x}
                    </span>
                  ))}
                </div>
              ) : null}
            </button>
          ))}
          <div className="muted small ds-foot">
            Each dataset keeps its own recorded anomalies, scan results and dismissals. Generate them with <code>uv run silverhand-synth --dataset all</code>.
          </div>
        </div>
      ) : null}
    </div>
  );
}
