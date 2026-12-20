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


def holds_until(t: TableInfo, grain: str, tz: str, now: pd.Timestamp | None = None) -> float | None:
    """Until when (ms) count_cells stays what it is: the end of the running day or hour while the data reaches
    into it (that cell appears once it has ended), for good (None) when all of the data's cells have ended."""
    now = (now if now is not None else pd.Timestamp.now(tz="UTC")).tz_convert(tz)
    hi = pd.Timestamp(t.x_max, unit="ms", tz="UTC").tz_convert(tz)
    cell = (lambda x: x.normalize()) if grain == "day" else (lambda x: x.floor("h", ambiguous=True, nonexistent="shift_forward"))
    step = pd.DateOffset(days=1) if grain == "day" else pd.Timedelta(hours=1)
    return None if cell(hi) + step <= now else (cell(now) + step).value / 1e6


def stray_cells(store: Store, t: TableInfo, grain: str, tz: str) -> list[dict[str, Any]]:
    """Rows outside the table's span (placeholder timestamps such as 1970-01-01), per local day or hour.
    Nothing is usual there, so they are not on the zero-filled grid: each cell carries its rows only."""
    if not t.strays:
        return []
    unit = "day" if grain == "day" else "hour"
    df = store.df(
        f"SELECT date_trunc('{unit}', timezone('{tz}', to_timestamp(_x / 1000))) b, count(*) n FROM {q(t.name)} "
        f"WHERE _x < {t.x_min!r} OR _x > {t.x_max!r} GROUP BY 1 ORDER BY 1"
    )
    local = pd.DatetimeIndex(df["b"])
    step = pd.Timedelta(days=1) if unit == "day" else pd.Timedelta(hours=1)
    to_ms = lambda ix: (ix.tz_localize(tz, ambiguous=False, nonexistent="shift_forward").tz_convert("UTC").as_unit("ms").asi8.astype(float)).tolist()  # noqa: E731
    return [{"start": a, "end": b, "n": int(n)} for a, b, n in zip(to_ms(local), to_ms(local + step), df["n"])]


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
        return {"table": t.name, "grain": grain, "tz": tz, "rule": asdict(rule), "starts": [], "ends": [], "tracks": {}, "events": [],
                "strays": stray_cells(store, t, grain, tz), "undated": t.undated}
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
        "strays": stray_cells(store, t, grain, tz), "undated": t.undated,
    }


# ------------------------------------------------------------------ the Daily Counts calendar
# Which levels the calendar has is decided by the data, not fixed: the top level is years for data that spans
# more than about three years, months otherwise; below a day, a table gets hours and finer cells only as long
# as an average cell (over the hours that ever have rows) still holds FINE_MIN_ROWS rows.
FINE_STEPS = [60, 15, 5, 1]  # minutes per cell, coarse to fine
FINE_MIN_ROWS = 5
FINE_GAP_BASELINE = 3


# A finer cell only tells more than its hour when the cells of an hour differ by more than counting alone would make
# them: rows that arrive at random differ by about the square root of their count (Poisson: variance = mean).
NOISE_RATIO = 2.0


def within_hour_dispersion(n: np.ndarray, per: int) -> float:
    """How far the cells of each hour differ, against counting noise: the variance of an hour's cells summed over the
    hours, over the sum of their means. About 1: rows arrive at random and the cells only show noise; far above 1: a
    pattern inside the hour (bursts, loads at a fixed minute)."""
    cells = n.reshape(-1, per).astype(float)
    mean = cells.mean(axis=1)
    busy = mean > 0
    if not busy.any():
        return 0.0
    return float(cells[busy].var(axis=1, ddof=1).sum() / mean[busy].sum())


