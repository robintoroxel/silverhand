"""Scan: generic statistical tests over every table, run in the background from the overview page.

No domain knowledge and no semantics: each test looks only at row counts, nulls and the values' own
distribution over time. Per table the rows are binned by hour (busy tables) or day in the reporting time
zone; every bin is compared with the median of the same slot (weekday, or weekday and hour) in the
previous six weeks (the next six while there is not enough history yet).

  rows        new rows per bin vs usual                          (spikes, gaps, backfills)
  duplicates  rows that exactly repeat another row of the bin     (retried loads)
  nulls       null share of a column                             (dropped fields)
  extremes    share of values far outside the column's range     (unit errors, sentinels, sign flips)
  level       shift of a numeric column's median                 (offsets, drifts)
  spread      change of a numeric column's IQR                   (stuck values, oscillation)
  mix         share of one category or of true                   (status bursts, a source going quiet)
  new values  rows with category values never seen before        (free text, new codes)
  shape       values in a shape the column rarely has             (format switches, sentinels, free text)

Where a table has an entity column (a categorical that splits it evenly: devices, sensors) rows, nulls,
level and spread also run per entity, level relative to the other entities so that what moves all of them
together (weather) cancels out.

Every finding carries one severity, "× normal", so findings of all tests rank on one scale:
  counts (rows, duplicates, nulls, extremes, mix, new values): (observed + 1) / (expected + 1), or the
      inverse for drops, gated by a Poisson tail probability, so a handful of rows cannot rank high;
  level: the shift in units of the column's typical bin-to-bin movement (robust, scaled by √rows);
  spread: the IQR ratio, gated by its typical variation.
Consecutive flagged bins merge into one finding; findings of one test on one column at the same time merge
across entities; on one column at the same time only the strongest test is kept, the others listed.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
import warnings
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import numpy as np
import pandas as pd
from scipy.stats import poisson

from . import shapes as shapes_mod
from .classify import entity_column
from .store import Store, TableInfo, q

HOUR_MS = 3_600_000
DAY_MS = 86_400_000
HOURLY_MIN = 40  # rows per hour on average for hour bins, else day bins
WEEKS = 6
MIN_HISTORY = 3
P_MAX = 1e-9  # Poisson tail for count tests: thousands of bins × dozens of series
TOP_CATS = 12
DISCRETE_MAX = 12
MERGE_IOU = 0.3  # findings merge (across entities, across tests on a column) when their times overlap this much
NEW_WARMUP_DAYS = 14
LEVEL_MIN_ROWS = 8
Z_COUNT = 5.0  # |obs − exp| in units of the series' own (overdispersed) noise
MIN_EXCESS = 5  # rows more (or fewer) than expected before a count test may fire

# minimum severity per test (× normal)
MIN_SEV = {"rows": 3.0, "duplicates": 5.0, "nulls": 4.0, "extremes": 4.0, "level": 8.0, "spread": 3.0, "mix": 3.0, "new values": 5.0, "shape": 4.0}
SPREAD_Z = 6.0

TEST_LABEL = {
    "rows": "row count", "duplicates": "duplicate rows", "nulls": "null share", "extremes": "extreme values",
    "level": "level shift", "spread": "spread change", "mix": "category mix", "new values": "new values",
    "shape": "format shape",
}


# ------------------------------------------------------------------ helpers
def _baseline(x: np.ndarray, period: int) -> np.ndarray:
    """Median of the same slot in the previous WEEKS periods; the next WEEKS while history is short."""
    n = len(x)
    past = np.full((WEEKS, n), np.nan)
    fut = np.full((WEEKS, n), np.nan)
    for k in range(1, WEEKS + 1):
        s = k * period
        if s >= n:
            break
        past[k - 1, s:] = x[:-s]
        fut[k - 1, :-s] = x[s:]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        bp = np.nanmedian(past, axis=0)
        bf = np.nanmedian(fut, axis=0)
    enough = (~np.isnan(past)).sum(axis=0) >= MIN_HISTORY
    return np.where(enough | np.isnan(bf), bp, bf)


def _scale(v: np.ndarray) -> float:
    """Typical size of v: the MAD, but at least the mean absolute deviation of the inner 90 %, so a column
    whose bin medians rarely move (ties, discrete values) does not make every small move look huge."""
    v = v[np.isfinite(v)]
    if len(v) < 10:
        return 1.0
    a = np.abs(v - np.median(v))
    inner = a[a <= np.quantile(a, 0.9)]
    s = max(1.4826 * float(np.median(a)), 1.2533 * float(inner.mean()) if len(inner) else 0.0)
    return s if s > 0 else 1.0


def _slog(sql: str) -> str:
    return f"(sign({sql}) * ln(1 + abs({sql})))"


@dataclass
class Grid:
    grain: str  # hour | day
    local: pd.DatetimeIndex  # bin starts, local naive
    start_ms: np.ndarray  # bin starts, UTC ms
    end_ms: np.ndarray
    period: int  # bins per week

    def index(self, bins: pd.Series) -> np.ndarray:
        return self.local.get_indexer(pd.DatetimeIndex(bins))

    def monthly(self, x: np.ndarray) -> list[np.ndarray]:
        """Median of the same bin one and two months before and after, by day of the month and by days
        before the month's end: month-end closes and first-of-month runs are calendar habits, not anomalies."""
        if not hasattr(self, "_month_ix"):
            loc = self.local
            last = loc + pd.offsets.MonthEnd(0)
            to_end = (last.normalize() - loc.normalize()).days
            self._month_ix = []
            for k in (-2, -1, 1, 2):
                same = self.local.get_indexer(loc + pd.DateOffset(months=k))
                other_last = (loc + pd.DateOffset(months=k)) + pd.offsets.MonthEnd(0)
                from_end = self.local.get_indexer(other_last.normalize() - pd.to_timedelta(to_end, unit="D") + (loc - loc.normalize()))
                self._month_ix.append((same, from_end))
        out = []
        for j in (0, 1):
            m = np.full((4, len(x)), np.nan)
            for r, ix in enumerate(self._month_ix):
                i = ix[j]
                m[r, i >= 0] = x[i[i >= 0]]
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", RuntimeWarning)
                med = np.nanmedian(m, axis=0)
            out.append(np.where((~np.isnan(m)).sum(axis=0) >= 2, med, np.nan))
        return out


