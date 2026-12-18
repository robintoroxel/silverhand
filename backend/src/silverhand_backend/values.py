"""What fits each column type on the Value Shapes page, per period, next to the shapes of shapes.py.

- Numbers: the median with the middle 50 % and 90 % of the values, and how many lie far outside the column's range.
- Timestamps, and text that holds dates: hour of day, day of month, precision, and the lag to the table's other
  timestamps (as bands, like a number, in seconds).
- Every type: values (so nulls) and distinct values.

No semantics, as in shapes.py: scales, ranges and what counts as a date are learned from the column itself.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

from .store import ColumnInfo, Store, TableInfo, q

QS = (0.05, 0.25, 0.5, 0.75, 0.95)
FENCE = 3.0  # × IQR beyond the quartiles: the scan's `extremes` rule
USUAL_PERIODS = 0.5  # as USUAL_DAYS in shapes.py
LOG_RATIO = 30.0  # positive values whose p95 is this many times their p5 are read on a log scale
DATE_COVER = 0.9  # text is a date column when this share of its values parses as one
DAY_ONLY = 0.9  # this share of values at midnight: a date, without a time of day
EXACT_DISTINCT_ROWS = 3_000_000  # larger tables count distinct values approximately (± 2 %)
OPEN_END = "TIMESTAMP '9000-01-01'"  # later is "no end" (9999-12-31), not a time to measure a lag to
PRECISIONS = ["finer than a minute", "whole minute", "whole hour", "midnight", "midnight on the 1st"]
DATE_FORMATS = ["%d.%m.%Y", "%d/%m/%Y", "%m/%d/%Y"]


@dataclass
class Grid:
    """The page's periods: the SQL of a row's period, and its index."""

    sql: str
    loc: pd.DatetimeIndex

    def index(self, b: pd.Series) -> np.ndarray:
        return self.loc.get_indexer(pd.DatetimeIndex(b))


def _slog(v: float) -> float:
    return float(np.sign(v) * np.log1p(abs(v)))


def _unslog(v: float) -> float:
    return float(np.sign(v) * np.expm1(abs(v)))


@dataclass
class Range:
    """The range a numeric expression's values usually lie in; beyond [lo, hi] a value is extreme."""

    log: bool
    lo: float
    hi: float
    q: list[float]


def usual_range(store: Store, t: TableInfo, expr: str, g: Grid, log: bool = False) -> Range | None:
    d = store.df(
        f"SELECT {g.sql} b, min({expr}) mn, max({expr}) mx FROM {q(t.name)} WHERE {expr} IS NOT NULL AND isfinite({expr}) AND _x IS NOT NULL GROUP BY 1")
    if d.empty:
        return None
    r = store.df(f"SELECT quantile_cont({expr}, {list(QS)}) qs FROM {q(t.name)} WHERE {expr} IS NOT NULL AND isfinite({expr}) AND _x IS NOT NULL")["qs"].iloc[0]
    p5, p25, p50, p75, p95 = (float(v) for v in r)
    log = log or (p5 > 0 and p95 / p5 > LOG_RATIO)
    f, inv = (_slog, _unslog) if log else (float, float)
    a, b = f(p25), f(p75)
    # more than half of the values alike: measure by the middle 90 %, else by 1 % of the value itself
    iqr = (b - a) or (f(p95) - f(p5)) or max(abs(a) * 0.01, 1e-9)
    lo, hi = a - FENCE * iqr, b + FENCE * iqr
    # a long tail that reaches past the fence in at least half of the periods is usual: the fence moves beyond it
    mn, mx = d["mn"].map(f), d["mx"].map(f)
    if (mn < lo).mean() >= USUAL_PERIODS:
        lo = float(mn.quantile(0.1)) - iqr
    if (mx > hi).mean() >= USUAL_PERIODS:
        hi = float(mx.quantile(0.9)) + iqr
    return Range(log, inv(lo), inv(hi), [p5, p25, p50, p75, p95])


def bands(store: Store, t: TableInfo, expr: str, g: Grid, r: Range) -> dict[str, Any]:
    """Quantiles per period, and the values beyond the usual range: below and above, with the farthest one."""
    df = store.df(
        f"SELECT {g.sql} b, quantile_cont({expr}, {list(QS)}) qs, count(*) FILTER ({expr} < {r.lo!r}) lo_n, min({expr}) mn, "
        f"count(*) FILTER ({expr} > {r.hi!r}) hi_n, max({expr}) mx FROM {q(t.name)} WHERE {expr} IS NOT NULL AND isfinite({expr}) GROUP BY 1"
    )
    df["i"] = g.index(df["b"])
    df = df[df["i"] >= 0].sort_values("i")
    n = len(g.loc)
    out: list[list[float | None]] = [[None] * n for _ in QS]
    for i, qs in zip(df["i"], df["qs"]):
        for k, v in enumerate(qs):
            out[k][i] = _short(v)
    a, b = _axis(df["qs"], r)
    return {
        "log": r.log, "axis": [a, b], "range": [_short(r.lo), _short(r.hi)], "median": _short(r.q[2]), "q": out,
        "below": [[int(i), int(k), _short(v)] for i, k, v in zip(df["i"], df["lo_n"], df["mn"]) if k],
        "above": [[int(i), int(k), _short(v)] for i, k, v in zip(df["i"], df["hi_n"], df["mx"]) if k],
    }


