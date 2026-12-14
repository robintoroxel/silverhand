"""Build the four value-check pages from the app's own data.

Reads data/ (the silver tables, meta.json, and scan.json for the scan's findings), aggregates per local day
(and hour, where a page zooms that far) with DuckDB, and writes standalone pages that embed the aggregates:

  value-tides.html   numeric columns: daily quantile ribbons, far-out values, per-device strands
                     (level shift, spread change, extreme values)
  value-strata.html  categorical columns: daily value shares, values that first appear later
                     (category mix, new values)
  null-weave.html    every column: null share per day and hour, per device
                     (null share)
  echoes.html        every table: rows that repeat exactly, and keys that repeat with other content
                     (duplicate rows)

The pages reuse the shared parts in ../visualizations/src (zoomable canvas view, tooltip, panel styles) and
src/vc.js (layout of rows grouped by table, time axis, findings, the detail card).

Usage, from the repository root (needs the Python workspace and generated data):

    uv run python experiments/value-checks/build.py            # all four
    uv run python experiments/value-checks/build.py echoes     # one
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from silverhand_backend.classify import entity_column
from silverhand_backend.store import Store, q

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SHARED = HERE.parent / "visualizations" / "src"
DATA = ROOT / "data"
WARMUP_DAYS = 14
TOP_VALUES = 10
NEW_VALUES = 8


def r4(x: float | None) -> float | None:
    """Four significant digits keep the embedded data small."""
    if x is None or not np.isfinite(x):
        return None
    return float(f"{x:.4g}")


class Ctx:
    def __init__(self) -> None:
        self.store = Store(DATA)
        meta = json.loads((DATA / "meta.json").read_text())
        self.tz = meta.get("reporting_tz", "Europe/Berlin")
        self.day_sql = f"date_trunc('day', timezone('{self.tz}', to_timestamp(_x / 1000)))"
        self.hour_sql = f"date_trunc('hour', timezone('{self.tz}', to_timestamp(_x / 1000)))"
        self.tables = sorted(self.store.tables.values(), key=lambda t: t.order)
        lo = min(t.x_min for t in self.tables)
        hi = max(t.x_max for t in self.tables)
        loc = lambda ms: pd.Timestamp(ms, unit="ms", tz="UTC").tz_convert(self.tz).tz_localize(None)  # noqa: E731
        self.days = pd.date_range(loc(lo).normalize(), loc(hi).normalize(), freq="D")
        self.entity = {t.name: entity_column(t, self.store) for t in self.tables}
        scan_path = DATA / "scan.json"
        self.findings = json.loads(scan_path.read_text()).get("findings", []) if scan_path.exists() else []

    def di(self, s: pd.Series) -> np.ndarray:
        return self.days.get_indexer(pd.DatetimeIndex(s))

    def dense(self, df: pd.DataFrame, col: str, fill: float = 0) -> list:
        a = np.full(len(self.days), fill, dtype=float)
        ix = self.di(df["d"])
        ok = ix >= 0
        a[ix[ok]] = df[col].to_numpy(float)[ok]
        return a

    def day_of(self, ms: float) -> int:
        d = pd.Timestamp(ms, unit="ms", tz="UTC").tz_convert(self.tz).tz_localize(None).normalize()
        return int(np.clip((d - self.days[0]).days, 0, len(self.days) - 1))

    def base(self) -> dict:
        return {
            "tz": self.tz,
            "days": [d.strftime("%Y-%m-%d") for d in self.days],
            "tables": [{"name": t.name, "db": t.database, "schema": t.schema, "rows": t.rows, "entity": self.entity[t.name]} for t in self.tables],
        }

    def finds(self, tests: set[str]) -> list[dict]:
        """The scan's findings of these tests (or that folded one of them in), with their days."""
        out = []
        for f in self.findings:
            hit = [x for x in [f["test"], *[a["test"] for a in f.get("also", [])]] if x in tests]
            if not hit:
                continue
            out.append({
                "id": f["id"], "table": f["table"], "column": f.get("column"), "test": f["test"], "label": f.get("test_label", f["test"]),
                "tests": hit, "sev": f["severity"], "text": f["text"], "entities": f.get("entities"),
                "d0": self.day_of(f["start"]), "d1": self.day_of(f["end"] - 1),
                "dismissed": bool(f.get("dismissed")), "anomaly": f.get("anomaly_id"),
            })
        return out


