"""Relations: rules between two columns of a table that nearly every row follows, and the rows that break them.

Two kinds, both simple enough to read as a sentence:

- **order**: one time is never after another (`picked_up_at` ≤ `delivered_at`);
- **lookup**: each value of one column has exactly one value of another (`origin_depot` → `origin_city`).

They are found from the data alone. A sample proposes the pairs, so a wide table costs little (every pair of columns
is compared on SAMPLE rows, never on the table), and the whole table then decides. A rule that follows from two
others (a ≤ b ≤ c gives a ≤ c) is left out.

For the rows that break a rule the page says when most of them lie, how far off they are, and which other fields set
them apart. The others are taken from the same time, so that what merely changed over the year is not taken for a
cause. A field that sets them apart is a clue, not a cause.
"""

from __future__ import annotations

import itertools
import math
from typing import Any

import numpy as np
import pandas as pd
from silverhand.predicate import to_sql

from .duplicates import DAYS_MAX, _bucket, _value
from .store import Store, TableInfo, q

SAMPLE = 20_000  # rows the pairs are proposed from
MIN_ROWS = 50  # rows with both values, or a pair says nothing
MAX_BREAK = 0.05  # more rows than this break it: not a rule
MIN_BEFORE = 0.01  # an order needs this share of rows with some time between the two
PER_VALUE = 5  # a lookup's column repeats: at least this many rows per value on average, or it "determines" everything
GAIN = 0.2  # a lookup leaves at most this share of the misses of always guessing the most frequent value
MIN_MISS = 0.05  # … which must miss this often, or there is nothing to look up
COVER = 0.9  # the marked time holds this share of the rows that break the rule
TIGHT = 0.4  # … and is marked only when it is at most this share of the table's span
FEW = 10  # fewer rows than this are not compared with the others
COMPARED = 20_000  # rows compared field by field, on each side
VALUES_MAX = 400  # a column with more distinct values (a name, an id of its own) is not compared
DIFFER = 0.25  # a field sets rows apart when its share differs by this much …
SURE = 5.0  # … and by this many standard errors
FIELDS = 3  # fields named
MANY = 12  # example rows of a day …
BROKEN = 8  # … of which at most this many break the rule, if there are others


def _is_date(s: pd.Series) -> bool:
    """A time column that holds days only: compared by the day, or its midnight would lie before every hour of it."""
    v = s.dropna()
    return len(v) > 0 and bool((v.dt.normalize() == v).all())


def _orders(d: pd.DataFrame, times: list[str]) -> list[dict[str, Any]]:
    out = []
    dates = {c: _is_date(d[c]) for c in times}
    for a, b in itertools.permutations(times, 2):
        by_day = dates[a] or dates[b]
        x, y = (d[a].dt.normalize(), d[b].dt.normalize()) if by_day else (d[a], d[b])
        ok = (x.notna() & y.notna()).to_numpy()
        n = int(ok.sum())
        if n < MIN_ROWS:
            continue
        after, before = int((x > y).to_numpy()[ok].sum()), int((x < y).to_numpy()[ok].sum())
        if after <= MAX_BREAK * n and before >= MIN_BEFORE * n and before > after:
            out.append({"kind": "order", "a": a, "b": b, "by_day": by_day})
    return out


