"""Rules the data keeps, learned from the data itself, for the scan's rule tests. No semantics: no column is
known to be a key, a date or an amount; each rule is found because the values keep it almost without exception.

  key reuse       a column whose values are unique (in the first 30 % of the data): rows that repeat an earlier
                  value with other content (exact copies are the duplicates test's)
  column order    two time columns, a ≤ b in ≥ 99.5 % of rows: rows with a > b (also the gap b − a, as a column)
  rules           A → B: within a week, one value of A goes with one value of B; rows whose B differs from the
                  one their A otherwise has *at the same time* (a clean change-over from one B to another is not a
                  break: the two do not interleave)
  references      every value of X is a value of Y (another column, often another table), and was there first:
                  rows whose X is not in Y, or not yet
  sequence        within each value of G (a shipment, a session), S moves through its values in a few usual
                  steps: rows that take a step that is otherwise (almost) never taken
  column swap     two numeric columns whose values lie far apart: rows where each looks like the other's
  time precision  the share of a time column's values at whole seconds, minutes, hours or midnight
  digits          the share of a number column's values with 0, 1, 2 … decimals, or whole tens, hundreds, thousands

A rule is a SQL condition over the table's columns: the rows that break it (`cond`, or `rows`: a query of the
_rid of those rows, materialized once per data generation), and the rows it speaks about (`applies`).
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np

from .store import ColumnInfo, Store, TableInfo, q

SAMPLE = 200_000
EARLY = 0.3  # key reuse: the first 30 % of the span must be unique
UNIQUE = 0.995
ORDER_HOLDS = 0.995
FD_BREAKS = 0.005  # at most this share of rows in interleaved conflicts (or breaks on few days), for A → B to be a rule
FD_STEADY = 0.95  # consecutive rows of one A with the same B
FD_INFORMATIVE = 0.5  # rows in (A, week) groups of two or more
FD_MAX_DISTINCT = 5000
REF_MIN_DISTINCT = 200
REF_HOLDS = 0.995
REF_PRECEDES_TOL_MS = 60_000
SEQ_RARE = 0.0025  # a step taken by less than this share of all steps is rare
SEQ_MAX_ROWS = 5_000_000
SWAP_HOLDS = 0.995
INT_TYPES = ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT")


@dataclass
class Rule:
    test: str  # the scan test that watches it
    column: str  # what the finding is about: a column, or "a ≤ b", "a ↔ b", "A → B"
    text: str  # the rule in words
    applies: str  # SQL: rows the rule speaks about (the share's denominator)
    cond: str | None = None  # SQL: the row breaks the rule
    rows: str | None = None  # or: a query of the _rid of the rows that break it
    value: str | None = None  # a class of `expr` (time precision, digits)
    expr: str | None = None  # SQL: the class of a row (time precision, digits)
    up: bool = True
    down: bool = False

    def to_json(self) -> dict[str, Any]:
        return {k: v for k, v in asdict(self).items() if v is not None}


def cond_sql(store: Store, rule: dict[str, Any] | Rule) -> str:
    """The rule's row condition, ready for a WHERE: a `rows` query is materialized once per data generation
    (a table of _rid in the same in-memory database), so the detail view does not rerun a window over the table."""
    r = rule.to_json() if isinstance(rule, Rule) else rule
    if r.get("cond"):
        return f"({r['cond']})"
    name = f"_rv_{store.generation}_{hashlib.sha1(r['rows'].encode()).hexdigest()[:12]}"
    with store.lock:
        store.con.execute(f"CREATE TABLE IF NOT EXISTS {name} AS SELECT DISTINCT _rid FROM ({r['rows']}) WHERE _rid IS NOT NULL")
    return f"(_rid IN (SELECT _rid FROM {name}))"


# ------------------------------------------------------------------ helpers
_types: dict[tuple[int, str], dict[str, str]] = {}


def types(store: Store, t: TableInfo) -> dict[str, str]:
    key = (store.generation, t.name)
    if key not in _types:
        df = store.df(f"DESCRIBE {q(t.name)}")
        _types[key] = {r["column_name"]: str(r["column_type"]).upper() for _, r in df.iterrows()}
    return _types[key]


def is_int(store: Store, t: TableInfo, c: ColumnInfo) -> bool:
    return types(store, t).get(c.name, "").startswith(INT_TYPES)


def _sample(t: TableInfo) -> str:
    return f"(SELECT * FROM {q(t.name)} USING SAMPLE reservoir({SAMPLE} ROWS) REPEATABLE (7))" if t.rows > SAMPLE else q(t.name)


def _lit(v: Any) -> str:
    return "'" + str(v).replace("'", "''") + "'"


def _pct(v: float) -> str:
    return f"{v * 100:.1f} %" if v < 0.999 else f"{v * 100:.2f} %"


_stats: dict[tuple[int, str, str], tuple[int, int]] = {}


def distinct(store: Store, t: TableInfo, c: ColumnInfo) -> tuple[int, int]:
    """(non-null rows, distinct values) over the whole table."""
    key = (store.generation, t.name, c.name)
    if key not in _stats:
        r = store.df(f"SELECT count({q(c.name)}) nn, approx_count_distinct({q(c.name)}) d FROM {q(t.name)}").iloc[0]
        _stats[key] = (int(r["nn"]), int(r["d"]))
    return _stats[key]


def _discrete(store: Store, t: TableInfo, c: ColumnInfo) -> bool:
    k = store.df(f"SELECT count(*) k FROM {q(t.name)} WHERE {q(c.name)} IS NOT NULL GROUP BY {q(c.name)} ORDER BY 1 DESC LIMIT 13")["k"].to_numpy(float)
    nn, _ = distinct(store, t, c)
    return len(k) > 0 and k[:12].sum() >= 0.99 * nn


def holds(store: Store, src: str, applies: str, bad: str, strict: float) -> tuple[bool, float]:
    """Whether the rows of `src` keep a rule: at most `strict` of them break it, or at most 5 % do and the breaks
    crowd into at most a tenth of the days (a two-week fault in a small table is several percent of its rows,
    but no rule at all breaks on most days)."""
    r = store.df(
        f"SELECT count(*) FILTER (WHERE {applies}) n, count(*) FILTER (WHERE ({applies}) AND ({bad})) k, "
        f"count(DISTINCT d) FILTER (WHERE {applies}) nd, count(DISTINCT d) FILTER (WHERE ({applies}) AND ({bad})) bad_days "
        f"FROM (SELECT *, floor(_x / 86400000) d FROM {src})"
    ).iloc[0]
    n = float(r["n"])
    if n < 100:
        return False, 0.0
    share = float(r["k"]) / n
    return share <= strict or (share <= 0.05 and float(r["bad_days"]) <= 0.1 * float(r["nd"])), share


def _all_cols(t: TableInfo) -> str:
    return ", ".join(q(c.name) for c in t.columns)


# ------------------------------------------------------------------ key reuse
def key_reuse(store: Store, t: TableInfo) -> list[Rule]:
    out = []
    cut = t.x_min + EARLY * (t.x_max - t.x_min)
    for c in t.columns:
        if c.kind not in ("numeric", "categorical") or c.role == "x" or (c.kind == "numeric" and not is_int(store, t, c)):
            continue
        cq = q(c.name)
        r = store.df(f"SELECT count({cq}) nn, count(DISTINCT {cq}) d FROM {q(t.name)} WHERE _x >= {t.x_min!r} AND _x <= {cut!r}").iloc[0]
        nn, d = int(r["nn"]), int(r["d"])
        if nn < 100 or d < UNIQUE * nn:
            continue
        h = f"hash(row({_all_cols(t)}))"
        rows = (f"SELECT _rid FROM (SELECT _rid, row_number() OVER w rn, {h} h, first_value({h}) OVER w h0 FROM {q(t.name)} "
                f"WHERE {cq} IS NOT NULL WINDOW w AS (PARTITION BY {cq} ORDER BY _x, _rid)) WHERE rn > 1 AND h <> h0")
        out.append(Rule("key reuse", c.name, f"each value of {c.name} occurs once ({d:,} distinct in the first {nn:,} rows)",
                        applies=f"{cq} IS NOT NULL", rows=rows))
    return out


# ------------------------------------------------------------------ column order
def order_pairs(store: Store, t: TableInfo) -> list[tuple[str, str, float]]:
    """(a, b, share a ≤ b) for the table's time columns where a ≤ b almost always and a < b mostly."""
    cols = [c.name for c in t.columns if c.kind == "timestamp"]
    if len(cols) < 2:
        return []
    sel, pairs = [], []
    for a in cols:
        for b in cols:
            if a == b:
                continue
            pairs.append((a, b))
            sel.append(f"count(*) FILTER (WHERE {q(a)} <= {q(b)}) le_{len(pairs)}, count(*) FILTER (WHERE {q(a)} < {q(b)}) lt_{len(pairs)}, "
                       f"count(*) FILTER (WHERE {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL) n_{len(pairs)}")
    src = f"(SELECT * FROM {_sample(t)} WHERE _x >= {t.x_min!r} AND _x <= {t.x_max!r})"
    r = store.df(f"SELECT {', '.join(sel)} FROM {src}").iloc[0]
    out = []
    for i, (a, b) in enumerate(pairs, 1):
        n = float(r[f"n_{i}"])
        if n < 100 or r[f"lt_{i}"] < 0.5 * n or r[f"le_{i}"] < 0.95 * n:
            continue
        ok, share = holds(store, src, f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL", f"{q(a)} > {q(b)}", 1 - ORDER_HOLDS)
        if ok:
            out.append((a, b, 1 - share))
    return out


def column_order(store: Store, t: TableInfo) -> list[Rule]:
    return [Rule("column order", f"{a} ≤ {b}", f"{a} ≤ {b} in {_pct(s)} of rows", applies=f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL",
                 cond=f"{q(a)} > {q(b)}") for a, b, s in order_pairs(store, t)]


def gap_expr(a: str, b: str) -> str:
    """b − a in seconds."""
    return f"((epoch_ms({q(b)}::TIMESTAMP) - epoch_ms({q(a)}::TIMESTAMP)) / 1000.0)"


# ------------------------------------------------------------------ rules (A → B)
def _fd_rows(src: str, a: str, b: str) -> str:
    return (f"WITH r AS (SELECT _rid, _x, {q(a)} a, {q(b)} b, date_trunc('week', to_timestamp(_x / 1000)) w FROM {src} "
            f"WHERE {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL), "
            f"g AS (SELECT a, w, b, count(*) c, min(_x) lo, max(_x) hi FROM r GROUP BY ALL), "
            f"x AS (SELECT DISTINCT g1.a, g1.w, g1.b FROM g g1 JOIN g g2 ON g1.a = g2.a AND g1.w = g2.w AND g1.b <> g2.b "
            f"AND g1.lo <= g2.hi AND g2.lo <= g1.hi AND g1.c <= g2.c) "
            f"SELECT r._rid FROM r JOIN x ON r.a = x.a AND r.w = x.w AND r.b = x.b")


def dependencies(store: Store, t: TableInfo) -> list[Rule]:
    cand_a, cand_b = [], []
    for c in t.columns:
        if c.role == "x" or c.kind in ("timestamp",):
            continue
        nn, d = distinct(store, t, c)
        if nn < 100 or d < 2:
            continue
        top = store.df(f"SELECT max(k) m FROM (SELECT count(*) k FROM {_sample(t)} WHERE {q(c.name)} IS NOT NULL GROUP BY {q(c.name)})")["m"].iloc[0]
        if top is None or top >= 0.98 * min(nn, SAMPLE):
            continue  # (nearly) one value: it determines nothing and anything determines it
        if c.kind != "boolean" and d <= FD_MAX_DISTINCT and nn / d >= 3 and (c.kind == "categorical" or is_int(store, t, c)):
            cand_a.append(c.name)
        if d < 0.9 * nn:
            cand_b.append(c.name)
    out = []
    src = _sample(t)
    for a in cand_a:
        for b in cand_b:
            if a == b:
                continue
            r = store.df(
                f"WITH s AS (SELECT * FROM {src} WHERE {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL), "
                f"gs AS (SELECT {q(a)}, date_trunc('week', to_timestamp(_x / 1000)) w, count(*) c FROM s GROUP BY ALL) "
                f"SELECT (SELECT count(*) FROM s) n, (SELECT coalesce(sum(c), 0) FROM gs WHERE c >= 2) multi"
            ).iloc[0]
            n = float(r["n"])
            if n < 100 or float(r["multi"]) < FD_INFORMATIVE * n:
                continue
            # one B at a time: the next row of the same A almost always has the same B (changes are rare)
            same = store.df(f"SELECT avg(CASE WHEN b = p THEN 1.0 ELSE 0.0 END) s FROM (SELECT {q(b)} b, lag({q(b)}) OVER "
                            f"(PARTITION BY {q(a)} ORDER BY _x, _rid) p FROM {src} WHERE {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL) WHERE p IS NOT NULL")["s"].iloc[0]
            if same is None or same < FD_STEADY:
                continue
            ok, share = holds(store, src, f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL", f"_rid IN (SELECT _rid FROM ({_fd_rows(src, a, b)}))", FD_BREAKS)
            if not ok:
                continue
            out.append(Rule("rules", f"{a} → {b}", f"each {a} goes with one {b} at a time ({_pct(1 - share)} of rows)",
                            applies=f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL", rows=_fd_rows(q(t.name), a, b)))
    # A → B and B → A both hold when the two are one-to-one: keep one direction
    seen, keep = set(), []
    for r in out:
        a, b = r.column.split(" → ")
        if (b, a) in seen:
            continue
        seen.add((a, b))
        keep.append(r)
    return keep


# ------------------------------------------------------------------ references
_ref_cache: dict[int, list[tuple[str, str, str, int]]] = {}


def _ref_columns(store: Store) -> list[tuple[str, str, str, int]]:
    """(table, column, type family, distinct) of every column that can take part in a reference: ids, integers
    with many values, text with many values."""
    if store.generation not in _ref_cache:
        out = []
        for t in store.tables.values():
            for c in t.columns:
                if c.kind not in ("numeric", "categorical") or c.role == "x":
                    continue
                integer = c.kind == "numeric" and is_int(store, t, c)
                if c.kind == "numeric" and not integer:
                    continue
                nn, d = distinct(store, t, c)
                if d < REF_MIN_DISTINCT or (integer and c.role != "id" and d < 1000):
                    continue
                out.append((t.name, c.name, "int" if integer else "text", d))
        _ref_cache[store.generation] = out
    return _ref_cache[store.generation]


def references(store: Store, t: TableInfo) -> list[Rule]:
    cols = _ref_columns(store)
    out = []
    for tx, x, fam, dx in cols:
        if tx != t.name or x in t.key:  # the table's own key names its rows, it points nowhere
            continue
        xq = q(x)
        vals = f"(SELECT DISTINCT {xq} v FROM {_sample(t)} WHERE {xq} IS NOT NULL LIMIT 2000)"
        best = None
        for ty, y, fam_y, dy in sorted(cols, key=lambda c: c[3]):
            if fam_y != fam or (ty, y) == (tx, x) or dy < 0.5 * min(dx, 2000):
                continue
            share = store.df(f"SELECT avg(CASE WHEN v IN (SELECT {q(y)} FROM {q(ty)}) THEN 1.0 ELSE 0.0 END) s FROM {vals}")["s"].iloc[0]
            if share is not None and share >= 0.9:
                best = (ty, y)
                break  # the tightest superset: fewest distinct values
        if best is None:
            continue
        ty, y = best
        firsts = f"(SELECT {q(y)} v, min(_x) f FROM {q(ty)} WHERE {q(y)} IS NOT NULL GROUP BY 1)"
        src = (f"(SELECT a.*, b.v IS NULL AS _missing, (b.v IS NULL OR b.f > a._x + {REF_PRECEDES_TOL_MS}) AS _late "
               f"FROM {_sample(t)} a LEFT JOIN {firsts} b ON a.{xq} = b.v)")
        ok, missing = holds(store, src, f"{xq} IS NOT NULL", "_missing", 1 - REF_HOLDS)
        if not ok:
            continue
        where = f"{ty}.{y}" if ty != t.name else y
        precedes, late = holds(store, src, f"{xq} IS NOT NULL", "_late", 1 - REF_HOLDS)
        if precedes:
            rows = (f"SELECT a._rid FROM {q(t.name)} a LEFT JOIN {firsts} b ON a.{xq} = b.v "
                    f"WHERE a.{xq} IS NOT NULL AND (b.v IS NULL OR b.f > a._x + {REF_PRECEDES_TOL_MS})")
            text = f"every {x} is a {where} that was there before ({_pct(1 - late)} of rows)"
        else:
            rows = f"SELECT a._rid FROM {q(t.name)} a WHERE a.{xq} IS NOT NULL AND a.{xq} NOT IN (SELECT {q(y)} FROM {q(ty)} WHERE {q(y)} IS NOT NULL)"
            text = f"every {x} is a {where} ({_pct(1 - missing)} of rows)"
        out.append(Rule("references", f"{x} → {where}", text, applies=f"{xq} IS NOT NULL", rows=rows))
    return out


# ------------------------------------------------------------------ sequence
def sequences(store: Store, t: TableInfo) -> list[Rule]:
    groups, states = [], []
    for c in t.columns:
        if c.role == "x" or c.kind not in ("numeric", "categorical") or (c.kind == "numeric" and not is_int(store, t, c)):
            continue
        nn, d = distinct(store, t, c)
        if d >= 100 and 2 <= nn / max(d, 1) <= 50:
            groups.append(c.name)
        if c.kind == "categorical" and c.role == "value" and 3 <= d <= 20:
            states.append(c.name)
    out = []
    for g in groups[:2]:
        sub = f"(SELECT * FROM {q(t.name)} WHERE hash({q(g)}) % {max(1, math.ceil(t.rows / SEQ_MAX_ROWS))} = 0)"
        for s in states:
            steps = (f"SELECT _rid, lag({q(s)}) OVER (PARTITION BY {q(g)} ORDER BY _x, _rid) p, {q(s)} c FROM {{src}} "
                     f"WHERE {q(g)} IS NOT NULL AND {q(s)} IS NOT NULL")
            df = store.df(f"SELECT p::VARCHAR p, c::VARCHAR c, count(*) k FROM ({steps.format(src=sub)}) WHERE p IS NOT NULL GROUP BY 1, 2")
            if df.empty:
                continue
            tot = float(df["k"].sum())
            rare = df[df["k"] < SEQ_RARE * tot]
            nvals = len(set(df["p"]) | set(df["c"]))
            # a sequence: the usual steps are few next to all possible ones, and the rare ones are rare
            if tot < 1000 or len(df) - len(rare) > 0.5 * nvals * nvals or float(rare["k"].sum()) > 0.005 * tot:
                continue
            usual = df[df["k"] >= SEQ_RARE * tot]
            ok = " OR ".join(f"(p = {_lit(a)} AND c = {_lit(b)})" for a, b in zip(usual["p"], usual["c"]))
            rows = f"SELECT _rid FROM ({steps.format(src=q(t.name))}) WHERE p IS NOT NULL AND NOT ({ok})"
            out.append(Rule("sequence", f"{s} within {g}",
                            f"within each {g}, {s} takes {len(usual)} usual steps ({_pct(1 - float(rare['k'].sum()) / tot)} of steps)",
                            applies=f"{q(g)} IS NOT NULL AND {q(s)} IS NOT NULL", rows=rows))
    return out


# ------------------------------------------------------------------ column swap
def swaps(store: Store, t: TableInfo) -> list[Rule]:
    nums = [c for c in t.columns if c.role == "value" and c.kind == "numeric" and not _discrete(store, t, c)]
    if len(nums) < 2:
        return []
    sl = lambda e: f"(sign({e}) * ln(1 + abs({e})))"  # noqa: E731
    stats = {}
    for c in nums:
        r = store.df(f"SELECT quantile_cont({sl(q(c.name))}, [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99]) qs FROM {_sample(t)}").iloc[0]["qs"]
        if r is not None and None not in r:
            stats[c.name] = [float(x) for x in r]
    out = []
    names = list(stats)
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            A, B = stats[a], stats[b]
            # far apart: the medians at least 1.5 middle-halves apart, and the 5–95 % ranges do not overlap
            if abs(A[3] - B[3]) < 1.5 * ((A[4] - A[2]) + (B[4] - B[2])) or (A[1] <= B[5] and B[1] <= A[5]):
                continue
            # each value outside its own 1–99 % range and inside the other's 5–95 %
            out_a = f"({sl(q(a))} < {A[0]!r} OR {sl(q(a))} > {A[6]!r}) AND {sl(q(a))} BETWEEN {B[1]!r} AND {B[5]!r}"
            out_b = f"({sl(q(b))} < {B[0]!r} OR {sl(q(b))} > {B[6]!r}) AND {sl(q(b))} BETWEEN {A[1]!r} AND {A[5]!r}"
            cond = f"{out_a} AND {out_b}"
            ok, _ = holds(store, _sample(t), f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL", cond, 1 - SWAP_HOLDS)
            if not ok:
                continue
            out.append(Rule("column swap", f"{a} ↔ {b}", f"{a} and {b} lie apart (medians {math.expm1(A[3]):,.3g} and {math.expm1(B[3]):,.3g})",
                            applies=f"{q(a)} IS NOT NULL AND {q(b)} IS NOT NULL", cond=cond))
    return out


# ------------------------------------------------------------------ classes: time precision, digits
def precision_expr(col: str) -> str:
    c = q(col)
    return (f"CASE WHEN {c} IS NULL THEN NULL WHEN epoch_us({c}::TIMESTAMP) % 1000000 <> 0 THEN 'fractions of a second' "
            f"WHEN second({c}) <> 0 THEN 'whole seconds' WHEN minute({c}) <> 0 THEN 'whole minutes' "
            f"WHEN hour({c}) <> 0 THEN 'whole hours' ELSE 'midnight' END")


def digits_expr(col: str) -> str:
    v = f"{q(col)}::DOUBLE"
    return (f"CASE WHEN {v} IS NULL OR isnan({v}) OR isinf({v}) THEN NULL "
            f"WHEN {v} <> round({v}, 6) THEN 'more than 6 decimals' "
            f"WHEN {v} = round({v}, 0) THEN CASE WHEN {v} = 0 THEN 'zero' WHEN abs({v}) % 1000 = 0 THEN 'whole thousands' "
            f"WHEN abs({v}) % 100 = 0 THEN 'whole hundreds' WHEN abs({v}) % 10 = 0 THEN 'whole tens' ELSE 'whole numbers' END "
            f"WHEN {v} = round({v}, 1) THEN '1 decimal' WHEN {v} = round({v}, 2) THEN '2 decimals' "
            f"WHEN {v} = round({v}, 3) THEN '3 decimals' ELSE '4 to 6 decimals' END")


def class_rules(store: Store, t: TableInfo) -> list[Rule]:
    out = []
    for c in t.columns:
        if c.kind == "timestamp":
            test, expr, what = "time precision", precision_expr(c.name), "precision"
        elif c.kind == "numeric" and c.role == "value" and not _discrete(store, t, c):
            test, expr, what = "digits", digits_expr(c.name), "digits"
        else:
            continue
        df = store.df(f"SELECT {expr} v, count(*) k FROM {_sample(t)} WHERE {q(c.name)} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC")
        df = df[df["v"].notna()]
        tot = float(df["k"].sum())
        if tot < 100:
            continue
        classes = list(df["v"])
        # every class the column has, and the finer ones it lacks (a time column that suddenly has fractions)
        if test == "time precision":
            classes = ["fractions of a second", "whole seconds", "whole minutes", "whole hours", "midnight"]
        for v in classes:
            share = float(df.loc[df["v"] == v, "k"].sum()) / tot
            out.append(Rule(test, c.name, f"{_pct(share)} of {c.name} at {v}" if test == "time precision" else f"{_pct(share)} of {c.name} with {v}",
                            applies=f"{q(c.name)} IS NOT NULL", cond=f"{expr} = {_lit(v)}", value=v, expr=expr, up=True, down=share >= 0.05))
    return out


LEARNERS = (key_reuse, column_order, dependencies, references, sequences, swaps, class_rules)


def learn(store: Store, t: TableInfo) -> list[Rule]:
    out: list[Rule] = []
    for f in LEARNERS:
        out.extend(f(store, t))
    return out


def split_columns(store: Store, t: TableInfo) -> list[str]:
    """Categorical columns with a few values, each of a fair share: sources, platforms, carriers. Some tests
    (clock shift, relation) also run per value of these."""
    out = []
    for c in t.columns:
        if c.role != "value" or c.kind != "categorical":
            continue
        k = store.df(f"SELECT count(*) k FROM {q(t.name)} WHERE {q(c.name)} IS NOT NULL GROUP BY {q(c.name)} ORDER BY 1 DESC LIMIT 13")["k"].to_numpy(float)
        if 2 <= len(k) <= 12 and k.min() >= 0.03 * k.sum():
            out.append(c.name)
    return out


def related_pairs(store: Store, t: TableInfo, max_pairs: int = 6) -> list[tuple[str, str, float]]:
    """Numeric columns that move together (|correlation of their signed logs| ≥ 0.6), strongest first."""
    nums = [c.name for c in t.columns if c.role == "value" and c.kind == "numeric" and not _discrete(store, t, c)]
    sl = lambda e: f"(sign({q(e)}) * ln(1 + abs({q(e)})))"  # noqa: E731
    out = []
    for i, a in enumerate(nums):
        for b in nums[i + 1:]:
            r = store.df(f"SELECT corr({sl(a)}, {sl(b)}) r FROM {_sample(t)}")["r"].iloc[0]
            if r is not None and np.isfinite(r) and abs(r) >= 0.6:
                out.append((a, b, float(r)))
    return sorted(out, key=lambda p: -abs(p[2]))[:max_pairs]


def rule_from(d: dict[str, Any]) -> Rule:
    return Rule(**{k: d[k] for k in Rule.__dataclass_fields__ if k in d})