# ------------------------------------------------------------------ value tides
def tides(c: Ctx) -> dict:
    cols = []
    for t in c.tables:
        ent = c.entity[t.name]
        for col in t.columns:
            if col.role != "value" or col.kind != "numeric":
                continue
            cq = q(col.name)
            v = f"(sign({cq}) * ln(1 + abs({cq})))" if col.log else cq
            g = c.store.df(f"SELECT quantile_cont({v}, [0.25, 0.5, 0.75]) qs FROM {q(t.name)}").iloc[0]["qs"]
            if g is None or g[0] is None:
                continue
            p25, p50, p75 = map(float, g)
            iqr = p75 - p25
            if iqr <= 0:
                iqr = max(abs(p50) * 0.01, 1e-9)
                lo, hi = p25 - 1e-9, p75 + 1e-9
            else:
                lo, hi = p25 - 3 * iqr, p75 + 3 * iqr
            df = c.store.df(
                f"SELECT {c.day_sql} d, count({cq}) n, quantile_cont({v}, [0.05, 0.25, 0.5, 0.75, 0.95]) qs, "
                f"count(*) FILTER (WHERE {v} < {lo!r}) xl, count(*) FILTER (WHERE {v} > {hi!r}) xh, "
                f"arg_max({cq}, abs({v} - {p50!r})) ex FROM {q(t.name)} GROUP BY 1"
            )
            qs = np.full((len(c.days), 5), np.nan)
            ix = c.di(df["d"])
            for i, r in zip(ix, df["qs"]):
                if i >= 0 and r is not None and r[0] is not None:
                    qs[i] = r
            ex = [None] * len(c.days)
            for i, e in zip(ix, df["ex"]):
                if i >= 0 and e is not None:
                    ex[i] = r4(float(e))
            item = {
                "table": t.name, "col": col.name, "log": col.log, "p25": r4(p25), "p50": r4(p50), "p75": r4(p75), "lo": r4(lo), "hi": r4(hi),
                "n": [int(x) for x in c.dense(df, "n")],
                "q": [[r4(x) for x in row] for row in qs.T],  # 5 × days, in the column's own (log) units
                "xl": [int(x) for x in c.dense(df, "xl")], "xh": [int(x) for x in c.dense(df, "xh")], "ex": ex,
            }
            if ent:
                e = q(ent)
                de = c.store.df(f"SELECT {c.day_sql} d, {e}::VARCHAR ent, median({v}) m FROM {q(t.name)} WHERE {e} IS NOT NULL GROUP BY 1, 2")
                ents = sorted(de["ent"].unique())
                item["ents"] = ents
                item["em"] = [[r4(x) if np.isfinite(x) else None for x in c.dense(d, "m", np.nan)] for _, d in sorted(de.groupby("ent"), key=lambda kv: ents.index(kv[0]))]
            cols.append(item)
    return {**c.base(), "cols": cols, "findings": c.finds({"level", "spread", "extremes"})}


