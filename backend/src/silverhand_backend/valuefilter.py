"""The value filter on Value Shapes: one number column's values on one axis, and what bands of conditions on it match.

A band is one condition on the column's values, like a band of an equalizer: a notch (one exact value), a high cut
(values at or above a threshold), a low cut (at or below) or a band (inside [lo, hi]), optionally kept to a time
window and to a segment. Each band becomes one rule: its predicate here is the one the rule file gets.

The axis keeps the column's usual range readable and its extremes visible: the usual range (as on the page) is
linear, or logarithmic where the column is read on a log scale, and what lies beyond it is squeezed into a tail on
each side, logarithmic in the distance from the range. A placeholder of -999999 next to amounts of 5 to 500 stays a
spike at the left edge instead of flattening everything else into one pixel.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np

from silverhand.predicate import to_sql

from . import shapes, values
from .store import ColumnInfo, Store, TableInfo, q

BINS = 480  # of the axis, from 0 to 1
TAIL = 0.15  # share of the axis each tail takes, where there are values beyond the usual range
TOP = 200  # most frequent values, which a notch snaps to
MAX_BANDS = 8
NEAR = 3  # rows shown on each side of an edge
KINDS = ("notch", "high", "low", "band")


def _num(v: Any) -> float | None:
    if v is None:
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def _short(v: Any) -> float | int | None:
    f = _num(v)
    if f is None:
        return None
    return int(f) if f.is_integer() and abs(f) < 2**53 else float(f"{f:.10g}")


@dataclass
class Axis:
    log: bool
    lo: float  # the usual range, linear (or log) in the middle of the axis
    hi: float
    min: float  # the column's extremes, at the ends of the tails
    max: float
    tl: float  # share of the axis for the tail below lo (0 without values there)
    tr: float

    def _g(self, e: str) -> str:
        return f"(sign({e}) * ln(1 + abs({e})))" if self.log else f"({e})"

    def _gv(self, v: float) -> float:
        return math.copysign(math.log1p(abs(v)), v) if self.log else v

    def sql(self, e: str) -> str:
        """SQL of a value's place on the axis, 0 to 1."""
        mid_w = 1 - self.tl - self.tr
        g_lo, g_hi = self._gv(self.lo), self._gv(self.hi)
        mid = f"{self.tl!r} + {mid_w!r} * ({self._g(e)} - {g_lo!r}) / {(g_hi - g_lo)!r}"
        parts = []
        if self.tl:
            parts.append(f"WHEN {e} < {self.lo!r} THEN {self.tl!r} * (1 - ln(1 + ({self.lo!r} - {e})) / {math.log1p(self.lo - self.min)!r})")
        if self.tr:
            parts.append(f"WHEN {e} > {self.hi!r} THEN {1 - self.tr!r} + {self.tr!r} * ln(1 + ({e} - {self.hi!r})) / {math.log1p(self.max - self.hi)!r}")
        return f"(CASE {' '.join(parts)} ELSE {mid} END)" if parts else f"({mid})"

    def bin_sql(self, e: str) -> str:
        return f"least({BINS - 1}, greatest(0, floor({self.sql(e)} * {BINS})))::INTEGER"

    def to_json(self) -> dict[str, Any]:
        return {"log": self.log, "lo": self.lo, "hi": self.hi, "min": self.min, "max": self.max, "tl": self.tl, "tr": self.tr}


def number(t: TableInfo, column: str) -> ColumnInfo:
    c = next((c for c in t.columns if c.name == column), None)
    if c is None:
        raise KeyError(column)
    if c.kind != "numeric" or c.role != "value":
        raise ValueError(f"{t.name}.{column} is not a number column")
    return c


def _grid(store: Store, tz: str) -> values.Grid:
    """The periods of the Value Shapes page."""
    grain = shapes.page_grain(store)
    return values.Grid(f"date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000)))", shapes.periods(store, tz, grain))


