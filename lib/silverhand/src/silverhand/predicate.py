"""Selection predicates.

A predicate is a plain JSON-able dict, shared by the web app (selection), the
anomaly record and the countermeasure:

    {
      "table": "orders",
      "time":  {"column": "order_ts", "start": "2026-11-03T10:00:00", "end": "2026-11-03T10:10:00"},
      "value": {"column": "amount", "lo": 5000, "hi": null},           # optional
      "where": [{"column": "source_system", "op": "in", "values": ["legacy_pos"]}]  # optional
    }

Time ranges are half-open ``[start, end)``; value ranges are closed. All
timestamps are naive UTC.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

Predicate = dict[str, Any]

OPS = ("in", "not_in", "is_null", "not_null", "eq", "ne", "gt", "ge", "lt", "le")


def to_ts(value: Any) -> pd.Timestamp:
    ts = pd.Timestamp(value)
    if ts.tzinfo is not None:
        ts = ts.tz_convert("UTC").tz_localize(None)
    return ts


def _cmp_series(s: pd.Series, value: Any) -> Any:
    if pd.api.types.is_datetime64_any_dtype(s):
        return to_ts(value)
    return value


def mask(df: pd.DataFrame, pred: Predicate | None) -> np.ndarray:
    """Boolean numpy mask of the rows of ``df`` matched by ``pred``."""
    m = np.ones(len(df), dtype=bool)
    if not pred:
        return m

    t = pred.get("time")
    if t:
        col = df[t["column"]]
        if t.get("start") is not None:
            m &= (col >= to_ts(t["start"])).to_numpy(dtype=bool, na_value=False)
        if t.get("end") is not None:
            m &= (col < to_ts(t["end"])).to_numpy(dtype=bool, na_value=False)

    v = pred.get("value")
    if v:
        col = df[v["column"]]
        if v.get("lo") is not None:
            m &= (col >= _cmp_series(col, v["lo"])).to_numpy(dtype=bool, na_value=False)
        if v.get("hi") is not None:
            m &= (col <= _cmp_series(col, v["hi"])).to_numpy(dtype=bool, na_value=False)

    for w in pred.get("where") or []:
        col = df[w["column"]]
        op = w.get("op", "in")
        if op == "in":
            r = col.isin(w["values"])
        elif op == "not_in":
            r = ~col.isin(w["values"]) & col.notna()
        elif op == "is_null":
            r = col.isna()
        elif op == "not_null":
            r = col.notna()
        else:
            val = _cmp_series(col, w["value"])
            r = {
                "eq": col == val,
                "ne": col != val,
                "gt": col > val,
                "ge": col >= val,
                "lt": col < val,
                "le": col <= val,
            }[op]
        m &= np.asarray(r.to_numpy(dtype=bool, na_value=False))
    return m


def _lit(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, (int, float, np.integer, np.floating)):
        return repr(float(value)) if isinstance(value, (float, np.floating)) else str(int(value))
    return "'" + str(value).replace("'", "''") + "'"


def _ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def to_sql(pred: Predicate | None) -> str:
    """Render ``pred`` as a SQL boolean expression (DuckDB dialect)."""
    if not pred:
        return "TRUE"
    parts: list[str] = []
    t = pred.get("time")
    if t:
        c = _ident(t["column"])
        if t.get("start") is not None:
            parts.append(f"{c} >= TIMESTAMP {_lit(to_ts(t['start']).isoformat())}")
        if t.get("end") is not None:
            parts.append(f"{c} < TIMESTAMP {_lit(to_ts(t['end']).isoformat())}")
    v = pred.get("value")
    if v:
        c = _ident(v["column"])
        if v.get("lo") is not None:
            parts.append(f"{c} >= {_lit(v['lo'])}")
        if v.get("hi") is not None:
            parts.append(f"{c} <= {_lit(v['hi'])}")
    for w in pred.get("where") or []:
        c = _ident(w["column"])
        op = w.get("op", "in")
        if op in ("in", "not_in"):
            vals = ", ".join(_lit(x) for x in w["values"]) or "NULL"
            parts.append(f"{c} {'IN' if op == 'in' else 'NOT IN'} ({vals})")
        elif op == "is_null":
            parts.append(f"{c} IS NULL")
        elif op == "not_null":
            parts.append(f"{c} IS NOT NULL")
        else:
            sym = {"eq": "=", "ne": "<>", "gt": ">", "ge": ">=", "lt": "<", "le": "<="}[op]
            parts.append(f"{c} {sym} {_lit(w['value'])}")
    return " AND ".join(f"({p})" for p in parts) or "TRUE"


def describe(pred: Predicate | None) -> str:
    """Short human-readable summary."""
    if not pred:
        return "all rows"
    bits = []
    t = pred.get("time")
    if t:
        bits.append(f"{t['column']} in [{t.get('start')}, {t.get('end')})")
    v = pred.get("value")
    if v:
        bits.append(f"{v.get('lo')} ≤ {v['column']} ≤ {v.get('hi')}")
    for w in pred.get("where") or []:
        if "values" in w:
            bits.append(f"{w['column']} {w.get('op', 'in')} {w['values']}")
        elif "value" in w:
            bits.append(f"{w['column']} {w['op']} {w['value']}")
        else:
            bits.append(f"{w['column']} {w['op']}")
    return " AND ".join(bits)
