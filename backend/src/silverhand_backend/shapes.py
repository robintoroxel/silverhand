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

from .store import ColumnInfo, Store, TableInfo, q

USUAL_SHARE = 0.05
USUAL_DAYS = 0.5  # or seen on at least half of the column's days: a steady minority format
FIXED_COVER = 0.99  # top FIXED_TOP exact shapes cover this share: keep digit counts
FIXED_TOP = 3
MAX_SHAPES = 40  # per column on the page; the rest are folded into OTHER
OTHER = "(other rare shapes)"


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


def profile(store: Store, tz: str) -> dict[str, Any]:
    """Shapes per period for every shape column of every table, on one period grid."""
    if not store.tables:
        return {"grain": "day", "tz": tz, "starts": [], "ends": [], "labels": [], "columns": []}
    grain = page_grain(store)
    loc = periods(store, tz, grain)
    step = {"day": pd.DateOffset(days=1), "week": pd.DateOffset(days=7), "month": pd.DateOffset(months=1)}[grain]
    starts, ends = _ms(loc, tz), _ms(loc + step, tz)
    bin_sql = f"date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000)))"
    out = []
    for name in sorted(store.tables, key=lambda n: store.tables[n].order):
        t = store.table(name)
        tot = store.df(f"SELECT {bin_sql} b, count(*) n FROM {q(name)} GROUP BY 1")
        tix = loc.get_indexer(pd.DatetimeIndex(tot["b"]))
        rows = [0] * len(loc)
        for i, n in zip(tix, tot["n"]):
            if i >= 0:
                rows[i] = int(n)
        for c in columns(t):
            rule = learn(store, t, c, tz)
            df = daily(store, t, c, tz).copy()
            df["s"] = df["s"].map(rule.of)
            dd = pd.DatetimeIndex(df["d"])
            if grain == "week":
                dd = dd - pd.to_timedelta(dd.dayofweek, unit="D")
            elif grain == "month":
                dd = dd.to_period("M").to_timestamp()
            df["i"] = loc.get_indexer(dd)
            df = df[df["i"] >= 0]
            keep = list(rule.shares)[:MAX_SHAPES]
            df.loc[~df["s"].isin(keep), "s"] = OTHER
            shapes = []
            for s, d in df.groupby("s", sort=False):
                d = d.groupby("i", as_index=False).agg(n=("n", "sum"), ex=("ex", "first")).sort_values("i")
                shapes.append({
                    "shape": s,
                    "usual": s in rule.usual,
                    "share": round(sum(rule.shares.get(k, 0.0) for k in rule.shares if (k == s or (s == OTHER and k not in keep))), 6),
                    "count": int(d["n"].sum()),
                    "first": int(d["i"].iloc[0]),
                    "last": int(d["i"].iloc[-1]),
                    "example": str(d["ex"].iloc[0]),
                    "cells": [[int(i), int(n), str(e)] for i, n, e in zip(d["i"], d["n"], d["ex"])],
                })
            shapes.sort(key=lambda x: -x["count"])
            out.append({
                "table": name, "column": c.name, "kind": c.kind,
                "digits": "exact" if rule.exact else "runs",
                "usual": rule.usual, "rows": rows, "shapes": shapes,
                "placeholders": placeholders(store, t, c, rule, sum(s["count"] for s in shapes), bin_sql, loc),
            })
    return {
        "grain": grain, "tz": tz, "usual_share": USUAL_SHARE,
        "starts": starts, "ends": ends, "labels": [d.strftime("%Y-%m-%d") for d in loc], "columns": out,
    }