def _v(c: ColumnInfo) -> str:
    return f"CAST({q(c.name)} AS DOUBLE)"


_AXES: dict[tuple[int, int, str, str, str], Axis | None] = {}


def axis(store: Store, t: TableInfo, c: ColumnInfo, tz: str) -> Axis | None:
    """The column's axis, kept per version of the store: every preview while dragging needs it."""
    k = (id(store), store.generation, t.name, c.name, tz)
    if k not in _AXES:
        if len(_AXES) > 256:
            _AXES.clear()
        _AXES[k] = _axis(store, t, c, tz)
    return _AXES[k]


def _axis(store: Store, t: TableInfo, c: ColumnInfo, tz: str) -> Axis | None:
    v = _v(c)
    mn, mx = store.df(f"SELECT min({v}) mn, max({v}) mx FROM {q(t.name)} WHERE isfinite({v})").iloc[0]
    if mn is None or not np.isfinite(mn):
        return None
    mn, mx = float(mn), float(mx)
    r = values.usual_range(store, t, v, _grid(store, tz), log=c.log)
    lo, hi = (max(r.lo, mn), min(r.hi, mx)) if r else (mn, mx)
    if hi <= lo:  # nearly every value alike: a range around it
        pad = max(abs(lo) * 0.1, 1.0)
        lo, hi = lo - pad, hi + pad
    log = bool(r.log) if r else bool(c.log)
    return Axis(log, lo, hi, min(mn, lo), max(mx, hi), TAIL if mn < lo else 0.0, TAIL if mx > hi else 0.0)


def histogram(store: Store, t: TableInfo, column: str, tz: str) -> dict[str, Any]:
    """The column's values on the axis: rows per bin, nulls, and the most frequent values (a notch snaps to them)."""
    c = number(t, column)
    v = _v(c)
    tbl = q(t.name)
    n_rows, n_vals = store.df(f"SELECT count(*) r, count({v}) FILTER (isfinite({v})) n FROM {tbl}").iloc[0]
    ax = axis(store, t, c, tz)
    hist = [0] * BINS
    top: list[list[float | int]] = []
    if ax:
        df = store.df(f"SELECT {ax.bin_sql(v)} b, count(*) n FROM {tbl} WHERE isfinite({v}) GROUP BY 1")
        for b, n in zip(df["b"], df["n"]):
            hist[int(b)] = int(n)
        df = store.df(f"SELECT {v} v, count(*) n FROM {tbl} WHERE isfinite({v}) GROUP BY 1 ORDER BY n DESC, v LIMIT {TOP}")
        top = [[_short(a), int(n)] for a, n in zip(df["v"], df["n"])]
    return {
        "table": t.name, "column": column, "x": t.x, "rows": int(n_rows), "values": int(n_vals), "nulls": int(n_rows - n_vals),
        "axis": ax.to_json() if ax else None, "bins": BINS, "hist": hist, "top": top,
    }


# ------------------------------------------------------------------ bands
def nearest(store: Store, t: TableInfo, column: str, x: float) -> float | int | None:
    """The column's value closest to x (the smaller one on a tie), where a dragged notch lands; None without values."""
    c = number(t, column)
    if not math.isfinite(x):
        raise ValueError("the value must be a finite number")
    v = _v(c)
    df = store.df(f"SELECT {v} v FROM {q(t.name)} WHERE isfinite({v}) ORDER BY abs({v} - ?), {v} LIMIT 1", [x])
    return _short(df.iloc[0, 0]) if len(df) else None