def _grid(store: Store, t: TableInfo, tz: str) -> tuple[Grid, str]:
    hours = max((t.x_max - t.x_min) / HOUR_MS, 1.0)
    grain = "hour" if t.rows / hours >= HOURLY_MIN else "day"
    bin_sql = f"date_trunc('{grain}', timezone('{tz}', to_timestamp(_x / 1000)))"
    # the table's span, not its min and max: stray placeholder timestamps (1970, 1900) would stretch the grid
    r = store.df(f"SELECT min({bin_sql}) lo, max({bin_sql}) hi FROM {q(t.name)} WHERE _x >= {t.x_min!r} AND _x <= {t.x_max!r}").iloc[0]
    freq = "h" if grain == "hour" else "D"
    local = pd.date_range(pd.Timestamp(r["lo"]), pd.Timestamp(r["hi"]), freq=freq)
    starts = local.tz_localize(tz, ambiguous=False, nonexistent="shift_forward").tz_convert("UTC")
    step = pd.Timedelta(hours=1) if grain == "hour" else pd.Timedelta(days=1)
    ends = (local + step).tz_localize(tz, ambiguous=False, nonexistent="shift_forward").tz_convert("UTC")
    to_ms = lambda ix: ix.as_unit("ms").asi8.astype(float)  # noqa: E731
    period = 168 if grain == "hour" else 7
    return Grid(grain, local, to_ms(starts), to_ms(ends), period), bin_sql


def _series(g: Grid, df: pd.DataFrame, cols: list[str], fill: float = np.nan) -> dict[str, np.ndarray]:
    ix = g.index(df["bin"])
    ok = ix >= 0
    out = {}
    for c in cols:
        a = np.full(len(g.local), fill, dtype=float)
        a[ix[ok]] = df[c].to_numpy(float)[ok]
        out[c] = a
    return out


def _trim(flag: np.ndarray) -> np.ndarray:
    """The first and last bin are usually cut off by the data's range: never flagged."""
    flag = flag.copy()
    if len(flag):
        flag[0] = flag[-1] = False
    return flag


@dataclass
class Hit:
    """Per-bin result of one test on one series."""

    test: str
    column: str | None
    entity: str | None
    sev: np.ndarray  # severity per bin
    flag: np.ndarray  # bool per bin
    direction: np.ndarray  # +1 up, -1 down
    obs: np.ndarray | None = None
    exp: np.ndarray | None = None
    n: np.ndarray | None = None
    value: str | None = None  # category for mix
    extra: dict[str, np.ndarray] = field(default_factory=dict)


def _hyst(strong: np.ndarray, weak: np.ndarray) -> np.ndarray:
    """Bins in runs of `weak` that contain at least one `strong` bin: an event that flickers around the
    threshold stays one event."""
    weak = weak | strong
    out = np.zeros(len(weak), bool)
    i, n = 0, len(weak)
    while i < n:
        if not weak[i]:
            i += 1
            continue
        j = i
        while j < n and weak[j]:
            j += 1
        if strong[i:j].any():
            out[i:j] = True
        i = j
    return out


