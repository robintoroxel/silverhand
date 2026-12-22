"""Duplicates: the rows of a table that share the values of some chosen columns (a key), and what differs among them.

Two rows with the same key need not be copies. Copies are alike in every other column, or differ only in when they
were loaded; rows that differ in what they measure are records of their own under a wrong key. So the groups of rows
with one key are sorted by their pattern: the columns that differ within the group.

Finding them takes two steps, so that a table of 20 million rows answers in seconds: the hashes of the key that occur
more than once (one narrow scan), then a comparison of all columns on those rows only. A key that is far too broad
(half of the rows, or more than MAX_COMPARE of them, share theirs with another) is not compared: only its largest
groups are shown.

An empty id is no id: a row where a column of the table's own key is empty has no duplicates by that column, nor has
a row where every chosen column is empty. Empty values in other columns are values like any other.
"""

from __future__ import annotations

import re
from collections import OrderedDict
from dataclasses import dataclass
from threading import Lock
from typing import Any

import numpy as np
import pandas as pd

from .sample import _cell
from .store import Store, TableInfo, q

BROAD = 0.5  # a key that this share of the rows repeats does not make a row unique
MAX_COMPARE = 1_000_000  # rows compared column by column
TOP_PATTERNS = 4  # patterns named; the others are one more, REST
REST = "rest"
GROUPS = 60  # groups shown at first
MAX_GROUPS = 600
ROWS = 5  # rows shown of a group
DAYS_MAX = 400  # more days than this are drawn as weeks
KEPT = 8  # results kept in memory
MOSTLY = 0.5  # a column that repeats more than this share of its values (a status, a country) is nobody's idea of a key
MARGIN = 0.15  # approximate counts are off by less than this: the columns near MOSTLY are counted exactly as well
LOAD = re.compile(r"^(ingested|uploaded|loaded|landed|imported)_at$")  # columns that say when a row was loaded


@dataclass
class Found:
    rows: int
    empty: int  # rows left out for an empty key
    groups: int
    inside: int  # rows in a group
    broad: bool
    names: list[str]  # the columns not in the key: a pattern has one 0 or 1 for each
    g: pd.DataFrame  # per group, the largest first: gid, n, pat
    r: pd.DataFrame  # per row of a group, by group and time: gid, rid, x, bucket, extra, gap (ms since the row before)
    by: dict[str, str]  # per pattern, the time column its gaps are measured in
    median: dict[str, float]  # per pattern, the median gap in ms
    grain: str
    buckets: list[str]  # the start days of the chart's bars
    counts: list[int]  # rows per bar


_found: OrderedDict[tuple, Found] = OrderedDict()
_lock = Lock()


def _bucket(tz: str, grain: str) -> str:
    return f"strftime(date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000))), '%Y-%m-%d')"


def _present(t: TableInfo, key: list[str]) -> str:
    """SQL: the row has a key to compare."""
    own = [f"{q(c)} IS NOT NULL" for c in key if c in t.key]
    return " AND ".join([*own, "(" + " OR ".join(f"{q(c)} IS NOT NULL" for c in key) + ")"])


def find(store: Store, t: TableInfo, key: list[str], tz: str) -> Found:
    """The groups of rows of `t` that share `key`, kept in memory for the next look at them."""
    k = (id(store), store.generation, t.name, tuple(key), tz)
    with _lock:
        if k in _found:
            _found.move_to_end(k)
            return _found[k]
    f = _find(store, t, key, tz)
    with _lock:
        _found[k] = f
        while len(_found) > KEPT:
            _found.popitem(last=False)
    return f


