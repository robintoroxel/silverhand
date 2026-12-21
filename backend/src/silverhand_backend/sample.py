"""Example rows of a table in a time window, for the selection panel on every page (GET /api/sample/{table})."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from silverhand.predicate import to_sql

from .store import Store, q

EXAMPLES = 10
EXAMPLE_COLS = 9


def _cell(v: Any) -> Any:
    if v is None:
        return None
    if isinstance(v, (pd.Timestamp,)):
        return None if pd.isna(v) else v.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(v, (np.floating, float)):
        return None if not np.isfinite(v) else float(v)
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.bool_, bool)):
        return bool(v)
    try:
        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    return v if isinstance(v, (int, str)) else str(v)



def window_sample(store: Store, table: str, start: float, end: float, first: list[str],
                  where: list[dict[str, Any]] | None = None, limit: int = EXAMPLES, max_cols: int = EXAMPLE_COLS) -> dict[str, Any]:
    """Example rows of a table in [start, end), optionally only those matching `where` (predicate clauses): the
    time column and the `first` columns lead."""
    t = store.table(table)
    cols = [c.name for c in t.columns]
    order = list(dict.fromkeys([c for c in [t.x, *first] if c in cols] + cols))[:max_cols]
    sel = ", ".join(q(c) for c in order)
    cond = f"_x >= {start!r} AND _x < {end!r}" + (f" AND {to_sql({'table': t.name, 'where': where})}" if where else "")
    df = store.df(f"SELECT {sel} FROM {q(t.name)} WHERE {cond} ORDER BY hash(_rid) LIMIT {int(limit)}")
    n = int(store.df(f"SELECT count(*) n FROM {q(t.name)} WHERE {cond}")["n"].iloc[0])
    if t.x in df.columns:
        df = df.sort_values(t.x)
    return {"columns": order, "rows": [[_cell(v) for v in r] for r in df[order].itertuples(index=False)], "n": n}
