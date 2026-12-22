"""Keys over time: how each key column is numbered, and when that changes (Keys page).

One panel per column of whole numbers that identifies something: periods across, the value up, rows per cell. Learned
from the values and meta.json's keys, never from a column's name:

- What a column is. `key`: the table's single-column key; a row breaks it (is "red") when its number was used by an
  earlier row. `ref`: its values are found in another table's key; a row is red when no row there has its number.
  `entity`: what a versioned table's rows are about (its key without the time). `id`: an id that refers to nothing found.
- Bands. A few far-off numbers would squash all others into one row of pixels, so the axis is cut at each gap that
  takes up GAP_SHARE of it, and every range gets its own band.
- Shape. How the column is numbered (KINDS), per phase: phases end where the values' range moves abruptly.
- Findings. Numbers that start again, another kind of numbering, a range that appears: none needs a red row.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

from . import values
from .shapes import _ms, page_grain, periods
from .store import ColumnInfo, Store, TableInfo, q

MIN_DISTINCT = 100
REF_SHARE = 0.9  # of a column's distinct values are in the key it refers to
SPARSE = 0.5  # a key that fills at most this share of a range: finding all values in it is no coincidence
GAP_SHARE = 0.2  # of the axis, for a gap that is cut out of it
MAX_BANDS = 6
SCAN_BINS = 1024
ROWS = 60  # cells up a panel
MIN_ROWS = 10  # for the smallest band
FINE = 16  # parts of a cell, to see how thin a line is
SIDE_PERIODS = 7  # before and after a possible change: at least so many periods with rows …
SIDE_ROWS = 100  # … and rows
JUMP = 0.25  # of the band, for the values' range to move by abruptly
STEADY = 0.5  # a band with rows in this share of the periods is part of the numbering
KINDS = ("counter", "spread", "block", "stripes", "ranges")


@dataclass
class Band:
    lo: int
    hi: int
    n: int
    rows: int = 0  # cells up


def _num(c: str) -> str:
    return f"{q(c)}::BIGINT"


def whole(store: Store, t: TableInfo, c: ColumnInfo) -> int:
    """The distinct values of a column of whole numbers; 0 for any other."""
    if c.kind != "numeric" or c.min is None or c.max is None or max(abs(c.min), abs(c.max)) >= 2**62:
        return 0
    cq = q(c.name)
    r = store.df(f"SELECT count(DISTINCT {cq}) d, count(*) FILTER (WHERE {cq} <> floor({cq}) OR NOT isfinite({cq}::DOUBLE)) f FROM {q(t.name)}").iloc[0]
    return 0 if r["f"] else int(r["d"])


def entity(t: TableInfo) -> str | None:
    """The one column a table's rows are about: its key, without the time of a versioned table."""
    k = [c for c in t.key if c != t.x]
    return k[0] if len(k) == 1 else None


