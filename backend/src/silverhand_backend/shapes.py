"""Value shapes: every value reduced to its shape, `A` for capitals, `a` for lower case, `9` for digits.

Shared by the Value Shapes page (shapes per period, per column) and the scan's `shape` test (values in an
unusual shape, per bin). No semantics: every rule is learned from the column itself.

- Digits: a column whose values have a fixed layout (codes, counts, ages: the three most common exact
  shapes cover 99 % of its values) keeps the exact digit count, so `9999` stands out among `9` and `99`.
  Anywhere else each run of digits counts as one `9`: an extra digit in an amount is a bigger value, not a
  new format (1519.95 and 312.40 are both `9.9`).
- Letters: each run of capitals is one `A`, each run of lower case one `a` (Germany → `Aa`, DE → `A`).
- Usual shapes: at least USUAL_SHARE of the column's values over all the data, or seen on at least half
  of its days. Pooled, not per batch, so a legitimate minority format (10 % of the values, or ids below
  1000 every day) is not called rare just because most small batches happen to lack it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import re

import pandas as pd

from . import values
from .store import ColumnInfo, Store, TableInfo, q

USUAL_SHARE = 0.05
USUAL_DAYS = 0.5  # or seen on at least half of the column's days: a steady minority format
FIXED_COVER = 0.99  # top FIXED_TOP exact shapes cover this share: keep digit counts
FIXED_TOP = 3
MAX_SHAPES = 40  # per column on the page; the rest are folded into OTHER
OTHER = "(other rare shapes)"
ABOVE = "above the usual range"  # numbers in a usual shape, far outside the column's range
BELOW = "below the usual range"


def shape_sql(expr: str, exact: bool) -> str:
    v = f"CAST({expr} AS VARCHAR)"
    s = f"regexp_replace(regexp_replace({v}, '[A-ZÄÖÜ]+', 'A', 'g'), '[a-zäöüß]+', 'a', 'g')"
    return f"regexp_replace({s}, '[0-9]', '9', 'g')" if exact else f"regexp_replace({s}, '[0-9]+', '9', 'g')"


def columns(t: TableInfo) -> list[ColumnInfo]:
    """Columns whose shape means something: values that are text or numbers (not ids, time or booleans)."""
    return [c for c in t.columns if c.role == "value" and c.kind in ("numeric", "categorical")]


@dataclass
class Rule:
    exact: bool
    usual: list[str]  # by share, largest first
    shares: dict[str, float]

    def of(self, exact_shape: str) -> str:
        """The column's shape of a value, from its exact shape."""
        return exact_shape if self.exact else _RUNS.sub("9", exact_shape)

    def sql(self, expr: str) -> str:
        return shape_sql(expr, self.exact)

    def rare_sql(self, expr: str) -> str:
        """SQL condition: a non-null value in a shape that is not usual."""
        if not self.usual:
            return f"{expr} IS NOT NULL"
        lits = ", ".join("'" + s.replace("'", "''") + "'" for s in self.usual)
        return f"({expr} IS NOT NULL AND {self.sql(expr)} NOT IN ({lits}))"


_RUNS = re.compile("9+")


def hourly(store: Store, t: TableInfo, c: ColumnInfo) -> pd.DataFrame:
    """Exact shapes per UTC hour: h (naive UTC), s, n, ex (one example value). The one pass over the column's
    values that the page and the scan share; cached per data generation."""
    key = (store.generation, t.name, c.name)
    df = _HOURLY.get(key)
    if df is None:
        cq = q(c.name)
        df = store.df(
            f"SELECT date_trunc('hour', to_timestamp(_x / 1000) AT TIME ZONE 'UTC') h, {shape_sql(cq, True)} s, count(*) n, "
            f"any_value(CAST({cq} AS VARCHAR)) ex FROM {q(t.name)} WHERE {cq} IS NOT NULL GROUP BY 1, 2"
        )
        if len(_HOURLY) > 400:
            _HOURLY.clear()
        _HOURLY[key] = df
    return df


_HOURLY: dict[tuple, pd.DataFrame] = {}


def local(df: pd.DataFrame, tz: str, grain: str) -> pd.Series:
    """The local hour or day (naive) of each UTC hour: whole-hour zone offsets map hours exactly."""
    loc = pd.DatetimeIndex(df["h"]).tz_localize("UTC").tz_convert(tz).tz_localize(None)
    return pd.Series(loc.floor("h") if grain == "hour" else loc.normalize(), index=df.index)