def _find(store: Store, t: TableInfo, key: list[str], tz: str) -> Found:
    names = [c.name for c in t.columns if c.name not in key]
    grain = "day" if (t.x_max - t.x_min) / 86_400_000 <= DAYS_MAX else "week"
    bucket = _bucket(tz, grain)
    per = store.df(f"SELECT {bucket} b, count(*) n FROM {q(t.name)} WHERE _x BETWEEN {t.x_min!r} AND {t.x_max!r} GROUP BY 1 ORDER BY 1")
    buckets: list[str] = []
    counts: list[int] = []
    if len(per):
        n = dict(zip(per["b"], per["n"]))
        buckets = [d.strftime("%Y-%m-%d") for d in pd.date_range(per["b"].iloc[0], per["b"].iloc[-1], freq="D" if grain == "day" else "7D")]
        counts = [int(n.get(b, 0)) for b in buckets]

    none_g = pd.DataFrame({"gid": pd.Series(dtype="int64"), "n": pd.Series(dtype="int64"), "pat": pd.Series(dtype=str)})
    none_r = pd.DataFrame({"gid": pd.Series(dtype="int64"), "rid": pd.Series(dtype="int64"), "x": pd.Series(dtype=float), "bucket": pd.Series(dtype=object), "extra": pd.Series(dtype=bool), "gap": pd.Series(dtype=float)})
    if not key:
        return Found(t.rows, 0, 0, 0, False, names, none_g, none_r, {}, {}, grain, buckets, counts)

    cols = ", ".join(q(c) for c in key)
    h, ok = f"hash({cols})", _present(t, key)
    with store.lock:
        cur = store.cursor()  # a connection of its own: its temporary tables are seen by no other request
    try:
        cur.execute(f"CREATE TEMP TABLE twice AS SELECT {h} h, count(*) n FROM {q(t.name)} WHERE {ok} GROUP BY 1 HAVING count(*) > 1")
        groups, inside = cur.execute("SELECT count(*), coalesce(sum(n), 0) FROM twice").fetchone()
        empty = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE NOT ({ok})").fetchone()[0]
        if not groups:
            return Found(t.rows, int(empty), 0, 0, False, names, none_g, none_r, {}, {}, grain, buckets, counts)
        broad = inside > BROAD * t.rows or inside > MAX_COMPARE
        if broad:  # the first rows of the largest groups; min(…, n) keeps n rows per group while it scans, a window would sort them all
            pick = f"(SELECT h FROM twice ORDER BY n DESC, h LIMIT {GROUPS})"
            which = f"_rid IN (SELECT unnest(min(_rid, {ROWS})) FROM {q(t.name)} WHERE {ok} AND {h} IN {pick} GROUP BY {h})"
        else:
            which = f"{ok} AND {h} IN (SELECT h FROM twice)"
        cur.execute(f"CREATE TEMP TABLE c AS SELECT * FROM {q(t.name)} WHERE {which}")
        # by the values themselves, not their hash: two keys with one hash are two groups
        cur.execute(f"CREATE TEMP TABLE d AS SELECT *, dense_rank() OVER (ORDER BY {cols}) gid FROM c")
        # hash() of an empty value is a value: one empty and one filled cell differ, two empty ones do not
        differs = [f"CASE WHEN min(hash({q(c)})) = max(hash({q(c)})) THEN '0' ELSE '1' END" for c in names]
        pat = " || ".join(differs) or "''"
        # of a broad key's groups only a few rows are here: their size comes from the first step
        size, source = ("any_value(k)", f"(SELECT d.*, twice.n k FROM d JOIN twice ON twice.h = {h})") if broad else ("count(*)", "d")
        g = cur.execute(f"SELECT gid, {size} n, {pat} pat, min(_rid) r0 FROM {source} GROUP BY gid HAVING count(*) > 1 ORDER BY 2 DESC, r0").df()
        times = _times(t)
        at = ", ".join(f"epoch_us({q(c)}::TIMESTAMP) / 1000.0 t{i}" for i, c in enumerate(times))
        r = cur.execute(f"SELECT gid, _rid rid, _x x, {bucket} bucket, {at} FROM d").df()
    finally:
        cur.close()
    r = r[r["gid"].isin(g["gid"])]
    # the time between the rows of a group: by the first time column that differs in its pattern (the table's own time,
    # else when they were loaded), so that all groups of a pattern are measured alike. Where none differs it is 0
    at_of = {p: next((i for i, c in enumerate(times) if c in names and p[names.index(c)] == "1"), 0) for p in g["pat"].unique()}
    pat_of = r["gid"].map(g.set_index("gid")["pat"])
    r["t"] = r[[f"t{i}" for i in range(len(times))]].to_numpy(dtype=float)[np.arange(len(r)), pat_of.map(at_of).to_numpy(dtype=int)]
    r = r.assign(pat=pat_of).sort_values(["gid", "t", "rid"], ignore_index=True)
    r["extra"] = r["gid"].duplicated()
    r["gap"] = r.groupby("gid")["t"].diff()
    by, median = {}, {}
    if not broad:  # of a broad key only some rows are here: the time between them says nothing
        by = {p: times[i] for p, i in at_of.items()}
        median = {p: float(m) for p, m in r.groupby("pat")["gap"].median().dropna().items()}
    r = r[["gid", "rid", "x", "bucket", "extra", "gap"]]
    if not broad:
        groups, inside = len(g), len(r)
    return Found(t.rows, int(empty), int(groups), int(inside), bool(broad), names, g[["gid", "n", "pat"]], r, by, median, grain, buckets, counts)


def columns(store: Store, t: TableInfo) -> dict[str, dict[str, int]]:
    """What GET /api/duplicates/{table}/columns gives: for each column that repeats few of its values or none, how many
    rows repeat the value of another one (`repeats`, the duplicates that column alone would find) and how many are empty.

    An approximate count of all columns in one scan leaves out those that mostly repeat; the others are counted exactly,
    since one repeated value is what tells a unique column from another."""
    with store.lock:
        cur = store.cursor()
    try:
        names = [c.name for c in t.columns]
        each = ", ".join(f"count({q(c)}), approx_count_distinct({q(c)})" for c in names)
        rows, *n = cur.execute(f"SELECT count(*), {each} FROM {q(t.name)}").fetchone()
        filled = dict(zip(names, n[::2]))
        # of fewer than two values none can repeat: that says nothing
        few = [c for c, d in zip(names, n[1::2]) if filled[c] > 1 and d >= (1 - MOSTLY - MARGIN) * filled[c]]
        out = {}
        for c in few:  # one at a time: each holds all values of its column in memory
            repeats = filled[c] - cur.execute(f"SELECT count(DISTINCT {q(c)}) FROM {q(t.name)}").fetchone()[0]
            if repeats <= MOSTLY * filled[c]:
                out[c] = {"repeats": int(repeats), "empty": int(rows - filled[c])}
        return out
    finally:
        cur.close()