def telling_step(store: Store, t: TableInfo, tz: str, steps: list[int]) -> int | None:
    """The finest of a table's steps whose cells tell more than counting noise: hours (60) when none does, None for
    a table with days only."""
    fine = sorted(s for s in steps if s < 60)
    if not fine:
        return 60 if 60 in steps else None
    finest = fine[0]
    n = np.asarray(grain_cells(store, t, tz, finest)["n"], dtype=np.int64)
    for s in fine:
        per = 60 // s
        cells = n.reshape(-1, s // finest).sum(axis=1)  # the finest cells summed into this step's
        if within_hour_dispersion(cells, per) >= NOISE_RATIO:
            return s
    return 60


def plan(store: Store, tz: str = "UTC") -> dict[str, Any]:
    tables = sorted(store.tables.values(), key=lambda t: t.order)
    if not tables:
        return {"top": "month", "start": 0, "end": 0, "tables": {}}
    lo, hi = min(t.x_min for t in tables), max(t.x_max for t in tables)
    out: dict[str, Any] = {}
    for t in tables:
        active = store.df(f"SELECT count(DISTINCT date_trunc('hour', to_timestamp(_x / 1000))) h FROM {q(t.name)}").iloc[0]["h"]
        per_hour = t.rows / max(int(active), 1)
        steps = [s for s in FINE_STEPS if per_hour * s / 60 >= FINE_MIN_ROWS]
        out[t.name] = {"rows_per_active_hour": round(per_hour, 2), "steps": steps, "telling": telling_step(store, t, tz, steps)}
    # days with rows outside their table's span: the calendar draws them as their own months, next to the rest
    strays = [{"table": t.name, **c} for t in tables for c in stray_cells(store, t, "day", tz)]
    undated = [{"table": t.name, "n": t.undated} for t in tables if t.undated]  # on no day: one tile of their own
    return {"top": "year" if hi - lo > 3 * 365.25 * 86_400_000 else "month", "start": lo, "end": hi, "tables": out,
            "strays": strays, "undated": undated}


def grain_cells(store: Store, t: TableInfo, tz: str, step: int) -> dict[str, Any]:
    """Rows per `step`-minute cell of every local day of the table's span, in one go: day-major, 24·60/step cells
    a day. Counts only (no baseline): the map look of Daily Counts draws the finest grain from the first view."""
    if step not in FINE_STEPS:
        raise ValueError(f"step must be one of {FINE_STEPS}")
    lo = pd.Timestamp(t.x_min, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None).normalize()
    hi = pd.Timestamp(t.x_max, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None).normalize()
    days = (hi - lo).days + 1
    slots = 24 * 60 // step
    local = f"timezone('{tz}', to_timestamp(_x / 1000))"
    df = store.df(
        f"SELECT date_diff('day', DATE '{lo.date()}', CAST({local} AS DATE)) d, "
        f"floor((hour({local}) * 60 + minute({local})) / {step})::INT s, count(*) n "
        f"FROM {q(t.name)} WHERE CAST({local} AS DATE) BETWEEN DATE '{lo.date()}' AND DATE '{hi.date()}' GROUP BY 1, 2"
    )
    n = np.zeros(days * slots, dtype=np.int64)
    d = df["d"].to_numpy(dtype=np.int64)
    s = df["s"].to_numpy(dtype=np.int64)
    ok = (d >= 0) & (d < days) & (s >= 0) & (s < slots)
    n[d[ok] * slots + s[ok]] = df["n"].to_numpy(dtype=np.int64)[ok]
    return {"table": t.name, "step": step, "first": str(lo.date()), "days": days, "n": n.tolist()}


def fine_cells(store: Store, t: TableInfo, tz: str, day: str, step: int) -> dict[str, Any]:
    """Rows per `step`-minute cell of one local day, against the median of the same cell on the same weekday
    within ±WEEKS weeks (days outside the data are left out, days inside it count as 0 where empty)."""
    if step not in FINE_STEPS:
        raise ValueError(f"step must be one of {FINE_STEPS}")
    d0 = pd.Timestamp(day).normalize()
    lo = pd.Timestamp(t.x_min, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None)
    hi = pd.Timestamp(t.x_max, unit="ms", tz="UTC").tz_convert(tz).tz_localize(None)
    days = [d0 + pd.Timedelta(weeks=k) for k in range(-WEEKS, WEEKS + 1)]
    inside = lo.normalize() <= d0 <= hi.normalize()
    days = [d for d in days if d >= lo.normalize() and d + pd.Timedelta(days=1) <= hi.normalize() + pd.Timedelta(days=1)] if inside else []
    if d0 not in days:
        days.append(d0)
    lits = ", ".join(f"DATE '{d.date()}'" for d in days)
    local = f"timezone('{tz}', to_timestamp(_x / 1000))"
    df = store.df(
        f"SELECT CAST({local} AS DATE) d, floor((hour({local}) * 60 + minute({local})) / {step})::INT s, count(*) n "
        f"FROM {q(t.name)} WHERE CAST({local} AS DATE) IN ({lits}) GROUP BY 1, 2"
    )
    slots = 24 * 60 // step
    mat = np.zeros((len(days), slots))
    ix = {d.date(): i for i, d in enumerate(days)}
    for d, s, n in zip(df["d"], df["s"], df["n"]):
        i = ix.get(pd.Timestamp(d).date())
        if i is not None and 0 <= s < slots:
            mat[i, s] = n
    me = ix[d0.date()]
    n = mat[me]
    med = np.median(mat, axis=0) if inside else np.zeros(slots)  # a stray day (1970-01-01): nothing is usual there
    mult = n / np.maximum(med, 1.0)
    with np.errstate(divide="ignore"):
        val = np.clip(np.log10(np.maximum(mult, 1e-12)), FLOOR, CEILING)
    value = [None if (k == 0 and m < FINE_GAP_BASELINE) else round(float(v), 3) for v, k, m in zip(val, n, med)]
    start = pd.Timestamp(d0).tz_localize(tz, ambiguous=False, nonexistent="shift_forward").tz_convert("UTC")
    return {
        "table": t.name, "day": str(d0.date()), "step": step, "start": start.value / 1e6, "weeks": len(days) - 1,
        "n": n.astype(int).tolist(), "median": np.round(med, 2).tolist(), "value": value,
    }