def daily(store: Store, t: TableInfo, c: ColumnInfo, tz: str) -> pd.DataFrame:
    """Exact shapes per local day: d, s, n, ex."""
    key = (store.generation, t.name, c.name, tz)
    df = _DAILY.get(key)
    if df is None:
        h = hourly(store, t, c)
        df = (h.assign(d=local(h, tz, "day")).groupby(["d", "s"], as_index=False, sort=False)
              .agg(n=("n", "sum"), ex=("ex", "first")))
        if len(_DAILY) > 400:
            _DAILY.clear()
        _DAILY[key] = df
    return df


_DAILY: dict[tuple, pd.DataFrame] = {}


def learn(store: Store, t: TableInfo, c: ColumnInfo, tz: str = "UTC") -> Rule:
    df = daily(store, t, c, tz)
    by = df.groupby("s")["n"].sum().sort_values(ascending=False)
    tot = float(by.sum())
    fixed = tot > 0 and float(by.iloc[:FIXED_TOP].sum()) >= FIXED_COVER * tot
    rule = Rule(exact=fixed, usual=[], shares={})
    if not tot:
        return rule
    sh = df.assign(s=df["s"].map(rule.of))
    n = sh.groupby("s")["n"].sum().sort_values(ascending=False)
    days = sh.groupby("s")["d"].nunique()
    all_days = max(sh["d"].nunique(), 1)
    rule.shares = {str(k): float(v) / tot for k, v in n.items()}
    rule.usual = [k for k, v in rule.shares.items() if v >= USUAL_SHARE or days[k] >= USUAL_DAYS * all_days]
    return rule


# ------------------------------------------------------------------ placeholders
# Values that systems and people write when the real one is missing. Only a hint ("placeholder?"), so each kind has
# a guard against ordinary values: numbers must lie outside the column's usual range, words and dates must be rare.
_NINES = [int("9" * k) for k in range(3, 10)]
INT_LIMITS = {2**31 - 1: "largest 32-bit integer", -(2**31): "smallest 32-bit integer"}
NUMBERS = [-99, *_NINES, *(-n for n in _NINES), *INT_LIMITS]
WORDS = ["", "-", "--", "---", "?", "??", "???", "n/a", "#n/a", "n.a.", "na", "nan", "nil", "null", "(null)", "none", "undefined",
         "unknown", "missing", "not available", "tbd", "xxx"]
_DATES = (r"(1900-01-01|1970-01-01|9999-12-31|0000-00-00|0?1[./]0?1[./](1900|1970)|31[./]12[./]9999|12/31/9999)"
          r"([ t]00:00(:00([.]0+)?)?z?)?")
REPEATS = 3  # 1970-01-01 is also somebody's birthday and 999 a price: placeholders only when they repeat


def placeholders(store: Store, t: TableInfo, c: ColumnInfo, rule: Rule, total: int, bin_sql: str, loc: pd.DatetimeIndex) -> list[dict[str, Any]]:
    """The column's likely placeholders, most values first: {value, what, count, cells: [[period, values]]}."""
    cq = q(c.name)
    if c.kind == "numeric":
        if c.lo is None or c.hi is None:
            return []
        num = f"CAST({cq} AS DOUBLE)"
        where = f"{num} IN ({', '.join(map(str, NUMBERS))}) AND ({num} < {c.lo!r} OR {num} > {c.hi!r})"
    else:
        low = f"lower(trim(CAST({cq} AS VARCHAR)))"
        words = ", ".join("'" + w + "'" for w in WORDS)
        where = f"({low} IN ({words}) OR regexp_full_match({low}, '{_DATES}') OR regexp_full_match({low}, '-9{{3,}}'))"
    df = store.df(f"SELECT CAST({cq} AS VARCHAR) v, {bin_sql} b, count(*) n FROM {q(t.name)} WHERE {cq} IS NOT NULL AND {where} GROUP BY 1, 2")
    if df.empty:
        return []
    df["i"] = loc.get_indexer(pd.DatetimeIndex(df["b"]))
    out = []
    for v, d in df[df["i"] >= 0].groupby("v", sort=False):
        n, low = int(d["n"].sum()), str(v).strip().lower()
        if c.kind == "numeric":
            num = int(float(low))
            if num > 0 and num not in INT_LIMITS and n < REPEATS:
                continue
            what = INT_LIMITS.get(num, "all nines")
        else:
            if n >= USUAL_SHARE * total:
                continue  # a value of its own, such as "none" among discounts
            if low == "na" and str(v).strip().replace("NA", "A").replace("na", "a") in rule.usual:
                continue  # Namibia among two-letter countries
            if "1970" in low and n < REPEATS:
                continue
            what = "a word for a missing value" if low in WORDS and low else "empty text" if not low else "all nines" if low.startswith("-9") else "a default date"
        d = d.sort_values("i")
        out.append({"value": str(v), "what": what, "count": n, "cells": [[int(i), int(k)] for i, k in zip(d["i"], d["n"])]})
    return sorted(out, key=lambda p: -p["count"])