def _times(t: TableInfo) -> list[str]:
    """The table's time columns: its own time first, then when a row was loaded, then the others."""
    others = [c.name for c in t.columns if c.kind == "timestamp" and c.name != t.x]
    return [t.x, *sorted(others, key=lambda c: not LOAD.search(c))]


def _value(v: Any) -> Any:
    if isinstance(v, pd.Timestamp) and not pd.isna(v):
        s = v.isoformat(sep=" ")
        return s.rstrip("0").rstrip(".") if "." in s else s.removesuffix(" 00:00:00")
    return _cell(v)


def look(store: Store, t: TableInfo, key: list[str], tz: str, pattern: str | None = None, on: str | None = None,
         limit: int = GROUPS) -> dict[str, Any]:
    """What GET /api/duplicates/{table} gives: the number of duplicates, their patterns, how they spread over time, and
    the groups themselves. `pattern` ("0" and "1" per column outside the key, or "rest") and `on` (a bar of the
    chart, by its first day) keep to some of them."""
    f = find(store, t, key, tz)
    cols = [c.name for c in t.columns]
    out: dict[str, Any] = {
        "table": t.name, "key": key, "columns": cols, "rows": f.rows, "empty": f.empty, "groups": f.groups,
        "inside": f.inside, "extra": f.inside - f.groups, "broad": f.broad, "patterns": [], "rest": 0,
        "grain": f.grain, "buckets": f.buckets, "counts": f.counts, "dupes": [0] * len(f.buckets),
        "shown": None, "sample": [], "example": None,
    }
    if not f.groups:
        one = store.df(f"SELECT {', '.join(q(c) for c in cols)} FROM {q(t.name)} ORDER BY _rid LIMIT 1")
        out["example"] = [_value(v) for v in one.iloc[0]] if len(one) else None
        return out

    g, r = f.g, f.r
    if not f.broad:
        by = (g["n"] - 1).groupby(g["pat"]).sum().sort_values(ascending=False, kind="stable")
        top = list(by.index[:TOP_PATTERNS])
        out["patterns"] = [{"id": p, "columns": _named(f, p), "extra": int(by[p]), "by": f.by.get(p), "median": f.median.get(p)} for p in top]
        out["rest"] = int(by.iloc[TOP_PATTERNS:].sum())
        if pattern is not None:
            g = g[~g["pat"].isin(top)] if pattern == REST else g[g["pat"] == pattern]
            r = r[r["gid"].isin(g["gid"])]
        per = r[r["extra"]].groupby("bucket").size()
        out["dupes"] = [int(per.get(b, 0)) for b in f.buckets]
        if on is not None:
            g = g[g["gid"].isin(r.loc[r["bucket"] == on, "gid"])]
            r = r[r["gid"].isin(g["gid"])]
        x = r["x"]
        differs = np.array([[ch == "1" for ch in p] for p in g["pat"]], dtype=bool).reshape(len(g), len(f.names))
        out["shown"] = {
            "groups": len(g), "extra": int(r["extra"].sum()),
            "from": float(x.min()) if x.notna().any() else None, "to": float(x.max()) if x.notna().any() else None,
            "undated": int(x.isna().sum()),
            "differs": {c: int(differs[:, i].sum()) for i, c in enumerate(f.names)},
        }

    g = g.head(min(limit, MAX_GROUPS))
    r = r[r["gid"].isin(g["gid"])]
    r = r[r.groupby("gid").cumcount() < ROWS]
    if len(r):
        rids = ", ".join(str(int(i)) for i in r["rid"])
        rows = store.df(f"SELECT _rid, {', '.join(q(c) for c in cols)} FROM {q(t.name)} WHERE _rid IN ({rids})").set_index("_rid")
        cells = {int(i): [_value(v) for v in row] for i, row in zip(rows.index, rows.itertuples(index=False))}
        mine = r.groupby("gid")["rid"].apply(list)
        gaps = r.groupby("gid")["gap"].apply(lambda s: [None if pd.isna(v) else float(v) for v in s.iloc[1:]])
        out["sample"] = [
            {"n": int(n), "differs": _named(f, p), "rows": [cells[int(i)] for i in mine[gid]],
             "by": f.by.get(p), "gaps": gaps[gid] if p in f.by else [], "median": f.median.get(p)}
            for gid, n, p in g.itertuples(index=False)
        ]
    return out


def _named(f: Found, pat: str) -> list[str]:
    return [c for c, ch in zip(f.names, pat) if ch == "1"]