def _count_test(test: str, obs: np.ndarray, exp: np.ndarray, *, column=None, entity=None, up=True, down=False,
                n=None, value=None, valid=None, alt: list[np.ndarray] | None = None, raw: np.ndarray | None = None) -> Hit:
    """Count test; `alt` are other plausible expectations (same day of the month): a bin that one of them
    explains is not flagged, and the closest one is the expectation."""
    obs = np.nan_to_num(obs)
    exp = np.nan_to_num(exp)
    for a in alt or []:
        a = np.where(np.isnan(a), exp, a)
        exp = np.where(np.abs(np.log((obs + 1) / (a + 1))) < np.abs(np.log((obs + 1) / (exp + 1))), a, exp)
    up_sev = (obs + 1) / (exp + 1)
    sev = np.ones_like(obs)
    direction = np.zeros_like(obs)
    flag = np.zeros(len(obs), bool)
    valid = np.ones(len(obs), bool) if valid is None else valid
    # overdispersion: real counts wander more than Poisson (weather, campaigns); measured on the series itself
    d = (obs - exp) / np.sqrt(exp + 1)
    v = d[valid & (exp >= 1)]
    if len(v) >= 20:
        a = np.abs(v - np.median(v))
        phi = max(1.0, (1.4826 * float(np.median(a))) ** 2, (float(np.quantile(a, 0.9)) / 1.645) ** 2)
    else:
        phi = 1.0
    z = np.abs(obs - exp) / np.sqrt(phi * (exp + 1))
    lo = max(1.5, MIN_SEV[test] / 2)
    for on, dsev, pval, excess, sign in (
        (up, up_sev, lambda: poisson.sf(obs - 1, np.maximum(exp, 1e-9)), obs - exp, 1),
        (down, 1 / up_sev, lambda: poisson.cdf(obs, np.maximum(exp, 1e-9)), exp - obs, -1),
    ):
        if not on:
            continue
        strong = valid & (z >= Z_COUNT) & (dsev >= MIN_SEV[test]) & (pval() < P_MAX) & (excess >= MIN_EXCESS)
        if not strong.any():
            continue
        f = _hyst(strong, valid & (z >= Z_COUNT / 2) & (dsev >= lo) & (excess >= 1))
        sev = np.where(f & (dsev > sev), dsev, sev)
        direction = np.where(f, sign, direction)
        flag |= f
    h = Hit(test, column, entity, sev, _trim(flag), direction, obs=obs, exp=exp, n=n, value=value)
    if raw is not None:
        h.extra["raw_exp"] = raw
    return h


def _rate_test(test: str, obs: np.ndarray, total: np.ndarray, period: int, floor_frac: float = 0.25, floor_abs: float = 0.0, **kw: Any) -> Hit:
    """Count test on a share of `total`: the expectation is floored (so a value that is usually absent does not
    make every single row look infinitely unusual), but the words quote the earlier weeks as they were (`raw`)."""
    with np.errstate(invalid="ignore", divide="ignore"):
        raw = total * _baseline(np.where(total > 0, obs / total, np.nan), period)
    return _count_test(test, obs, _rate_exp(obs, total, period, floor_frac, floor_abs), raw=raw, **kw)


def _rate_exp(obs: np.ndarray, n: np.ndarray, period: int, floor_frac: float = 0.25, floor_abs: float = 0.0) -> np.ndarray:
    """Expected count from the usual share: baseline of obs/n, floored at a fraction of the overall share."""
    with np.errstate(invalid="ignore", divide="ignore"):
        rate = np.where(n > 0, obs / n, np.nan)
    base = _baseline(rate, period)
    tot = np.nansum(n)
    overall = np.nansum(obs) / tot if tot else 0.0
    base = np.where(np.isnan(base), overall, base)
    return n * np.maximum(base, max(overall * floor_frac, floor_abs))


def _windows(period: int) -> list[int]:
    """Time scales for level and spread: a bin, a quarter day, a day and a week (hour bins), or a day,
    a week and four weeks (day bins)."""
    return [1, 6, 24, 168] if period >= 168 else [1, 7, 28]