def _lookups(d: pd.DataFrame, t: TableInfo) -> list[dict[str, Any]]:
    codes: dict[str, np.ndarray] = {}
    size: dict[str, int] = {}
    for c in t.columns:
        if c.kind == "timestamp":
            continue
        codes[c.name], u = pd.factorize(d[c.name])
        size[c.name] = len(u)
    # what a value can be looked up by: a code or a name, never a measured number, nor a flag
    by = [c.name for c in t.columns if c.name in codes and c.kind in ("numeric", "categorical") and not pd.api.types.is_float_dtype(d[c.name]) and size[c.name] >= 3]
    out = []
    for a in by:
        for b in codes:
            if a == b or size[b] < 2:
                continue
            ok = (codes[a] >= 0) & (codes[b] >= 0)
            n = int(ok.sum())
            if n < MIN_ROWS:
                continue
            ca, cb = codes[a][ok].astype(np.int64), codes[b][ok]
            if len(np.unique(ca)) * PER_VALUE > n:
                continue
            pair, k = np.unique(ca * size[b] + cb, return_counts=True)
            most = np.zeros(size[a], dtype=np.int64)
            np.maximum.at(most, pair // size[b], k)
            miss = 1 - most.sum() / n
            guess = 1 - np.bincount(cb).max() / n
            if guess >= MIN_MISS and miss <= MAX_BREAK and miss <= GAIN * guess:
                out.append({"kind": "lookup", "a": a, "b": b, "by_day": False})
    return out


def _direct(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Without the rules that follow from two others of their kind, and one direction of two names for one thing."""
    pairs = {(r["kind"], r["a"], r["b"]) for r in found}
    seen: set[tuple[str, str, str]] = set()
    once = []
    for r in found:  # a ↔ b: the first direction is enough
        if (r["kind"], r["b"], r["a"]) in seen:
            continue
        seen.add((r["kind"], r["a"], r["b"]))
        once.append(r)
    names = {r[x] for r in found for x in ("a", "b")}

    by_day = {(r["kind"], r["a"], r["b"]) for r in found if r["by_day"]}

    def follows(r: dict[str, Any]) -> bool:
        k, a, b = r["kind"], r["a"], r["b"]
        # rules that hold by the day say nothing about the hours
        via = seen if r["by_day"] else seen - by_day
        return any((k, a, m) in via and (k, m, b) in via and (k, m, a) not in pairs and (k, b, m) not in pairs for m in names - {a, b})

    return [r for r in once if not follows(r)]


def candidates(store: Store, t: TableInfo) -> list[dict[str, Any]]:
    cols = ", ".join(q(c.name) for c in t.columns)
    step = max(1, math.ceil(t.rows / SAMPLE))
    # rows spread by a hash of their number: the same ones each time, and not every n-th of a table with a rhythm
    d = store.df(f"SELECT {cols} FROM {q(t.name)} WHERE _x BETWEEN {t.x_min!r} AND {t.x_max!r} AND hash(_rid) % {step} = 0")
    if len(d) < MIN_ROWS:
        return []
    return _direct(_orders(d, [c.name for c in t.columns if c.kind == "timestamp"])) + _direct(_lookups(d, t))


def _judged(t: TableInfo, r: dict[str, Any]) -> str:
    """SQL: the table's rows with both values, each with `_bad` and, for a lookup, the `_usual` value of `b`."""
    a, b = q(r["a"]), q(r["b"])
    where = f"_x BETWEEN {t.x_min!r} AND {t.x_max!r} AND {a} IS NOT NULL AND {b} IS NOT NULL"
    if r["kind"] == "order":
        bad = f"{a}::DATE > {b}::DATE" if r["by_day"] else f"{a} > {b}"
        return f"(SELECT *, NULL AS _usual, {bad} AS _bad FROM {q(t.name)} WHERE {where})"
    # the most frequent value; of two as frequent, the smaller one, so that it is the same each time
    usual = f"SELECT {a} AS _k, arg_max({b}, (n, -r)) AS _usual FROM (SELECT {a}, {b}, count(*) n, row_number() OVER (ORDER BY {b}) r FROM {q(t.name)} WHERE {where} GROUP BY 1, 2) GROUP BY 1"
    return f"(SELECT t.*, u._usual, t.{b} IS DISTINCT FROM u._usual AS _bad FROM {q(t.name)} t JOIN ({usual}) u ON t.{a} = u._k WHERE {where})"


def _window(bad: np.ndarray) -> tuple[int, int] | None:
    """The shortest run of bars that holds COVER of the rows, where that is a short part of the whole."""
    total = int(bad.sum())
    if total < FEW:
        return None
    sums = np.concatenate([[0], np.cumsum(bad)])
    need = math.ceil(COVER * total)
    best: tuple[int, int] | None = None
    for i in np.flatnonzero(bad):
        j = int(np.searchsorted(sums, sums[i] + need))
        if j <= len(bad) and (best is None or j - i < best[1] - best[0]):
            best = (int(i), j)
    return best if best and best[1] - best[0] <= max(1, TIGHT * len(bad)) else None


def _native(v: Any) -> Any:
    return v.item() if isinstance(v, np.generic) else v


def _fields(bad: pd.DataFrame, others: pd.DataFrame, t: TableInfo, r: dict[str, Any]) -> list[dict[str, Any]]:
    """The fields whose values set the breaking rows apart, the clearest first, at most one per column."""
    B, O = len(bad), len(others)
    if B < FEW or O < FEW:
        return []
    out = []

    def weigh(column: str, op: str, value: Any, x: int, y: int) -> dict[str, Any] | None:
        p, o = x / B, y / O
        both = (x + y) / (B + O)
        se = math.sqrt(both * (1 - both) * (1 / B + 1 / O))
        if p - o < DIFFER or p - o < SURE * se:
            return None
        return {"column": column, "op": op, "value": value, "bad": p, "others": o}

    for c in t.columns:
        s, u = bad[c.name], others[c.name]
        got: list[dict[str, Any] | None] = [weigh(c.name, "is_null", None, int(s.isna().sum()), int(u.isna().sum()))]
        if c.kind == "timestamp":
            if not r["by_day"]:  # a time cut to its day
                got.append(weigh(c.name, "midnight", None, int((s.dt.normalize() == s).sum()), int((u.dt.normalize() == u).sum())))
        elif c.name != r["b"] and c.name not in t.key and not pd.api.types.is_float_dtype(s) and pd.concat([s, u]).nunique() <= VALUES_MAX:
            for v, x in s.value_counts().head(3).items():
                got.append(weigh(c.name, "in", _native(v), int(x), int((u == v).sum())))
        best = max((g for g in got if g), key=lambda g: g["bad"] - g["others"], default=None)
        if best:
            out.append(best)
    out.sort(key=lambda g: g["others"] - g["bad"])
    return out[:FIELDS]


def _off(bad: pd.DataFrame, r: dict[str, Any], total: int) -> dict[str, Any]:
    """How the breaking rows break it, in numbers a sentence can be made of."""
    if r["kind"] == "order":
        x, y = bad[r["a"]], bad[r["b"]]
        if r["by_day"]:
            x, y = x.dt.normalize(), y.dt.normalize()
        ms = (x - y).dt.total_seconds() * 1000
        few = sorted(float(v) for v in ms.unique()) if ms.nunique() <= 3 and len(ms) >= FEW else None
        return {"median": float(ms.median()), "max": float(ms.max()), "always": few}
    g = bad.groupby([bad[r["a"]].astype(str), bad[r["b"]].astype(str), bad["_usual"].astype(str)]).size().sort_values(ascending=False, kind="stable")
    (a, b, usual), n = g.index[0], int(g.iloc[0])
    return {"kinds": len(g), "top": {"a": a, "b": b, "usual": usual, "share": n / len(bad)}}


def measure(store: Store, t: TableInfo, r: dict[str, Any], tz: str) -> dict[str, Any] | None:
    """One rule on the whole table, or None when too many rows break it there."""
    src = _judged(t, r)
    grain = "day" if (t.x_max - t.x_min) / 86_400_000 <= DAYS_MAX else "week"
    bucket = _bucket(tz, grain)
    per = store.df(f"SELECT {bucket} b, count(*) n, count(*) FILTER (WHERE _bad) k FROM {src} GROUP BY 1 ORDER BY 1")
    n, k = int(per["n"].sum()), int(per["k"].sum())
    if n < MIN_ROWS or k > MAX_BREAK * n:
        return None
    buckets = [d.strftime("%Y-%m-%d") for d in pd.date_range(per["b"].iloc[0], per["b"].iloc[-1], freq="D" if grain == "day" else "7D")]
    rows, broken = (per.set_index("b")[c].reindex(buckets, fill_value=0).to_numpy(dtype=np.int64) for c in ("n", "k"))
    out: dict[str, Any] = {
        "id": f"{t.name}~{r['kind']}~{r['a']}~{r['b']}", "table": t.name, "kind": r["kind"], "a": r["a"], "b": r["b"], "by_day": r["by_day"],
        "rows": n, "broken": k, "grain": grain, "buckets": buckets, "counts": rows.tolist(), "breaks": broken.tolist(),
        "window": None, "fields": [], "off": None, "last": None, "scope": None,
    }
    if not k:
        return out
    win = _window(broken)
    inside = "TRUE"
    if win:
        i, j = win
        out["window"] = {"from": buckets[i], "to": buckets[j - 1], "share": float(broken[i:j].sum() / k)}
        inside = f"{bucket} BETWEEN '{buckets[i]}' AND '{buckets[j - 1]}'"
    cols = ", ".join(q(c.name) for c in t.columns)
    pick = f"SELECT {cols}, _usual, _x FROM {src} WHERE {{}} ORDER BY hash(_rid), _rid LIMIT {COMPARED}"
    bad = store.df(pick.format(f"_bad AND {inside}"))
    others = store.df(pick.format(f"NOT _bad AND {inside}"))
    out["fields"] = _fields(bad, others, t, r)
    out["off"] = _off(bad if win is None else store.df(pick.format("_bad")), r, k)
    out["last"] = buckets[int(np.flatnonzero(broken)[-1])]
    # what a finding is filed with: a time and fields every breaking row there has. A predicate cannot compare two
    # columns, so it holds other rows as well: how many, the page says
    lo, hi = store.df(f"SELECT min(_x) a, max(_x) b FROM {src} WHERE _bad AND {inside}").iloc[0]
    where = [{"column": f["column"], "op": "is_null"} if f["op"] == "is_null" else {"column": f["column"], "op": "in", "values": [f["value"]]}
             for f in out["fields"] if f["op"] != "midnight" and f["bad"] == 1.0]
    cond = f"_x BETWEEN {float(lo)!r} AND {float(hi)!r} AND {to_sql({'table': t.name, 'where': where})}"
    got = store.df(f"SELECT count(*) n, (SELECT count(*) FROM {src} WHERE _bad AND {cond}) k FROM {q(t.name)} WHERE {cond}").iloc[0]
    out["scope"] = {"from": float(lo), "to": float(hi), "where": where, "rows": int(got["n"]), "broken": int(got["k"])}
    return out


def profile(store: Store, tz: str) -> dict[str, Any]:
    """What GET /api/relations gives: every rule of every table, those with breaking rows first."""
    found = []
    for t in sorted(store.tables.values(), key=lambda t: t.order):
        for r in candidates(store, t):
            m = measure(store, t, r, tz)
            if m:
                found.append(m)
    found.sort(key=lambda m: not m["broken"])
    return {"tz": tz, "relations": found}


def rows(store: Store, t: TableInfo, kind: str, a: str, b: str, by_day: bool, tz: str, on: str) -> dict[str, Any]:
    """What GET /api/relations/{table}/rows gives: example rows of one bar, in the order of time, with every column."""
    r = {"kind": kind, "a": a, "b": b, "by_day": by_day}
    grain = "day" if (t.x_max - t.x_min) / 86_400_000 <= DAYS_MAX else "week"
    cols = [c.name for c in t.columns]
    d = store.df(
        f"SELECT * FROM (SELECT {', '.join(q(c) for c in cols)}, _usual, _bad, _x, _rid, row_number() OVER (PARTITION BY _bad ORDER BY hash(_rid), _rid) _n "
        f"FROM {_judged(t, r)} WHERE {_bucket(tz, grain)} = '{on}') WHERE _n <= {MANY}")
    broken = int(min(d["_bad"].sum(), max(BROKEN, MANY - int((~d["_bad"].astype(bool)).sum()))))
    bad = d["_bad"].astype(bool)
    d = d[(bad & (d["_n"] <= broken)) | (~bad & (d["_n"] <= MANY - broken))].sort_values(["_x", "_rid"])
    vals = d[cols].itertuples(index=False)
    return {"table": t.name, "on": on, "columns": cols,
            "rows": [{"bad": bool(x), "usual": None if kind == "order" else _value(u), "cells": [_value(v) for v in row]} for row, x, u in zip(vals, d["_bad"], d["_usual"])]}