def predicate(t: TableInfo, column: str, b: dict[str, Any]) -> dict[str, Any]:
    """The rule predicate of a band: its value condition, its time window and its segment."""
    kind = b.get("kind")
    if kind not in KINDS:
        raise ValueError(f"band kind must be one of {KINDS}")
    p: dict[str, Any] = {"table": t.name}
    if b.get("start") is not None or b.get("end") is not None:
        p["time"] = {"column": t.x, "start": b.get("start"), "end": b.get("end")}
    where = list(b.get("where") or [])
    names = {c.name for c in t.columns}
    if any(not isinstance(w, dict) or w.get("column") not in names for w in where):
        raise ValueError("a band's where clauses must name the table's columns")
    if kind == "notch":
        where.append({"column": column, "op": "eq", "value": _short(_need(b, "value"))})
    elif kind == "high":
        p["value"] = {"column": column, "lo": _short(_need(b, "value")), "hi": None}
    elif kind == "low":
        p["value"] = {"column": column, "lo": None, "hi": _short(_need(b, "value"))}
    else:
        lo, hi = _need(b, "lo"), _need(b, "hi")
        p["value"] = {"column": column, "lo": _short(min(lo, hi)), "hi": _short(max(lo, hi))}
    if where:
        p["where"] = where
    return p


def _need(b: dict[str, Any], k: str) -> float:
    v = _num(b.get(k))
    if v is None:
        raise ValueError(f"a {b.get('kind')} band needs a number for {k!r}")
    return v


def _outside_value(p: dict[str, Any], column: str) -> dict[str, Any]:
    """The band's predicate without its condition on the column: the rows its edges are judged among."""
    out = {k: v for k, v in p.items() if k != "value"}
    where = [w for w in p.get("where") or [] if not (w.get("column") == column and w.get("op") == "eq")]
    if where:
        out["where"] = where
    else:
        out.pop("where", None)
    return out


def preview(store: Store, t: TableInfo, column: str, bands: list[dict[str, Any]], focus: int | None, tz: str) -> dict[str, Any]:
    """What the bands would set to NULL: per band its matches, per period and in all, and per period the values it
    judges among (its time window and segment, without its condition on the column); the matched values on the
    axis (each row with the first band that matches it); the column's statistics before and after; and, for the band
    in focus, the rows right inside and right outside each of its edges."""
    c = number(t, column)
    if len(bands) > MAX_BANDS:
        raise ValueError(f"at most {MAX_BANDS} bands")
    preds = [predicate(t, column, b) for b in bands]
    on = [k for k, b in enumerate(bands) if b.get("on", True)]
    v, tbl = _v(c), q(t.name)
    g = _grid(store, tz)
    n = len(g.loc)
    conds = [f"({to_sql(p)}) AND isfinite({v})" for p in preds]

    # per band and period: its matches, and the values it judges among (its time window and segment): their share
    per = [[0] * n for _ in bands]
    among = [[0] * n for _ in bands]
    total = [0] * len(bands)
    if bands:
        bases = [f"({to_sql(_outside_value(p, c.name))}) AND isfinite({v})" for p in preds]
        sel = ", ".join(f"count(*) FILTER ({cond}) n{k}, count(*) FILTER ({bases[k]}) a{k}" for k, cond in enumerate(conds))
        df = store.df(f"SELECT {g.sql} b, {sel} FROM {tbl} GROUP BY 1")
        ix = g.index(df["b"])
        for k in range(len(bands)):
            col, of = df[f"n{k}"].to_numpy(), df[f"a{k}"].to_numpy()
            total[k] = int(col.sum())
            for i, m, a in zip(ix, col, of):
                if i >= 0:
                    per[k][int(i)] = int(m)
                    among[k][int(i)] = int(a)

    owner = f"(CASE {' '.join(f'WHEN {conds[k]} THEN {k}' for k in on)} END)" if on else "NULL::INTEGER"
    ax = axis(store, t, c, tz)
    hist: list[list[int]] = []
    if ax and on:
        df = store.df(f"SELECT {ax.bin_sql(v)} b, o, count(*) n FROM (SELECT {v} AS {q(c.name)}, {owner} o FROM {tbl}) "
                      f"WHERE o IS NOT NULL GROUP BY 1, 2")
        hist = [[int(b), int(o), int(m)] for b, o, m in zip(df["b"], df["o"], df["n"])]

    keep = "o IS NULL"
    s = store.df(
        f"SELECT count(*) rows, count(v) n0, avg(v) mean0, quantile_cont(v, [0.5, 0.99]) q0, min(v) min0, max(v) max0, "
        f"count(v) FILTER ({keep}) n1, avg(v) FILTER ({keep}) mean1, quantile_cont(v, [0.5, 0.99]) FILTER ({keep}) q1, "
        f"min(v) FILTER ({keep}) min1, max(v) FILTER ({keep}) max1 "
        f"FROM (SELECT CASE WHEN isfinite({v}) THEN {v} END v, {owner} o FROM {tbl})"
    ).iloc[0]

    def qs(x: Any) -> list[float | None]:
        return [_short(a) for a in x] if x is not None else [None, None]

    stats = {
        "rows": int(s["rows"]),
        "before": {"values": int(s["n0"]), "mean": _short(s["mean0"]), "median": qs(s["q0"])[0], "p99": qs(s["q0"])[1], "min": _short(s["min0"]), "max": _short(s["max0"])},
        "after": {"values": int(s["n1"]), "mean": _short(s["mean1"]), "median": qs(s["q1"])[0], "p99": qs(s["q1"])[1], "min": _short(s["min1"]), "max": _short(s["max1"])},
    }
    near = edges(store, t, c, bands[focus], preds[focus]) if focus is not None and 0 <= focus < len(bands) else []
    return {"predicates": preds, "matches": total, "periods": per, "among": among, "hist": hist, "stats": stats, "near": near}