def bands(store: Store, t: TableInfo, c: str) -> list[Band]:
    """The column's ranges, lowest first: cut at every gap that takes up GAP_SHARE of what is left of the axis."""
    v = _num(c)

    def scan(lo: int, hi: int) -> list[tuple[int, int, int]]:
        w = max(1, -(-(hi - lo + 1) // SCAN_BINS))
        df = store.df(f"SELECT ({v} - {lo}) // {w} b, min({v}) a, max({v}) z, count(*) n FROM {q(t.name)} WHERE {v} BETWEEN {lo} AND {hi} GROUP BY 1 ORDER BY 1")
        return [(int(a), int(z), int(n)) for a, z, n in zip(df["a"], df["z"], df["n"])]

    r = store.df(f"SELECT min({v}) a, max({v}) z FROM {q(t.name)}").iloc[0]
    parts = [scan(int(r["a"]), int(r["z"]))]
    while len(parts) < MAX_BANDS:
        axis = sum(p[-1][1] - p[0][0] + 1 for p in parts)
        gap, i, j = max(((p[j][0] - p[j - 1][1], i, j) for i, p in enumerate(parts) for j in range(1, len(p))), default=(0, 0, 0))
        if gap < 2 or gap < GAP_SHARE * axis:
            break
        # each side is read again: what was one bin of a long axis may hold a gap of its own
        a, z = parts[i][:j], parts[i][j:]
        parts[i : i + 1] = [scan(a[0][0], a[-1][1]), scan(z[0][0], z[-1][1])]
    out = [Band(p[0][0], p[-1][1], sum(x[2] for x in p)) for p in parts]
    if len(out) == 1:
        out[0].rows = min(ROWS, out[0].hi - out[0].lo + 1)
        return out
    total = sum(b.n for b in out)
    free = ROWS - MIN_ROWS * len(out)
    for b in out:
        b.rows = max(1, min(b.hi - b.lo + 1, MIN_ROWS + round(free * b.n / total)))
    return out


def reference(store: Store, t: TableInfo, c: ColumnInfo, distinct: int, keys: list[tuple[TableInfo, str, int]]) -> dict[str, Any] | None:
    """The smallest other table's key that holds at least REF_SHARE of the column's distinct values.

    Small numbers are found in any key that counts 1 … N, so a column meta.json does not call an id needs more: the key
    is sparse where the values lie, or the column uses nearly every number of the key and nothing just beyond it.
    """
    for o, k, size in sorted(keys, key=lambda x: x[2]):
        if o.name == t.name or size < REF_SHARE * distinct * REF_SHARE:
            continue
        r = store.df(
            f"WITH v AS (SELECT DISTINCT {_num(c.name)} v FROM {q(t.name)} WHERE {q(c.name)} IS NOT NULL), "
            f"k AS (SELECT DISTINCT {_num(k)} v FROM {q(o.name)} WHERE {q(k)} IS NOT NULL), "
            f"m AS (SELECT v.v, k.v IS NOT NULL hit FROM v LEFT JOIN k ON v.v = k.v), "
            f"e AS (SELECT min(v) lo, max(v) hi, count(*) n FROM m WHERE hit) "
            f"SELECT e.n, e.lo, e.hi, (SELECT count(*) FROM k WHERE v BETWEEN e.lo AND e.hi) inside, "
            f"(SELECT count(*) FROM m WHERE NOT hit AND v BETWEEN e.lo - (e.hi - e.lo) AND e.hi + (e.hi - e.lo)) near FROM e"
        ).iloc[0]
        n = int(r["n"])
        if n < REF_SHARE * distinct:
            continue
        fills = int(r["inside"]) / (int(r["hi"]) - int(r["lo"]) + 1)
        uses = n / size
        if c.role != "id" and fills > SPARSE and not (uses >= REF_SHARE and int(r["near"]) <= 0.01 * n):
            continue
        return {"table": o.name, "column": k, "share": round(n / distinct, 4), "uses": round(uses, 4)}
    return None


def _red(t: TableInfo, c: str, mode: str, ref: dict[str, Any] | None) -> tuple[str, str]:
    """A join and a condition for the rows that break the column's rule."""
    v = _num(c)
    if mode == "key":
        return (f"LEFT JOIN (SELECT {v} kv, min(_rid) first FROM {q(t.name)} WHERE {q(c)} IS NOT NULL GROUP BY 1 HAVING count(*) > 1) d ON {v} = d.kv", "d.kv IS NOT NULL AND _rid > d.first")
    if mode == "ref" and ref:
        return (f"LEFT JOIN (SELECT DISTINCT {_num(ref['column'])} kv FROM {q(ref['table'])}) d ON {v} = d.kv", "d.kv IS NULL")
    return "", "false"


def _quantiles(h: np.ndarray) -> np.ndarray:
    """q05, q50 and q95 of a histogram over 0 … 1."""
    cum = np.cumsum(h)
    return (np.searchsorted(cum, np.array([0.05, 0.5, 0.95]) * cum[-1]) + 0.5) / len(h)


def _even(f: np.ndarray) -> np.ndarray:
    """Rows per period and part of the band, no period with more weight than the median one: one busy day is no change."""
    n = f.sum(axis=1)
    if not n.any():
        return f
    return f * np.minimum(1, np.median(n[n > 0]) / np.maximum(n, 1))[:, None]


def changes(f: np.ndarray) -> list[int]:
    """The periods from which the values' range is another one: f is rows per period and part of the band (_even)."""
    live = np.flatnonzero(f.sum(axis=1))
    if len(live) < 2 * SIDE_PERIODS:
        return []
    cum = np.vstack([np.zeros(f.shape[1]), np.cumsum(f[live], axis=0)])
    tot = cum.sum(axis=1)
    score = np.zeros(len(live))
    for i in range(SIDE_PERIODS, len(live) - SIDE_PERIODS + 1):
        a = min(i - SIDE_PERIODS, int(np.searchsorted(tot, tot[i] - SIDE_ROWS, side="right")) - 1)
        b = max(i + SIDE_PERIODS, int(np.searchsorted(tot, tot[i] + SIDE_ROWS)))
        if a < 0 or b > len(live):
            continue
        before, after = _quantiles(cum[i] - cum[a]), _quantiles(cum[b] - cum[i])
        score[i] = np.abs(after - before).max()
    out: list[int] = []
    for i in np.argsort(-score, kind="stable"):
        if score[i] < JUMP:
            break
        if all(abs(i - j) > 2 * SIDE_PERIODS for j in out):
            out.append(int(i))
    return [int(live[i]) for i in sorted(out)]


def kind_of(f: np.ndarray, striped: bool) -> str:
    """How a phase is numbered, from its rows per period and part of the band."""
    if striped:
        return "stripes"
    live = np.flatnonzero(f.sum(axis=1))
    # at most 24 stretches of equal rows, so that a sparse table has enough in each
    cum = np.cumsum(f[live].sum(axis=1))
    parts = max(3, min(24, len(live), int(cum[-1] // 30)))
    at = np.minimum(((cum - 1) * parts // cum[-1]).astype(int), parts - 1)
    qs = np.array([_quantiles(f[live][at == p].sum(axis=0)) for p in range(parts) if (at == p).any()])
    if len(qs) < 3:
        return "block"
    x = np.arange(len(qs))
    lo, mid, hi = qs.T
    reach = hi.max() - lo.min()
    width = float(np.median(hi - lo))

    def rises(y: np.ndarray) -> bool:
        return y.std() > 0 and float(np.corrcoef(x, y)[0, 1]) > 0.9

    if rises(mid) and rises(lo) and width < 0.5 * reach:
        return "counter"
    if rises(hi) and hi[-1] - hi[0] > 0.2 * reach and lo[-1] - lo[0] < 0.5 * (hi[-1] - hi[0]):
        return "spread"
    return "block"


def striped(store: Store, t: TableInfo, c: str, b: Band, distinct: int) -> bool:
    """Whether the values come in blocks with gaps between: bins that evenly spread values would all fill are half empty."""
    bins = min(4096, distinct // 8)
    if bins < 12:
        return False
    v = _num(c)
    w = max(1, -(-(b.hi - b.lo + 1) // bins))
    n = store.df(f"SELECT count(DISTINCT ({v} - {b.lo}) // {w}) n FROM {q(t.name)} WHERE {v} BETWEEN {b.lo} AND {b.hi}").iloc[0]["n"]
    return bool(n < 0.5 * ((b.hi - b.lo) // w + 1))


def panel(store: Store, t: TableInfo, c: ColumnInfo, mode: str, ref: dict[str, Any] | None, distinct: int, g: values.Grid) -> dict[str, Any]:
    bs = bands(store, t, c.name)
    v = _num(c.name)
    join, red = _red(t, c.name, mode, ref)
    case = " ".join(f"WHEN v <= {b.hi} THEN {i}" for i, b in enumerate(bs))
    part = " ".join(f"WHEN {i} THEN (v - {b.lo})::HUGEINT * {b.rows * FINE} // {b.hi - b.lo + 1}" for i, b in enumerate(bs))
    df = store.df(
        f"SELECT p, band, (CASE band {part} END)::INTEGER part, count(*) n, count(*) FILTER (WHERE red) k FROM ("
        f"SELECT p, v, red, CASE {case} END band FROM (SELECT {g.sql} p, {v} v, {red} red FROM {q(t.name)} {join} WHERE {q(c.name)} IS NOT NULL)) GROUP BY 1, 2, 3"
    )
    df["i"] = g.index(df["p"])
    df = df[df["i"] >= 0]
    periods_n = len(g.loc)
    active = max(1, df["i"].nunique())
    out_bands, cells, base = [], [], 0
    fine: list[np.ndarray] = []
    for j, b in enumerate(bs):
        d = df[df["band"] == j]
        f = np.zeros((periods_n, b.rows * FINE))
        np.add.at(f, (d["i"].to_numpy(), d["part"].to_numpy()), d["n"].to_numpy())
        fine.append(f)
        y = d.assign(y=base + d["part"] // FINE).groupby(["i", "y"], as_index=False)[["n", "k"]].sum()
        cells.append(y)
        on = np.flatnonzero(f.sum(axis=1))
        out_bands.append({
            "lo": b.lo, "hi": b.hi, "rows": b.rows, "count": int(d["n"].sum()), "red": int(d["k"].sum()),
            "first": int(on[0]) if len(on) else None, "last": int(on[-1]) if len(on) else None,
            "steady": bool(len(on) >= STEADY * active),
        })
        base += b.rows
    cell = pd.concat(cells).sort_values(["i", "y"])
    main = max(range(len(bs)), key=lambda j: out_bands[j]["count"])
    f = _even(fine[main])
    stripes = striped(store, t, c.name, bs[main], distinct)
    many = sum(b["steady"] for b in out_bands) > 1
    live = np.flatnonzero(f.sum(axis=1))
    phases: list[dict[str, Any]] = []
    findings: list[dict[str, Any]] = []
    span = bs[main].hi - bs[main].lo + 1
    if len(live):
        ends = [int(live[0]), *([] if stripes else changes(f)), int(live[-1]) + 1]
        for a, z in zip(ends, ends[1:]):
            now = {"from": a, "to": z - 1, "kind": kind_of(f[a:z], stripes)}
            if not phases:
                phases.append(now)
                continue
            was = phases[-1]
            sides = [x[np.flatnonzero(x.sum(axis=1))] for x in (f[was["from"] : a], f[a:z])]
            up, down = _quantiles(sides[0][-SIDE_PERIODS:].sum(axis=0)), _quantiles(sides[1][:SIDE_PERIODS].sum(axis=0))
            back = down[1] < up[1]
            if was["kind"] == now["kind"] == "counter" and not back:
                was["to"] = z - 1  # it only counted faster for a while
                continue
            what = "restart" if was["kind"] == "counter" and back else "kind" if was["kind"] != now["kind"] else "level"
            old, new = (up[2], down[0]) if what == "restart" else (up[1], down[1])
            findings.append({"what": what, "i": a, "last": z - 1, "band": main, "before": was["kind"], "after": now["kind"],
                             "from": int(bs[main].lo + old * span), "value": int(bs[main].lo + new * span)})
            phases.append(now)
    for j, b in enumerate(out_bands):
        if j != main and not b["steady"] and b["first"] is not None:
            findings.append({"what": "range", "i": b["first"], "last": b["last"], "band": j, "lo": b["lo"], "hi": b["hi"], "rows": b["count"]})
    findings.sort(key=lambda x: x["i"])
    kinds = [p["kind"] for p in phases]
    return {
        "table": t.name, "column": c.name, "mode": mode, "ref": ref, "distinct": distinct,
        "count": int(cell["n"].sum()), "red": int(cell["k"].sum()),
        "kind": "ranges" if many else (kinds[0] if kinds else "block"), "phases": phases, "findings": findings, "bands": out_bands,
        "cells": cell[["i", "y", "n", "k"]].to_numpy().astype(int).ravel().tolist(),
    }


def profile(store: Store, tz: str) -> dict[str, Any]:
    """Every key column of every table on one period grid, the one of Value Shapes."""
    if not store.tables:
        return {"grain": "day", "tz": tz, "starts": [], "ends": [], "labels": [], "columns": []}
    grain = page_grain(store)
    loc = periods(store, tz, grain)
    step = {"day": pd.DateOffset(days=1), "week": pd.DateOffset(days=7), "month": pd.DateOffset(months=1)}[grain]
    g = values.Grid(f"date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000)))", loc)
    tables = sorted(store.tables.values(), key=lambda t: t.order)
    size = {(t.name, c.name): whole(store, t, c) for t in tables for c in t.columns}
    keys = [(t, k, size[t.name, k]) for t in tables if (k := entity(t)) and size.get((t.name, k), 0) >= MIN_DISTINCT]
    out = []
    for t in tables:
        for c in t.columns:
            d = size[t.name, c.name]
            if d < MIN_DISTINCT:
                continue
            ref = None
            if t.key == [c.name]:
                mode = "key"
            elif entity(t) == c.name:
                mode = "entity"
            elif ref := reference(store, t, c, d, keys):
                mode = "ref"
            elif c.role == "id":
                mode = "id"
            else:
                continue
            out.append(panel(store, t, c, mode, ref, d, g))
    return {
        "grain": grain, "tz": tz, "starts": _ms(loc, tz), "ends": _ms(loc + step, tz),
        "labels": [d.strftime("%Y-%m-%d") for d in loc], "columns": out,
    }