# ------------------------------------------------------------------ the page
def page_grain(store: Store) -> str:
    """Bar width for the whole warehouse, from the data's span: days up to two years, then weeks, then months."""
    lo = min((t.x_min for t in store.tables.values()), default=0.0)
    hi = max((t.x_max for t in store.tables.values()), default=0.0)
    days = (hi - lo) / 86_400_000
    return "day" if days <= 730 else "week" if days <= 365 * 6 else "month"


def periods(store: Store, tz: str, grain: str) -> pd.DatetimeIndex:
    lo = min(t.x_min for t in store.tables.values())
    hi = max(t.x_max for t in store.tables.values())
    a = pd.Timestamp(lo, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None)
    b = pd.Timestamp(hi, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None)
    if grain == "day":
        return pd.date_range(a.normalize(), b.normalize(), freq="D")
    if grain == "week":
        return pd.date_range(a.normalize() - pd.Timedelta(days=a.dayofweek), b.normalize(), freq="7D")
    return pd.date_range(a.normalize().replace(day=1), b.normalize(), freq="MS")


def _ms(local: pd.DatetimeIndex, tz: str) -> list[float]:
    return (local.tz_localize(tz, ambiguous=False, nonexistent="shift_forward").tz_convert("UTC").as_unit("ms").asi8.astype(float)).tolist()


def _extremes(store: Store, t: TableInfo, c: ColumnInfo, rule: Rule, r: values.Range, g: values.Grid) -> pd.DataFrame:
    """The numbers beyond the column's usual range that have a usual shape, so that no shape shows them: i, s, side, n, ex."""
    v, text = f"CAST({q(c.name)} AS DOUBLE)", f"CAST({q(c.name)} AS VARCHAR)"
    df = store.df(
        f"SELECT b, s, up, count(*) n, CASE WHEN up THEN arg_max(ex, v) ELSE arg_min(ex, v) END ex FROM ("
        f"SELECT {g.sql} b, {rule.sql(q(c.name))} s, {v} > {r.hi!r} up, {v} v, {text} ex "
        f"FROM {q(t.name)} WHERE isfinite({v}) AND ({v} < {r.lo!r} OR {v} > {r.hi!r})) GROUP BY 1, 2, 3"
    )
    df["i"] = g.index(df["b"])
    return df[(df["i"] >= 0) & df["s"].isin(rule.usual)]


def profile(store: Store, tz: str, only: list[TableInfo] | None = None) -> dict[str, Any]:
    """Every column of every table on one period grid: its shapes (text, numbers, booleans), and what else fits its type.
    With `only`, just those tables (a segment of a table, say), on the same grid."""
    if not store.tables:
        return {"grain": "day", "tz": tz, "starts": [], "ends": [], "labels": [], "columns": []}
    grain = page_grain(store)
    loc = periods(store, tz, grain)
    step = {"day": pd.DateOffset(days=1), "week": pd.DateOffset(days=7), "month": pd.DateOffset(months=1)}[grain]
    starts, ends = _ms(loc, tz), _ms(loc + step, tz)
    g = values.Grid(f"date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000)))", loc)
    out = []
    for t in only if only is not None else sorted(store.tables.values(), key=lambda t: t.order):
        name = t.name
        tot = store.df(f"SELECT {g.sql} b, count(*) n FROM {q(name)} GROUP BY 1")
        rows = [0] * len(loc)
        for i, n in zip(g.index(tot["b"]), tot["n"]):
            if i >= 0:
                rows[i] = int(n)
        filled = values.filled(store, t, g)
        exprs = {c.name: e for c in t.columns if c.role != "id" and (e := values.time_expr(store, t, c))}
        stamps = sorted((c for c in t.columns if c.kind == "timestamp" and c.name in exprs), key=lambda c: c.role != "x")
        shaped = {c.name for c in columns(t)}
        for c in t.columns:
            nonnull, distinct = filled[c.name]
            col: dict[str, Any] = {
                "table": name, "column": c.name, "kind": c.kind, "role": c.role, "digits": "runs", "usual": [], "rows": rows,
                "nonnull": nonnull, "distinct": distinct, "distinct_exact": t.rows <= values.EXACT_DISTINCT_ROWS, "shapes": [], "placeholders": [], "bands": None, "times": None,
            }
            if c.name in shaped:
                col.update(_shapes(store, t, c, tz, grain, g))
            elif c.kind == "boolean" and c.role == "value":
                col.update(_flags(store, t, c, g))
            if c.name in exprs:
                # each pair of timestamps once: to the ones before it, the time axis first
                before = [o for o in stamps if o.name != c.name and (c not in stamps or stamps.index(o) < stamps.index(c))]
                col["times"] = values.times(store, t, c, exprs[c.name], [(o.name, exprs[o.name]) for o in before], g, grain, tz)
            out.append(col)
    return {
        "grain": grain, "tz": tz, "usual_share": USUAL_SHARE, "precisions": values.PRECISIONS,
        "starts": starts, "ends": ends, "labels": [d.strftime("%Y-%m-%d") for d in loc], "columns": out,
    }