def edges(store: Store, t: TableInfo, c: ColumnInfo, b: dict[str, Any], p: dict[str, Any]) -> list[dict[str, Any]]:
    """The rows that decide where a band's edges belong: right inside and right outside each of them, among the rows
    of its time window and segment. Rows: [value, time in ms] or, for the values next to a notch, [value, count]."""
    v, tbl = _v(c), q(t.name)
    base = f"({to_sql(_outside_value(p, c.name))}) AND isfinite({v})"

    def rows(cond: str, order: str) -> list[list[float | int | None]]:
        df = store.df(f"SELECT {v} v, _x FROM {tbl} WHERE {base} AND {cond} ORDER BY {order}, _x LIMIT {NEAR}")
        return [[_short(a), _short(x)] for a, x in zip(df["v"], df["_x"])]

    def counted(cond: str, order: str) -> list[list[float | int | None]]:
        df = store.df(f"SELECT {v} v, count(*) n FROM {tbl} WHERE {base} AND {cond} GROUP BY 1 ORDER BY {order} LIMIT 2")
        return [[_short(a), int(n)] for a, n in zip(df["v"], df["n"])]

    kind = b["kind"]
    if kind == "notch":
        x = _need(b, "value")
        return [
            {"edge": x, "side": "eq", "inside": True, "rows": rows(f"{v} = {x!r}", "_x")},
            {"edge": x, "side": "eq", "inside": False, "counts": True,
             "rows": sorted(counted(f"{v} < {x!r}", "v DESC") + counted(f"{v} > {x!r}", "v"), key=lambda r: r[0] or 0)},
        ]
    out = []
    lo = hi = None
    if kind == "high":
        lo = _need(b, "value")
    elif kind == "low":
        hi = _need(b, "value")
    else:
        lo, hi = sorted((_need(b, "lo"), _need(b, "hi")))
    if lo is not None:
        out += [{"edge": lo, "side": "ge", "inside": True, "rows": rows(f"{v} >= {lo!r}", "v")},
                {"edge": lo, "side": "ge", "inside": False, "rows": rows(f"{v} < {lo!r}", "v DESC")}]
    if hi is not None:
        out += [{"edge": hi, "side": "le", "inside": True, "rows": rows(f"{v} <= {hi!r}", "v DESC")},
                {"edge": hi, "side": "le", "inside": False, "rows": rows(f"{v} > {hi!r}", "v")}]
    return out