# ------------------------------------------------------------------ value strata
def strata(c: Ctx) -> dict:
    cols = []
    warm = c.days[0] + pd.Timedelta(days=WARMUP_DAYS)
    for t in c.tables:
        rows = c.store.df(f"SELECT {c.day_sql} d, count(*) n FROM {q(t.name)} GROUP BY 1")
        rows_d = c.dense(rows, "n")
        for col in t.columns:
            if col.role != "value" or col.kind not in ("categorical", "boolean"):
                continue
            cq = q(col.name)
            df = c.store.df(f"SELECT {c.day_sql} d, CAST({cq} AS VARCHAR) v, count(*) n FROM {q(t.name)} WHERE {cq} IS NOT NULL GROUP BY 1, 2")
            if df.empty:
                continue
            tot = df.groupby("v")["n"].sum().sort_values(ascending=False)
            first = df.groupby("v")["d"].min()
            top = list(tot.index[:TOP_VALUES])
            new = [v for v in tot.index if first[v] >= warm and v not in top][:NEW_VALUES]
            keep = top + new
            vals = []
            for v in keep:
                d = df[df["v"] == v]
                vals.append({"v": v, "total": int(tot[v]), "first": int(c.days.get_loc(pd.Timestamp(first[v]).normalize())), "new": bool(first[v] >= warm), "n": [int(x) for x in c.dense(d, "n")]})
            other = df[~df["v"].isin(keep)].groupby("d", as_index=False)["n"].sum()
            other_new = df[(~df["v"].isin(keep)) & df["v"].map(lambda v: first[v] >= warm)]
            cols.append({
                "table": t.name, "col": col.name, "kind": col.kind, "distinct": int(len(tot)),
                "rows": [int(x) for x in rows_d], "values": vals,
                "other": [int(x) for x in c.dense(other, "n")] if not other.empty else [0] * len(c.days),
                "other_distinct": int(len(tot) - len(keep)), "other_new": int(other_new["v"].nunique()),
            })
    return {**c.base(), "warmup": WARMUP_DAYS, "cols": cols, "findings": c.finds({"mix", "new values"})}


# ------------------------------------------------------------------ null weave
def weave(c: Ctx) -> dict:
    out = []
    h0 = c.days[0]
    nh = len(c.days) * 24
    for t in c.tables:
        cols = [col for col in t.columns if col.role != "x"]
        sel = ", ".join(f"count(*) - count({q(col.name)}) AS {q('k_' + col.name)}" for col in cols)
        d = c.store.df(f"SELECT {c.day_sql} d, count(*) n, {sel} FROM {q(t.name)} GROUP BY 1")
        h = c.store.df(f"SELECT {c.hour_sql} d, count(*) n, {sel} FROM {q(t.name)} GROUP BY 1")
        hix = ((pd.DatetimeIndex(h["d"]) - h0) / pd.Timedelta(hours=1)).to_numpy().astype(int)
        hn = np.zeros(nh)
        ok = (hix >= 0) & (hix < nh)
        hn[hix[ok]] = h["n"].to_numpy(float)[ok]
        ent = c.entity[t.name]
        ents, edf = None, None
        if ent:
            e = q(ent)
            edf = c.store.df(f"SELECT {c.day_sql} d, {e}::VARCHAR ent, count(*) n, {sel} FROM {q(t.name)} WHERE {e} IS NOT NULL GROUP BY 1, 2")
            ents = sorted(edf["ent"].unique())
        tcols = []
        for col in cols:
            k = c.dense(d, "k_" + col.name)
            if k.sum() == 0:
                tcols.append({"col": col.name, "never": True})
                continue
            hk = np.zeros(nh)
            hk[hix[ok]] = h["k_" + col.name].to_numpy(float)[ok]
            nz = np.nonzero(hk)[0]
            item = {"col": col.name, "k": [int(x) for x in k], "hk": [[int(i), int(hk[i])] for i in nz]}
            if ent and col.name != ent:
                item["ek"] = [[int(x) for x in c.dense(g, "k_" + col.name)] for _, g in sorted(edf.groupby("ent"), key=lambda kv: ents.index(kv[0]))]
            tcols.append(item)
        rec = {"table": t.name, "n": [int(x) for x in c.dense(d, "n")], "hn": [int(x) for x in hn], "cols": tcols}
        if ents:
            rec["ents"] = ents
            rec["en"] = [[int(x) for x in c.dense(g, "n")] for _, g in sorted(edf.groupby("ent"), key=lambda kv: ents.index(kv[0]))]
        out.append(rec)
    return {**c.base(), "weave": out, "findings": c.finds({"nulls"})}


