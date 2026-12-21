"""Segments: a table's rows that match a few predicate clauses (`tenant = 7`, `source_system IN ('a', 'b')`),
as a table of their own.

A segment is a view of its table, so every page result that is computed from a table (counts, the loom, value
shapes) is computed the same way from a segment. It keeps its table's span: its cells line up with its table's, and
a segment that is silent for a while has empty cells there, not a shorter calendar.

What a table can be split by is decided by the data: a column, other than the time axis and the rows' own key,
that holds at least 2 values and either few of them (SPLIT_MAX) or a few that hold much of the table (very unequal
tenants: the LANES largest hold at least TOP_COVER of the rows); a number that is not an id only when it holds a
few codes, not a measure. A split draws the LANES values with the most rows,
and the rest as one more part.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from typing import Any

from silverhand.predicate import to_sql

from .store import Store, TableInfo, q

SPLIT_MAX = 100  # a column with more distinct values (names, e-mails, ids) splits a table into slivers…
LANES = 8  # … unless this many of its values (the parts a split draws, besides the rest) …
TOP_COVER = 0.3  # … hold this share of the rows
NEAR_UNIQUE = 0.2  # more distinct values than this share of the rows: an id of its own, never a split
MEASURE_MAX = 20  # a number that is not an id (an amount, seats) is a measure, unless it holds only a few codes
TOP = 24  # values listed per column: the most rows first


def view(store: Store, t: TableInfo, where: list[dict[str, Any]]) -> TableInfo:
    """The rows of `t` that match every clause of `where`, as a table: a view named after its condition, with the
    table's span. The view is made once per condition and generation of the store."""
    if not where:
        return t
    cond = to_sql({"table": t.name, "where": where})
    h = hashlib.sha1(json.dumps([t.name, where], sort_keys=True, default=str).encode()).hexdigest()[:12]
    name = f"__seg_{t.name}_{h}"
    made: dict[str, TableInfo] = store.__dict__.setdefault("_segments", {})
    key = f"{store.generation}:{name}"
    if key in made:
        return made[key]
    with store.lock:
        store.con.execute(f"CREATE OR REPLACE VIEW {q(name)} AS SELECT * FROM {q(t.name)} WHERE {cond}")
        rows, strays, undated = store.con.execute(
            f"SELECT count(*), count(*) FILTER (WHERE _x < {t.x_min!r} OR _x > {t.x_max!r}), count(*) FILTER (WHERE _x IS NULL) FROM {q(name)}"
        ).fetchone()
    seg = dataclasses.replace(t, name=name, rows=int(rows), strays=int(strays), undated=int(undated))
    made[key] = seg
    return seg


def splits(store: Store, t: TableInfo) -> list[dict[str, Any]]:
    """The columns `t` can be split by, each with its distinct values, its nulls and its TOP values by rows.
    The fewest distinct values first: those split the table into the fewest, largest parts."""
    cache: dict[str, list[dict[str, Any]]] = store.__dict__.setdefault("_splits", {})
    key = f"{store.generation}:{t.name}"
    if key in cache:
        return cache[key]
    cand = [c for c in t.columns if c.role != "x" and c.name not in t.key and c.kind != "timestamp"]
    out: list[dict[str, Any]] = []
    if cand and t.rows:
        counts = store.df("SELECT " + ", ".join(f"approx_count_distinct({q(c.name)}) AS {q(c.name)}" for c in cand) + f" FROM {q(t.name)}")
        for c in cand:
            d = int(counts[c.name].iloc[0])
            if d < 2 or d > max(SPLIT_MAX * 1.1, NEAR_UNIQUE * t.rows):
                continue
            top = store.df(
                f"SELECT {q(c.name)} v, count(*) n, count(*) OVER () d FROM {q(t.name)} WHERE {q(c.name)} IS NOT NULL "
                f"GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT {TOP}"
            )
            exact = int(top["d"].iloc[0]) if len(top) else 0
            if c.kind == "numeric" and c.role != "id" and exact > MEASURE_MAX:
                continue
            if exact < 2 or (exact > SPLIT_MAX and top["n"].iloc[:LANES].sum() < TOP_COVER * t.rows):
                continue
            nulls = store.df(f"SELECT count(*) n FROM {q(t.name)} WHERE {q(c.name)} IS NULL")["n"].iloc[0]
            out.append({
                "column": c.name, "kind": c.kind, "distinct": exact, "nulls": int(nulls),
                "values": [{"value": _plain(v), "n": int(n)} for v, n in zip(top["v"], top["n"])],
            })
    out.sort(key=lambda s: (s["distinct"], s["column"]))
    cache[key] = out
    return out


def _plain(v: Any) -> Any:
    """A value as JSON has it: numbers stay numbers (`tenant = 7`), the rest is text."""
    if isinstance(v, bool):
        return v
    if hasattr(v, "item"):
        v = v.item()
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v if isinstance(v, (int, float, str)) else str(v)
