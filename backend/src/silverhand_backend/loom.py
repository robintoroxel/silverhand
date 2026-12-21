"""Week Loom: every table's row counts on a weeks × weekdays grid, each day split into its hours.

The same hour of the same weekday lines up across weeks, which is how the scan judges a slot: against the
median of that slot in the previous weeks (`scan._baseline`, the next weeks while history is short). The grid
starts on the Monday before the first local day of the data and is laid out in the reporting time zone.

The grain is decided by the data's span: hours while the grid has at most HOUR_MAX_WEEKS weeks, days beyond
(the loom then reads like a contribution calendar, and the baseline is the same weekday in earlier weeks).
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from .scan import HOURLY_MIN, HOUR_MS, MIN_HISTORY, WEEKS, _baseline
from .store import Store, TableInfo, q

HOUR_MAX_WEEKS = 106  # about two years of hours: ~18k cells per table


def _local(ms: float, tz: str) -> pd.Timestamp:
    return pd.Timestamp(ms, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None)


def loom(store: Store, tz: str, only: list[TableInfo] | None = None) -> dict[str, Any]:
    """Every table on the grid; with `only`, just those (segments of a table, say), on the same grid."""
    tables = sorted(store.tables.values(), key=lambda t: t.order)
    if not tables:
        return {"tz": tz, "grain": "hour", "slots": 24, "monday": None, "weeks": 0, "lo": 0, "hi": -1, "tables": []}
    lo, hi = _local(min(t.x_min for t in tables), tz), _local(max(t.x_max for t in tables), tz)
    monday = lo.normalize() - pd.Timedelta(days=lo.normalize().day_of_week)
    weeks = int(np.ceil(((hi.normalize() - monday).days + 1) / 7))
    grain = "hour" if weeks <= HOUR_MAX_WEEKS else "day"
    slots = 24 if grain == "hour" else 1
    step = pd.Timedelta(hours=1) if grain == "hour" else pd.Timedelta(days=1)
    n_cells = weeks * 7 * slots
    s_lo, s_hi = int((lo.floor(step) - monday) / step), int((hi.floor(step) - monday) / step)
    out = []
    for t in only if only is not None else tables:
        df = store.df(f"SELECT date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000))) b, count(*) n FROM {q(t.name)} GROUP BY 1")
        n = np.zeros(n_cells)
        ix = ((pd.DatetimeIndex(df["b"]) - monday) / step).to_numpy().astype(int)
        ok = (ix >= 0) & (ix < n_cells)
        np.add.at(n, ix[ok], df["n"].to_numpy(float)[ok])  # a repeated hour at the end of summer time lands once
        # the scan's baseline over the span the data covers (cells outside it are not zeros, they are unknown)
        b = np.full(n_cells, np.nan)
        b[s_lo : s_hi + 1] = _baseline(n[s_lo : s_hi + 1], 7 * slots)
        hours = max((t.x_max - t.x_min) / HOUR_MS, 1.0)
        out.append({
            "name": t.name,
            "scan_grain": "hour" if t.rows / hours >= HOURLY_MIN else "day",
            "n": n.astype(int).tolist(),
            "b": [None if np.isnan(v) else round(float(v), 1) for v in b],
        })
    return {
        "tz": tz, "grain": grain, "slots": slots, "monday": str(monday.date()), "weeks": weeks, "lo": s_lo, "hi": s_hi,
        "baseline_weeks": WEEKS, "min_history": MIN_HISTORY, "tables": out,
    }
