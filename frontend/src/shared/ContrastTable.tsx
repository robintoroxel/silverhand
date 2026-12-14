// Contrast of a window against its reference, one row per column (used by the group view).

import { Fragment, useState } from "react";
import type { ContrastRow } from "../api";
import { DistDetail, DistStrip } from "./Dist";
import { fmtNum, fmtPct } from "../format";

export function ContrastTable({ rows, nSel, onFocus, flagged }: { rows: ContrastRow[]; nSel: number; onFocus: (c: string | null) => void; /** columns a scan finding flagged */ flagged?: Map<string, string> }) {
  const max = Math.max(1, ...rows.map((r) => r.score));
  const [open, setOpen] = useState<string | null>(null);
  const COLS = 9;
  return (
    <table className="grid contrast-table">
      <thead>
        <tr>
          <th>column</th>
          <th>effect</th>
          <th title="Grey: reference · outline: selected · side slots: below / above the usual range, null. Click a row for detail.">
            distribution
          </th>
          <th>median sel.</th>
          <th>median ref.</th>
          <th>Δ</th>
          <th title="Δ / MAD(reference)">robust z</th>
          <th>null % sel / ref</th>
          <th>distinct sel / ref</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const isOpen = open === r.column && !!r.dist;
          return (
            <Fragment key={r.column}>
              <tr
                className={`${r.dist ? "clickable" : ""}${isOpen ? " open" : ""}`}
                onClick={() => r.dist && setOpen(isOpen ? null : r.column)}
                onMouseEnter={() => !r.column.startsWith("(") && onFocus(r.column)}
                onMouseLeave={() => onFocus(null)}
              >
                <td className="mono">
                  {r.dist ? <span className="caret">{isOpen ? "▾" : "▸"}</span> : null}
                  {r.column}
                  {flagged?.has(r.column) ? (
                    <span className="flagged-mark" title={`flagged by the scan: ${flagged.get(r.column)}`}>
                      {" "}
                      ●
                    </span>
                  ) : null}
                </td>
                <td>
                  <div
                    className="bar"
                    title={`score ${r.score.toFixed(2)} (driver: ${r.driver})${r.psi !== undefined ? ` · PSI ${r.psi.toFixed(3)}, ${r.psi_adj!.toFixed(3)} above sampling noise` : ""}`}
                  >
                    <i style={{ width: `${Math.min(100, (Math.log1p(r.score) / Math.log1p(max)) * 100)}%` }} />
                    <span>{r.score >= 100 ? r.score.toExponential(1) : r.score.toFixed(1)}</span>
                    <em>{r.driver === "distribution" ? `PSI ${fmtNum(r.psi_adj, 2)}` : r.driver}</em>
                  </div>
                </td>
                <td className="dist-cell">{r.dist ? <DistStrip dist={r.dist} /> : null}</td>
                {r.kind === "categorical" || r.kind === "boolean" ? (
                  <td colSpan={4} className="mono small">
                    {(r.changes ?? []).slice(0, 3).map((c) => (
                      <span key={c.value} className="change">
                        {JSON.stringify(c.value)}: {fmtPct(c.share_non, 1)} → <b>{fmtPct(c.share_sel, 1)}</b>
                      </span>
                    ))}
                    {r.new_categories ? <span className="warn"> +{r.new_categories} new</span> : null}
                  </td>
                ) : (
                  <>
                    <td className="num">{fmtNum(r.median_sel)}</td>
                    <td className="num">{fmtNum(r.median_non)}</td>
                    <td className="num">{r.kind === "rows" && r.column.includes("rate") ? `×${fmtNum((r.median_sel ?? 0) / (r.median_non || 1), 2)}` : fmtNum(r.delta)}</td>
                    <td className="num">{r.robust_z === null || r.robust_z === undefined ? "–" : fmtNum(r.robust_z, 2)}</td>
                  </>
                )}
                <td className="num">{r.kind === "rows" ? "" : `${fmtPct(r.null_sel, 1)} / ${fmtPct(r.null_non, 1)}`}</td>
                <td className="num">{r.kind === "rows" ? "" : `${r.distinct_sel} / ${r.distinct_non}`}</td>
              </tr>
              {isOpen ? (
                <tr className="dist-row">
                  <td colSpan={COLS}>
                    <DistDetail dist={r.dist!} column={r.column} nSel={nSel} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