# ------------------------------------------------------------------ echoes
def echoes(c: Ctx) -> dict:
    out = []
    h0 = c.days[0]
    nh = len(c.days) * 24
    for t in c.tables:
        allc = ", ".join(q(col.name) for col in t.columns)
        keyc = ", ".join(q(k) for k in t.key)
        base = c.store.df(f"SELECT {c.day_sql} d, count(*) n FROM {q(t.name)} GROUP BY 1")
        # exact copies: rows identical in every column, within a day; how many copies each has
        ex = c.store.df(
            f"WITH g AS (SELECT {c.day_sql} d, count(*) k FROM {q(t.name)} GROUP BY 1, {allc} HAVING count(*) > 1) "
            f"SELECT d, sum(k - 1) dup, count(*) FILTER (WHERE k = 2) c2, count(*) FILTER (WHERE k = 3) c3, "
            f"count(*) FILTER (WHERE k = 4) c4, count(*) FILTER (WHERE k >= 5) c5, max(k) kmax FROM g GROUP BY 1"
        )
        # the same key more than once in a day (exact copies included; the page subtracts them)
        kd = c.store.df(
            f"WITH g AS (SELECT {c.day_sql} d, count(*) k FROM {q(t.name)} GROUP BY 1, {keyc} HAVING count(*) > 1) "
            f"SELECT d, sum(k - 1) kdup FROM g GROUP BY 1"
        )
        hd = c.store.df(
            f"WITH g AS (SELECT {c.hour_sql} h, count(*) k FROM {q(t.name)} GROUP BY 1, {allc} HAVING count(*) > 1) "
            f"SELECT h, sum(k - 1) dup FROM g GROUP BY 1"
        )
        hx = np.zeros(nh)
        if not hd.empty:
            hix = ((pd.DatetimeIndex(hd["h"]) - h0) / pd.Timedelta(hours=1)).to_numpy().astype(int)
            ok = (hix >= 0) & (hix < nh)
            hx[hix[ok]] = hd["dup"].to_numpy(float)[ok]
        hr = c.store.df(f"SELECT {c.hour_sql} h, count(*) n FROM {q(t.name)} GROUP BY 1")
        hn = np.zeros(nh)
        hix = ((pd.DatetimeIndex(hr["h"]) - h0) / pd.Timedelta(hours=1)).to_numpy().astype(int)
        ok = (hix >= 0) & (hix < nh)
        hn[hix[ok]] = hr["n"].to_numpy(float)[ok]
        dn = lambda df, col: [int(x) for x in c.dense(df, col)] if not df.empty else [0] * len(c.days)  # noqa: E731
        out.append({
            "table": t.name, "key": t.key, "n": dn(base, "n"), "dup": dn(ex, "dup"), "kdup": dn(kd, "kdup"),
            "c": [dn(ex, f"c{i}") for i in (2, 3, 4, 5)], "kmax": dn(ex, "kmax"),
            "hn": [int(x) for x in hn], "hd": [[int(i), int(hx[i])] for i in np.nonzero(hx)[0]],
        })
    return {**c.base(), "echoes": out, "findings": c.finds({"duplicates"})}


# ------------------------------------------------------------------ pages
PAGES = {"value-tides": tides, "value-strata": strata, "null-weave": weave, "echoes": echoes}
HEAD = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n'


def main(names: list[str]) -> None:
    c = Ctx()
    read = lambda p: Path(p).read_text(encoding="utf-8")  # noqa: E731
    parts = {"/*COMMON_CSS*/": read(SHARED / "common.css"), "/*UI_JS*/": read(SHARED / "ui.js"), "/*VC_JS*/": read(HERE / "src" / "vc.js"), "/*VC_CSS*/": read(HERE / "src" / "vc.css")}
    for name in names or list(PAGES):
        data = json.dumps(PAGES[name](c), separators=(",", ":"), allow_nan=False)
        s = read(HERE / "src" / f"{name}.html")
        for k, v in parts.items():
            s = s.replace(k, v)
        s = s.replace("/*DATA*/null", data)
        (HERE / f"{name}.html").write_text(HEAD + s, encoding="utf-8")
        print(f"built {name}.html  {len(s) / 1e6:.2f} MB")


if __name__ == "__main__":
    main([a.replace(".html", "") for a in sys.argv[1:]])