def _multiscale(x: np.ndarray, period: int) -> list[tuple[np.ndarray, np.ndarray]]:
    """Per time scale and bin: the centered rolling median (m) in units of that scale's own typical
    size (z). A long, modest shift (+2.5 for two weeks) shows at the day or
    week scale, a short sharp one at the bin scale. Medians, so one wild day does not colour its
    neighbours; a bin inherits a window's verdict only if it leans the same way."""
    out = []
    xs = pd.Series(x)
    x0 = np.nan_to_num(x)
    for w in _windows(period):
        if w >= len(x) // 3:
            continue
        mw = xs.rolling(w, center=True, min_periods=max(1, w // 2)).median().to_numpy() if w > 1 else x
        zw = np.nan_to_num(np.abs(mw) / _scale(mw))
        mw = np.nan_to_num(mw)
        if w > 1:  # the window's verdict, over its bins that agree with it
            pad = np.concatenate([np.full(w // 2, -1.0), zw, np.full(w - 1 - w // 2, -1.0)])
            best = np.lib.stride_tricks.sliding_window_view(pad, w).argmax(axis=1)
            idx = np.clip(np.arange(len(x)) - w // 2 + best, 0, len(x) - 1)
            zw, mw = zw[idx], mw[idx]
            agree = np.sign(x0) == np.sign(mw)
            zw = np.where(agree, zw, 0)
        out.append((zw, mw))
    return out


def _level_test(med: np.ndarray, n: np.ndarray, period: int, *, column, entity=None) -> Hit:
    """Median shift in units of the typical movement of the bin median (√n-scaled), at several time scales."""
    ok = n >= LEVEL_MIN_ROWS
    med = np.where(ok, med, np.nan)
    dev = med - _baseline(med, period)
    z = np.max([zw for zw, _ in _multiscale(dev * np.sqrt(np.maximum(n, 1)), period)], axis=0)
    flag = _hyst(z >= MIN_SEV["level"], z >= MIN_SEV["level"] / 2)
    return Hit("level", column, entity, np.maximum(z, 1), _trim(flag), np.sign(np.nan_to_num(dev)), n=n,
               extra={"dev": np.nan_to_num(dev)})


def _spread_test(iqr: np.ndarray, n: np.ndarray, period: int, eps: float, *, column, entity=None) -> Hit:
    """IQR ratio to the usual IQR; flagged when the ratio is large and large for this series."""
    ok = n >= LEVEL_MIN_ROWS
    iqr = np.where(ok, iqr, np.nan)
    base = _baseline(iqr, period)
    with np.errstate(invalid="ignore", divide="ignore"):
        lr = np.log((iqr + eps) / (base + eps))
    n_ = len(lr)
    strong, weak = np.zeros(n_, bool), np.zeros(n_, bool)
    m = np.zeros(n_)
    for zw, mw in _multiscale(lr, period):  # the largest ratio at any scale where it stands out
        sw = np.exp(np.abs(mw))
        strong |= (sw >= MIN_SEV["spread"]) & (zw >= SPREAD_Z)
        ok = (sw >= max(1.5, MIN_SEV["spread"] / 2)) & (zw >= SPREAD_Z / 2)
        weak |= ok
        m = np.where(ok & (np.abs(mw) > np.abs(m)), mw, m)
    flag = _hyst(strong, weak)
    return Hit("spread", column, entity, np.exp(np.abs(m)), _trim(flag), np.sign(m), n=n,
               extra={"ratio": np.exp(m)})


# ------------------------------------------------------------------ steps
@dataclass
class Step:
    table: str
    label: str
    run: Callable[[], list[Hit]]


class TableScan:
    """Lazily computed per-table pieces shared by the table's steps."""

    def __init__(self, store: Store, t: TableInfo, tz: str):
        self.store, self.t, self.tz = store, t, tz
        self.g, self.bin_sql = _grid(store, t, tz)
        self.base = f"(SELECT {self.bin_sql} AS bin, * FROM {q(t.name)})"
        cnt = store.df(f"SELECT bin, count(*) n FROM {self.base} GROUP BY 1")
        self.n = _series(self.g, cnt, ["n"], fill=0)["n"]
        self.entity = entity_column(t, store)
        self._ent_n: dict[str, np.ndarray] | None = None
        self.cols = [c for c in t.columns if c.role == "value" and c.name != self.entity and c.kind in ("numeric", "boolean", "categorical")]

    def ent_n(self) -> dict[str, np.ndarray]:
        if self._ent_n is None:
            e = q(self.entity)
            df = self.store.df(f"SELECT bin, {e}::VARCHAR ent, count(*) n FROM {self.base} WHERE {e} IS NOT NULL GROUP BY 1, 2")
            self._ent_n = {k: _series(self.g, d, ["n"], fill=0)["n"] for k, d in df.groupby("ent")}
        return self._ent_n

    def _count_exp(self, n: np.ndarray) -> np.ndarray:
        """Usual rows per bin: the same-slot baseline, but never below a quarter of the average bin."""
        return np.maximum(np.nan_to_num(_baseline(n, self.g.period)), 0.25 * float(np.mean(n)))

    # --- tests
    def rows(self) -> list[Hit]:
        hits = [_count_test("rows", self.n, self._count_exp(self.n), up=True, down=True, alt=self.g.monthly(self.n))]
        if self.entity:
            for k, n in self.ent_n().items():
                hits.append(_count_test("rows", n, self._count_exp(n), up=True, down=True, entity=k))
        return hits

    def duplicates(self) -> list[Hit]:
        cols = ", ".join(q(c.name) for c in self.t.columns)
        df = self.store.df(f"SELECT bin, count(*) - count(DISTINCT ({cols})) d FROM {self.base} GROUP BY 1")
        d = _series(self.g, df, ["d"], fill=0)["d"]
        return [_rate_test("duplicates", d, self.n, self.g.period, n=self.n)]

    def nulls(self, c) -> list[Hit]:
        cq = q(c.name)
        df = self.store.df(f"SELECT bin, count(*) - count({cq}) k FROM {self.base} GROUP BY 1")
        k = _series(self.g, df, ["k"], fill=0)["k"]
        hits = [_rate_test("nulls", k, self.n, self.g.period, floor_abs=1e-4, column=c.name, up=True, down=True, n=self.n, valid=self.n > 0)]
        if self.entity:
            e = q(self.entity)
            df = self.store.df(f"SELECT bin, {e}::VARCHAR ent, count(*) - count({cq}) k FROM {self.base} WHERE {e} IS NOT NULL GROUP BY 1, 2")
            ns = self.ent_n()
            for ent, d in df.groupby("ent"):
                k = _series(self.g, d, ["k"], fill=0)["k"]
                n = ns.get(ent, np.zeros_like(k))
                hits.append(_rate_test("nulls", k, n, self.g.period, floor_abs=1e-4, column=c.name, entity=ent, up=True, down=True, n=n, valid=n > 0))
        return hits

    def discrete(self, c) -> bool:
        """A numeric column with a handful of values (rates, codes, ratings): its bin median jumps between
        them, so it is tested like a category. Discrete: its top DISCRETE_MAX values hold 99 % of the rows."""
        cq = q(c.name)
        k = self.store.df(f"SELECT count(*) k FROM {q(self.t.name)} WHERE {cq} IS NOT NULL GROUP BY {cq} ORDER BY 1 DESC")["k"].to_numpy(float)
        return len(k) > 0 and k[:DISCRETE_MAX].sum() >= 0.99 * k.sum()

    def numeric(self, c, level: bool = True) -> list[Hit]:
        cq = q(c.name)
        v = _slog(cq) if c.log else cq
        p25, p75 = self.store.df(f"SELECT quantile_cont({v}, 0.25) a, quantile_cont({v}, 0.75) b FROM {q(self.t.name)}").iloc[0]
        if pd.isna(p25):
            return []
        iqr = float(p75 - p25)
        if iqr <= 0:
            # mostly one value: anything else is "far out" only if it is far from that value
            lo, hi = float(p25) - 1e-9, float(p75) + 1e-9
            iqr = max(abs(float(p25)) * 0.01, 1e-9)
        else:
            lo, hi = float(p25) - 3 * iqr, float(p75) + 3 * iqr
        df = self.store.df(
            f"SELECT bin, count({cq}) nn, count(*) FILTER (WHERE {v} < {lo!r} OR {v} > {hi!r}) x, "
            f"median({v}) m, quantile_cont({v}, 0.75) - quantile_cont({v}, 0.25) iqr FROM {self.base} GROUP BY 1"
        )
        s = _series(self.g, df, ["nn", "x", "m", "iqr"])
        nn = np.nan_to_num(s["nn"])
        hits = [
            _rate_test("extremes", np.nan_to_num(s["x"]), nn, self.g.period, floor_abs=1e-4, column=c.name, n=nn, valid=nn > 0),
        ]
        if not level:
            return hits
        if not self.entity:
            hits.append(_level_test(s["m"], nn, self.g.period, column=c.name))
            hits.append(_spread_test(s["iqr"], nn, self.g.period, 0.1 * iqr, column=c.name))
        else:
            e = q(self.entity)
            df = self.store.df(
                f"SELECT bin, {e}::VARCHAR ent, count({cq}) nn, median({v}) m, "
                f"quantile_cont({v}, 0.75) - quantile_cont({v}, 0.25) iqr FROM {self.base} WHERE {e} IS NOT NULL GROUP BY 1, 2"
            )
            per = {ent: _series(self.g, d, ["nn", "m", "iqr"]) for ent, d in df.groupby("ent")}
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", RuntimeWarning)
                peers = np.nanmedian(np.vstack([p["m"] for p in per.values()]), axis=0)
            for ent, p in per.items():
                nn = np.nan_to_num(p["nn"])
                hits.append(_level_test(p["m"] - peers, nn, self.g.period, column=c.name, entity=ent))
                hits.append(_spread_test(p["iqr"], nn, self.g.period, 0.1 * iqr, column=c.name, entity=ent))
        return hits

    def mix(self, c) -> list[Hit]:
        cq = q(c.name)
        df = self.store.df(f"SELECT bin, {cq}::VARCHAR v, count(*) k FROM {self.base} WHERE {cq} IS NOT NULL GROUP BY 1, 2")
        if df.empty:
            return []
        top = df.groupby("v")["k"].sum().sort_values(ascending=False)
        vals = list(top.index[:TOP_CATS])
        nn = _series(self.g, df.groupby("bin", as_index=False)["k"].sum(), ["k"], fill=0)["k"]
        hits = []
        if c.kind == "boolean":
            vals = [v for v in vals if v.lower() == "true"]
        for val in vals:
            k = _series(self.g, df[df["v"] == val], ["k"], fill=0)["k"]
            hits.append(_rate_test("mix", k, nn, self.g.period, floor_frac=0.25, floor_abs=1e-4, column=c.name, up=True, down=True, n=nn, value=val, valid=nn > 0))
        if c.kind == "categorical" and len(top) > TOP_CATS:
            k = nn - sum(_series(self.g, df[df["v"] == v], ["k"], fill=0)["k"] for v in vals)
            hits.append(_rate_test("mix", k, nn, self.g.period, column=c.name, up=True, down=False, n=nn, value="(other values)", valid=nn > 0))
        return hits

    def new_values(self, c) -> list[Hit]:
        cq = q(c.name)
        warm = self.g.local[0] + pd.Timedelta(days=NEW_WARMUP_DAYS)
        df = self.store.df(
            f"WITH b AS {self.base}, f AS (SELECT {cq} v, min(bin) f FROM b WHERE {cq} IS NOT NULL GROUP BY 1) "
            f"SELECT b.bin, count(*) FILTER (WHERE f.f >= b.bin - INTERVAL 1 DAY AND f.f > TIMESTAMP '{warm}') k "
            f"FROM b JOIN f ON b.{cq} = f.v GROUP BY 1"
        )
        k = _series(self.g, df, ["k"], fill=0)["k"]
        after = self.g.local > warm
        k = np.where(after, k, 0)
        return [_rate_test("new values", k, self.n, self.g.period, column=c.name, n=self.n, valid=after)]

    def shape(self, c) -> list[Hit]:
        rule = shapes_mod.learn(self.store, self.t, c, self.tz)
        h = shapes_mod.hourly(self.store, self.t, c)
        df = h.assign(bin=shapes_mod.local(h, self.tz, self.g.grain), s=h["s"].map(rule.of))
        df["rare"] = ~df["s"].isin(rule.usual)
        per = df.groupby("bin", as_index=False).agg(nn=("n", "sum"))
        per = per.merge(df[df["rare"]].groupby("bin", as_index=False).agg(k=("n", "sum")), on="bin", how="left").fillna({"k": 0})
        s = _series(self.g, per, ["nn", "k"], fill=0)
        hit = _rate_test("shape", s["k"], s["nn"], self.g.period, floor_abs=1e-4, column=c.name, n=s["nn"], valid=s["nn"] > 0)
        if hit.flag.any():
            # the most common unusual shape per bin, with an example, for the words
            top = (df[df["rare"]].groupby(["bin", "s"], as_index=False).agg(n=("n", "sum"), ex=("ex", "first"))
                   .sort_values("n").drop_duplicates("bin", keep="last"))
            m = len(self.g.local)
            shp, ex, cnt = np.full(m, None, dtype=object), np.full(m, None, dtype=object), np.zeros(m)
            ix = self.g.index(top["bin"])
            ok = ix >= 0
            shp[ix[ok]], ex[ix[ok]], cnt[ix[ok]] = top["s"].to_numpy()[ok], top["ex"].to_numpy()[ok], top["n"].to_numpy(float)[ok]
            hit.extra.update({"shape": shp, "example": ex, "shape_n": cnt})
        return [hit]

    def steps(self) -> list[Step]:
        name = self.t.name
        out = [Step(name, f"{name} · row count", self.rows), Step(name, f"{name} · duplicate rows", self.duplicates)]
        for c in self.cols:
            out.append(Step(name, f"{name} · {c.name} · null share", lambda c=c: self.nulls(c)))
            if c.kind == "numeric" and self.discrete(c):
                out.append(Step(name, f"{name} · {c.name} · extremes, value mix", lambda c=c: self.numeric(c, level=False) + self.mix(c)))
            elif c.kind == "numeric":
                out.append(Step(name, f"{name} · {c.name} · extremes, level, spread", lambda c=c: self.numeric(c)))
            else:
                out.append(Step(name, f"{name} · {c.name} · category mix", lambda c=c: self.mix(c)))
            if c.kind == "categorical":
                out.append(Step(name, f"{name} · {c.name} · new values", lambda c=c: self.new_values(c)))
        for c in shapes_mod.columns(self.t):
            if c.name != self.entity:
                out.append(Step(name, f"{name} · {c.name} · format shape", lambda c=c: self.shape(c)))
        return out


# ------------------------------------------------------------------ findings
def _runs(flag: np.ndarray) -> list[tuple[int, int]]:
    """[i, j) runs of flagged bins. Gaps of up to two bins are bridged, and longer gaps too when they are
    short next to the runs around them (a two-week shift with a few quiet hours stays one finding)."""
    idx = np.flatnonzero(flag)
    if not len(idx):
        return []
    runs: list[list[int]] = []
    s = p = int(idx[0])
    for i in map(int, idx[1:]):
        if i - p > 3:
            runs.append([s, p + 1])
            s = i
        p = i
    runs.append([s, p + 1])
    out = [runs[0]]
    for r in runs[1:]:
        last = out[-1]
        if r[0] - last[1] <= 0.25 * ((last[1] - last[0]) + (r[1] - r[0])):
            last[1] = r[1]
        else:
            out.append(r)
    return [(a, b) for a, b in out]


def _fmt(v: float) -> str:
    if not np.isfinite(v):
        return "–"
    a = abs(v)
    if a >= 100:
        return f"{v:,.0f}"
    if a >= 10:
        return f"{v:.1f}"
    if a >= 1:
        return f"{v:.2f}"
    return f"{v:.3g}"


def _pct(v: float) -> str:
    return f"{v * 100:.0f}%" if v >= 0.1 else f"{v * 100:.2g}%"


def _describe(h: Hit, i: int, j: int, direction: int) -> str:
    sl = slice(i, j)
    if h.test in ("level", "spread"):
        if h.test == "level":
            d = h.extra["dev"][sl]
            dv = float(d[np.argmax(np.abs(d))])
            rel = " vs the other entities" if h.entity else ""
            return f"{h.column}: median moved {'+' if dv > 0 else ''}{_fmt(dv)}{' (log scale)' if False else ''}{rel}"
        r = h.extra["ratio"][sl]
        rv = float(r[np.argmax(np.abs(np.log(np.maximum(r, 1e-12))))])
        return f"{h.column}: spread {_fmt(rv if rv >= 1 else 1 / rv)}× {'wider' if rv >= 1 else 'narrower'} than usual"
    obs = float(np.nansum(h.obs[sl]))
    exp = float(np.nansum(h.exp[sl]))
    if h.test == "rows":
        return f"{obs:,.0f} rows where ~{exp:,.0f} are usual"
    n = float(np.nansum(h.n[sl])) if h.n is not None else 0.0
    share = obs / n if n else 0.0
    usual = exp / n if n else 0.0
    raw = h.extra.get("raw_exp")
    if raw is not None:
        r = raw[sl]
        if np.isfinite(r).any():
            exp = float(np.nansum(r))
            usual = exp / n if n else 0.0
        else:
            exp = usual = float("nan")  # no earlier weeks to compare with
    never = exp < 0.5  # less than half a row expected over the whole finding: the earlier weeks had none
    nohist = exp != exp

    def was(u: str) -> str:
        return "no earlier weeks to compare" if nohist else "none in the same slot of earlier weeks" if never else f"{u} is usual"
    if h.test == "duplicates":
        return f"{obs:,.0f} exact duplicate rows ({_pct(share)}), {was(f'~{exp:,.1f}').replace(' is usual', ' are usual')}"
    if h.test == "nulls":
        return f"{h.column}: {_pct(share)} null ({obs:,.0f} of {n:,.0f} rows), {was(_pct(usual))}"
    if h.test == "extremes":
        return f"{h.column}: {obs:,.0f} values ({_pct(share)}) far outside the usual range, {was('~' + _pct(usual))}"
    if h.test == "mix":
        return f"{h.column} = {h.value}: {_pct(share)} of rows ({obs:,.0f} of {n:,.0f}), {was(_pct(usual))}"
    if h.test == "new values":
        return f"{h.column}: {obs:,.0f} rows with values not seen before"
    if h.test == "shape":
        what = ""
        if "shape_n" in h.extra:
            k = i + int(np.argmax(h.extra["shape_n"][sl]))
            if h.extra["shape"][k] is not None:
                what = f" such as {h.extra['example'][k]!r} ({h.extra['shape'][k]})"
        return f"{h.column}: {obs:,.0f} values ({_pct(share)}) in an unusual shape{what}, {was(_pct(usual))}"
    return h.test


def _iou(a: dict[str, Any], b: dict[str, Any]) -> float:
    inter = min(a["j"], b["j"]) - max(a["i"], b["i"])
    return max(inter, 0) / (max(a["j"], b["j"]) - min(a["i"], b["i"]))


def _fid(*parts: Any) -> str:
    return hashlib.sha1("|".join(map(str, parts)).encode()).hexdigest()[:12]


def _iso(ms: float) -> str:
    return pd.Timestamp(ms, unit="ms").strftime("%Y-%m-%dT%H:%M:%S")


def findings_from(ts: TableScan, hits: list[Hit]) -> list[dict[str, Any]]:
    g, t = ts.g, ts.t
    raw = []
    for h in hits:
        for i, j in _runs(h.flag):
            k = i + int(np.argmax(h.sev[i:j]))
            raw.append({
                "test": h.test, "column": h.column, "entity": h.entity, "value": h.value,
                "i": i, "j": j, "severity": float(h.sev[k]), "direction": int(h.direction[k]) or 1,
                "text": _describe(h, i, j, int(h.direction[k])),
            })
    # one test, one column, overlapping time: merge across entities (and mix values)
    raw.sort(key=lambda f: -f["severity"])
    merged: list[dict[str, Any]] = []
    for f in raw:
        m = next((m for m in merged if m["test"] == f["test"] and m["column"] == f["column"]
                  and (m["entities"] is None) == (f["entity"] is None) and _iou(f, m) >= MERGE_IOU), None)
        if m:
            m["i"], m["j"] = min(m["i"], f["i"]), max(m["j"], f["j"])
            if f["entity"] and f["entity"] not in m["entities"]:
                m["entities"].append(f["entity"])
            continue
        merged.append({**f, "entities": [f["entity"]] if f["entity"] else None})
    # one column (or the row count), overlapping time: keep the strongest test, list the others
    out: list[dict[str, Any]] = []
    for f in merged:  # still by severity
        m = next((m for m in out if m["column"] == f["column"] and _iou(f, m) >= MERGE_IOU), None)
        if m:
            m["also"].append({"test": f["test"], "severity": round(f["severity"], 1), "text": f["text"]})
            continue
        out.append({**f, "also": []})
    res = []
    for f in out:
        start, end = float(g.start_ms[f["i"]]), float(g.end_ms[f["j"] - 1])
        pred: dict[str, Any] = {"table": t.name, "time": {"column": t.x, "start": _iso(start), "end": _iso(end)}}
        ents = sorted(f["entities"]) if f["entities"] else None
        if ents:
            pred["where"] = [{"column": ts.entity, "op": "in", "values": ents}]
            who = ents[0] if len(ents) == 1 else f"{len(ents)} {ts.entity} values"
            text = f"{who} · {f['text']}"
        else:
            text = f["text"]
        res.append({
            "id": _fid(t.name, f["test"], f["column"], ",".join(ents or []), f["value"], int(start)),
            "table": t.name, "test": f["test"], "test_label": TEST_LABEL[f["test"]], "column": f["column"],
            "entity_column": ts.entity if ents else None, "entities": ents, "value": f["value"],
            "start": start, "end": end, "grain": g.grain, "bins": f["j"] - f["i"],
            "severity": round(f["severity"], 2), "direction": "up" if f["direction"] > 0 else "down",
            "text": text, "also": f["also"], "predicate": pred,
        })
    return res


# ------------------------------------------------------------------ the job
class Scan:
    """One background scan at a time; results and dismissals persist in data/scan.json."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.thread: threading.Thread | None = None
        self.state: dict[str, Any] = {"state": "idle", "done": 0, "total": 0, "current": None, "findings": [],
                                      "started": None, "finished": None, "error": None, "generation": None, "tz": None}
        # finding id -> {by, at, comment}: a person's decision that the finding is ordinary, kept across reruns
        self.dismissed: dict[str, dict[str, Any]] = {}
        self.links: dict[str, str] = {}  # finding id -> anomaly id: findings a person attached to a recorded anomaly
        self.solo: set[str] = set()  # findings a person took out of their automatic group
        if path.exists():
            try:
                saved = json.loads(path.read_text())
                self.state.update({k: saved.get(k, self.state[k]) for k in ("findings", "started", "finished", "generation", "tz")})
                self.state["state"] = "done" if saved.get("finished") else "idle"
                d = saved.get("dismissed", {})
                # older files kept a bare list of ids
                self.dismissed = {k: {"by": "local", "at": None, "comment": ""} for k in d} if isinstance(d, list) else dict(d)
                self.links = dict(saved.get("links", {}))
                self.solo = set(saved.get("solo", []))
            except (ValueError, OSError):
                pass

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            s = dict(self.state)
            fs = sorted(s["findings"], key=lambda f: -f["severity"])
            s["findings"] = [{**f, "dismissed": f["id"] in self.dismissed, "dismissal": self.dismissed.get(f["id"]),
                              "anomaly_id": self.links.get(f["id"]), "solo": f["id"] in self.solo} for f in fs]
            return s

    def _save(self) -> None:
        with self.lock:
            data = {k: self.state[k] for k in ("findings", "started", "finished", "generation", "tz")}
            data["dismissed"] = dict(sorted(self.dismissed.items()))
            data["links"] = dict(sorted(self.links.items()))
            data["solo"] = sorted(self.solo)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        tmp.replace(self.path)

    def dismiss(self, fid: str, on: bool = True, *, comment: str = "", by: str = "local") -> dict[str, Any] | None:
        """Record (or withdraw) the decision that a finding is ordinary: who, when and why."""
        with self.lock:
            if on:
                self.dismissed[fid] = {"by": by, "at": time.time(), "comment": comment}
            else:
                self.dismissed.pop(fid, None)
            rec = self.dismissed.get(fid)
        self._save()
        return rec

    def set_solo(self, fid: str, on: bool) -> None:
        """Take a finding out of its automatic group (or put it back); kept across reruns."""
        with self.lock:
            (self.solo.add if on else self.solo.discard)(fid)
        self._save()

    def link(self, fids: list[str], anomaly_id: str | None) -> None:
        """Attach findings to a recorded anomaly (None detaches them); kept across reruns like dismissals."""
        with self.lock:
            for fid in fids:
                if anomaly_id:
                    self.links[fid] = anomaly_id
                else:
                    self.links.pop(fid, None)
        self._save()

    def start(self, store: Store, tz: str) -> bool:
        with self.lock:
            if self.thread and self.thread.is_alive():
                return False
            self.state.update({"state": "running", "done": 0, "total": 0, "current": "preparing", "findings": [],
                               "started": time.time(), "finished": None, "error": None, "generation": store.generation, "tz": tz})
            self.thread = threading.Thread(target=self._run, args=(store, tz), daemon=True, name="silverhand-scan")
            self.thread.start()
            return True

    def _run(self, store: Store, tz: str) -> None:
        try:
            run_scan(store, tz, self._progress)
            with self.lock:
                self.state.update({"state": "done", "current": None, "finished": time.time()})
        except Exception as e:  # noqa: BLE001 — surfaced in the UI
            with self.lock:
                self.state.update({"state": "error", "current": None, "error": f"{type(e).__name__}: {e}"})
        self._save()

    def _progress(self, done: int, total: int, current: str | None, new: list[dict[str, Any]]) -> None:
        with self.lock:
            self.state.update({"done": done, "total": total, "current": current})
            self.state["findings"].extend(new)


def run_scan(store: Store, tz: str, progress: Callable[[int, int, str | None, list[dict[str, Any]]], None] | None = None) -> list[dict[str, Any]]:
    """Runs every test on every table; progress(done, total, current label, new findings) after each step."""
    progress = progress or (lambda *a: None)
    names = sorted(store.tables, key=lambda n: store.tables[n].order)
    def est(t: TableInfo) -> int:
        return 2 + sum(3 + (c.kind == "categorical") for c in t.columns if c.role == "value" and c.kind != "timestamp")

    total_est = sum(est(store.tables[n]) for n in names)
    done = 0
    found: list[dict[str, Any]] = []
    for name in names:
        t = store.table(name)
        progress(done, total_est, f"{name} · preparing", [])
        ts = TableScan(store, t, tz)
        steps = ts.steps()
        total_est += len(steps) - est(t)
        hits: list[Hit] = []
        for st in steps:
            progress(done, total_est, st.label, [])
            hits.extend(st.run())
            done += 1
        # findings appear per table: merging across tests needs all of the table's hits
        fs = findings_from(ts, hits)
        found.extend(fs)
        progress(done, total_est, None, fs)
    progress(done, done, None, [])
    return found