def _flags(store: Store, t: TableInfo, c: ColumnInfo, g: values.Grid) -> dict[str, Any]:
    """A boolean's two values, as if they were shapes."""
    cq = q(c.name)
    df = store.df(f"SELECT {g.sql} i, CAST({cq} AS VARCHAR) s, count(*) n, any_value(CAST({cq} AS VARCHAR)) ex FROM {q(t.name)} WHERE {cq} IS NOT NULL GROUP BY 1, 2")
    df["i"] = g.index(df["i"])
    df = df[df["i"] >= 0]
    by = df.groupby("s")["n"].sum().sort_values(ascending=False)
    usual = [str(s) for s in by.index]
    return {"usual": usual, "shapes": _entries(df, usual, {s: float(n) / max(float(by.sum()), 1) for s, n in by.items()})}


def _entries(df: pd.DataFrame, usual: list[str], shares: dict[str, float]) -> list[dict[str, Any]]:
    """The shapes of i, s, n, ex, the most common first."""
    out = []
    for s, d in df.groupby("s", sort=False):
        d = d.groupby("i", as_index=False).agg(n=("n", "sum"), ex=("ex", "first")).sort_values("i")
        out.append({
            "shape": s,
            "usual": s in usual,
            "share": round(shares[s], 6),
            "count": int(d["n"].sum()),
            "first": int(d["i"].iloc[0]),
            "last": int(d["i"].iloc[-1]),
            "example": str(d["ex"].iloc[0]),
            "cells": [[int(i), int(n), str(e)] for i, n, e in zip(d["i"], d["n"], d["ex"])],
        })
    return sorted(out, key=lambda x: -x["count"])


def _shapes(store: Store, t: TableInfo, c: ColumnInfo, tz: str, grain: str, g: values.Grid) -> dict[str, Any]:
    """The shapes of a text or number column; for numbers also the bands, with extreme values split off their shape."""
    rule = learn(store, t, c, tz)
    df = daily(store, t, c, tz).copy()
    df["s"] = df["s"].map(rule.of)
    dd = pd.DatetimeIndex(df["d"])
    if grain == "week":
        dd = dd - pd.to_timedelta(dd.dayofweek, unit="D")
    elif grain == "month":
        dd = dd.to_period("M").to_timestamp()
    df["i"] = g.loc.get_indexer(dd)
    df = df.loc[df["i"] >= 0, ["i", "s", "n", "ex"]]
    keep = list(rule.shares)[:MAX_SHAPES]
    df.loc[~df["s"].isin(keep), "s"] = OTHER
    shares = {s: rule.shares[s] for s in keep}
    shares[OTHER] = sum(v for s, v in rule.shares.items() if s not in shares)
    bands = None
    if c.kind == "numeric" and (r := values.usual_range(store, t, f"CAST({q(c.name)} AS DOUBLE)", g, c.log)):
        bands = values.bands(store, t, f"CAST({q(c.name)} AS DOUBLE)", g, r)
        far = _extremes(store, t, c, rule, r, g)
        if len(far):
            df = df.groupby(["i", "s"], as_index=False, sort=False).agg(n=("n", "sum"), ex=("ex", "first"))
            df = df.merge(far.groupby(["i", "s"], as_index=False)["n"].sum(), on=["i", "s"], how="left", suffixes=("", "_far"))
            df["n"] -= df.pop("n_far").fillna(0).astype("int64")
            df = pd.concat([df[df["n"] > 0], far.assign(s=far["up"].map({True: ABOVE, False: BELOW}))[["i", "s", "n", "ex"]]], ignore_index=True)
            all_n = max(int(df["n"].sum()), 1)
            for s in (ABOVE, BELOW):
                shares[s] = int(df.loc[df["s"] == s, "n"].sum()) / all_n
    total = int(df["n"].sum())
    return {"digits": "exact" if rule.exact else "runs", "usual": rule.usual, "shapes": _entries(df, rule.usual, shares), "bands": bands,
            "placeholders": placeholders(store, t, c, rule, total, g.sql, g.loc)}
