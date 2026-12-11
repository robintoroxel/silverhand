"""Row-count cells on a fixed calendar grid: spikes and gaps.

One cell per (track, day) or (track, hour) in the reporting time zone. A track
is the table's rows, or one column's non-null values. Definitions:

- Zero-filled grid: every cell from the first complete cell to the last
  complete one exists; cells without rows count as 0. Partial cells at the
  edges of the data and cells that have not ended yet are left out.
- Baseline: median of the same slot (weekday for days, weekday + hour for
  hours) within ±9 weeks, centred, the cell itself included. At least 1.
- Multiple: n / baseline. Cell value: log10(multiple) clamped to
  [-1.3, 2.0] (0.05× … 100×). An empty cell gets the floor value only when
  rows were expected (baseline ≥ gap_baseline); otherwise it has no value.
- Spike: multiple > `multiple` and n ≥ `min_rows`. Gap: n = 0 and
  baseline ≥ `gap_baseline`.

The day rule is the established daily rule (10×, 100 rows, baseline 10). The
hour rule is looser (2.5×, 50 rows) so intraday load faults (e.g. a load written three times) surface too.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
import pandas as pd

from .store import Store, TableInfo, q

FLOOR, CEILING = -1.3, 2.0
WEEKS = 9
EDGE_TOLERANCE = 0.05  # a cell missing more than 5 % of its span at the data edge is partial


@dataclass(frozen=True)
class Rule:
    multiple: float
    min_rows: int
    gap_baseline: float


RULES = {
    "day": Rule(multiple=10, min_rows=100, gap_baseline=10),
    "hour": Rule(multiple=2.5, min_rows=50, gap_baseline=10),
}
ROWS = "__rows"


def _grid(t: TableInfo, grain: str, tz: str, now: pd.Timestamp) -> tuple[pd.DatetimeIndex, pd.DatetimeIndex]:
    lo = pd.Timestamp(t.x_min, unit="ms", tz="UTC").tz_convert(tz)
    hi = pd.Timestamp(t.x_max, unit="ms", tz="UTC").tz_convert(tz)
    freq = "D" if grain == "day" else "h"
    first = lo.normalize() if grain == "day" else lo.floor("h")
    last = hi.normalize() if grain == "day" else hi.floor("h")
    starts = pd.date_range(first, last, freq=freq, tz=tz)
    ends = starts[1:].append(pd.DatetimeIndex([starts[-1] + pd.tseries.frequencies.to_offset(freq)]))
    span = (ends - starts).total_seconds().to_numpy()
    keep = np.ones(len(starts), dtype=bool)
    # partial cells at the data edges
    keep &= ((lo - starts).total_seconds().to_numpy() <= span * EDGE_TOLERANCE)
    keep &= ((ends - hi).total_seconds().to_numpy() <= span * EDGE_TOLERANCE)
    # periods that have not ended yet (today's load is incomplete)
    keep &= np.asarray(ends <= now)
    return starts[keep], ends[keep]


def count_cells(store: Store, t: TableInfo, grain: str, tz: str, now: pd.Timestamp | None = None) -> dict[str, Any]:
    if grain not in RULES:
        raise ValueError(f"grain must be one of {list(RULES)}")
    rule = RULES[grain]
    now = now if now is not None else pd.Timestamp.now(tz="UTC")
    cols = [c for c in t.columns if c.role != "x"]
    counts = ", ".join(f"count({q(c.name)}) AS {q(c.name)}" for c in cols)
    # UTC hours first (cheap in DuckDB); whole-hour zone offsets map them exactly to local hours
    hourly = store.df(f"SELECT date_trunc('hour', {q(t.x)}) AS h, count(*) AS {q(ROWS)}, {counts} FROM {q(t.name)} GROUP BY 1")
    hourly["h"] = pd.DatetimeIndex(hourly["h"]).tz_localize("UTC").tz_convert(tz)
    key = hourly["h"].dt.normalize() if grain == "day" else hourly["h"]
    agg = hourly.drop(columns="h").groupby(key).sum()

    starts, ends = _grid(t, grain, tz, now)
    if len(starts) == 0:
        return {"table": t.name, "grain": grain, "tz": tz, "rule": asdict(rule), "starts": [], "ends": [], "tracks": {}, "events": []}
    agg = agg.reindex(starts, fill_value=0)

    slot = starts.day_of_week if grain == "day" else starts.day_of_week * 24 + starts.hour
    tracks: dict[str, Any] = {}
    events: list[dict[str, Any]] = []
    flags: dict[str, np.ndarray] = {}
    mults: dict[str, np.ndarray] = {}
    meds: dict[str, np.ndarray] = {}
    ns: dict[str, np.ndarray] = {}
    for name in [ROWS] + [c.name for c in cols]:
        n = agg[name].to_numpy(dtype=float)
        med = (
            pd.Series(n)
            .groupby(np.asarray(slot))
            .transform(lambda s: s.rolling(2 * WEEKS + 1, center=True, min_periods=1).median())
            .to_numpy()
        )
        base = np.maximum(med, 1.0)
        mult = n / base
        with np.errstate(divide="ignore"):
            val = np.clip(np.log10(np.maximum(mult, 1e-12)), FLOOR, CEILING)
        empty = n == 0
        gap = empty & (med >= rule.gap_baseline)
        spike = (mult > rule.multiple) & (n >= rule.min_rows)
        value: list[float | None] = [None if (e and not g) else round(float(v), 3) for v, e, g in zip(val, empty, gap)]
        tracks[name] = {"n": n.astype(int).tolist(), "median": np.round(med, 2).tolist(), "value": value}
        flags[name] = np.where(gap, "gap", np.where(spike, "spike", ""))
        mults[name] = mult
        meds[name] = med
        ns[name] = n

    # Events: a column only gets its own event where it differs from the row track
    # (e.g. a null burst); consecutive flagged cells of one track merge into one run.
    for name, f in flags.items():
        own = f if name == ROWS else np.where(f == flags[ROWS], "", f)
        i = 0
        while i < len(own):
            if not own[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(own) and own[j + 1] == own[i]:
                j += 1
            run = slice(i, j + 1)
            peak = i + int(np.argmax(mults[name][run])) if own[i] == "spike" else i
            events.append({
                "track": name,
                "kind": own[i],
                "i0": i,
                "i1": j,
                "start": starts[i].value / 1e6,
                "end": ends[j].value / 1e6,
                "cells": j - i + 1,
                "n": int(ns[name][run].sum()),
                "median": float(meds[name][run].sum()),
                "multiple": float(mults[name][peak]),
            })
            i = j + 1
    events.sort(key=lambda e: (e["start"], e["track"] != ROWS, e["track"]))
    return {
        "table": t.name,
        "grain": grain,
        "tz": tz,
        "rule": asdict(rule),
        "floor": FLOOR,
        "ceiling": CEILING,
        "starts": (starts.as_unit("ns").asi8 / 1e6).tolist(),
        "ends": (ends.as_unit("ns").asi8 / 1e6).tolist(),
        "tracks": tracks,
        "events": events,
    }