def _axis(qs: pd.Series, r: Range) -> tuple[float, float]:
    """The scale of the bands: what nine of ten periods need, so one wild period is cut off instead of flattening the rest."""
    f, inv = (_slog, _unslog) if r.log else (float, float)
    m = np.array([[f(v) for v in x] for x in qs], dtype=float) if len(qs) else np.array([[f(v) for v in r.q]])
    a, b = float(np.quantile(m[:, 0], 0.05)), float(np.quantile(m[:, -1], 0.95))
    a, b = max(min(a, f(r.q[0])), f(r.lo)), min(max(b, f(r.q[-1])), f(r.hi))  # never wider than the usual range
    pad = (b - a) * 0.12 or max(abs(a) * 0.1, 1.0)
    return float(inv(a - pad)), float(inv(b + pad))


def _short(v: Any) -> float | None:
    if v is None or not np.isfinite(v):
        return None
    return float(f"{float(v):.6g}")


# ------------------------------------------------------------------ timestamps
def time_expr(store: Store, t: TableInfo, c: ColumnInfo) -> str | None:
    """SQL of the column as a timestamp: itself, or text parsed in the one format nearly all its values have."""
    cq = q(c.name)
    if c.kind == "timestamp":
        return f"{cq}::TIMESTAMP"
    if c.kind != "categorical":
        return None
    v = f"CAST({cq} AS VARCHAR)"
    # only text that starts like an ISO date: parsing alone also takes words such as 'epoch' and 'infinity'
    tries = [f"CASE WHEN regexp_matches({v}, '^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}') THEN TRY_CAST({v} AS TIMESTAMP) END"]
    tries += [f"CASE WHEN regexp_matches({v}, '^[0-9]') THEN try_strptime({v}, '{f}') END" for f in DATE_FORMATS]
    n = store.df(f"SELECT count({cq}) n, {', '.join(f'count({e}) n{i}' for i, e in enumerate(tries))} FROM {q(t.name)}").iloc[0]
    best = max(range(len(tries)), key=lambda i: (n[f"n{i}"], -i))
    return tries[best] if n["n"] and n[f"n{best}"] >= DATE_COVER * n["n"] else None


def _profile(store: Store, t: TableInfo, g: Grid, key: str, size: int) -> list[list[int]]:
    """Values per class 0…size-1 and period."""
    df = store.df(f"SELECT b, k, count(*) n FROM (SELECT {g.sql} b, {key} k FROM {q(t.name)}) WHERE k IS NOT NULL GROUP BY 1, 2")
    df["i"] = g.index(df["b"])
    out = [[0] * len(g.loc) for _ in range(size)]
    for i, k, n in zip(df["i"], df["k"], df["n"]):
        if i >= 0 and 0 <= k < size:
            out[int(k)][int(i)] = int(n)
    return out


def times(store: Store, t: TableInfo, c: ColumnInfo, expr: str, others: list[tuple[str, str]], g: Grid, grain: str, tz: str) -> dict[str, Any]:
    """The profiles of a timestamp column. Precision and dates are read as stored, hours in the reporting zone.
    `others`: the columns to measure the lag to, as (name, SQL)."""
    e = f"({expr})"
    precision = _profile(store, t, g, (
        f"CASE WHEN NOT isfinite({e}) THEN NULL WHEN {e} <> date_trunc('minute', {e}) THEN 0 WHEN minute({e}) <> 0 THEN 1 "
        f"WHEN hour({e}) <> 0 THEN 2 WHEN day({e}) <> 1 THEN 3 ELSE 4 END"), len(PRECISIONS))
    tot = [sum(p) for p in precision]
    day_only = sum(tot) > 0 and (tot[3] + tot[4]) >= DAY_ONLY * sum(tot)
    local = e if day_only else f"timezone('{tz}', timezone('UTC', {e}))"
    # the time axis itself: its days of the month are the period's own, unless a period is a month
    days = None if c.role == "x" and grain != "month" else _profile(store, t, g, f"CASE WHEN isfinite({e}) THEN day({local}) - 1 END", 31)
    lags = []
    for name, o in others:
        ok = f"isfinite({e}) AND isfinite({o}) AND {e} < {OPEN_END} AND {o} < {OPEN_END}"
        lag = f"(CASE WHEN {ok} THEN (epoch_us({e}) - epoch_us({o})) / 1e6 END)"
        if r := usual_range(store, t, lag, g):
            lags.append({"to": name, **bands(store, t, lag, g, r)})
    return {"day_only": day_only, "hours": None if day_only else _profile(store, t, g, f"CASE WHEN isfinite({e}) THEN hour({local}) END", 24),
            "days": days, "precision": precision, "lags": lags}


# ------------------------------------------------------------------ every type
def filled(store: Store, t: TableInfo, g: Grid) -> dict[str, tuple[list[int], list[int]]]:
    """Per column: values and distinct values per period."""
    cols = t.columns
    count = "count(DISTINCT {})" if t.rows <= EXACT_DISTINCT_ROWS else "approx_count_distinct({})"
    sel = ", ".join(f"count({q(c.name)}) n{k}, {count.format(q(c.name))} d{k}" for k, c in enumerate(cols))
    df = store.df(f"SELECT {g.sql} b, {sel} FROM {q(t.name)} GROUP BY 1")
    ix = g.index(df["b"])
    out = {}
    for k, c in enumerate(cols):
        n, d = np.zeros(len(g.loc), dtype=int), np.zeros(len(g.loc), dtype=int)
        n[ix[ix >= 0]] = df[f"n{k}"].to_numpy()[ix >= 0]
        d[ix[ix >= 0]] = df[f"d{k}"].to_numpy()[ix >= 0]
        out[c.name] = (n.tolist(), np.minimum(d, n).tolist())
    return out
