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

Rules the data keeps, learned from the data (rules.py), tested as the share of rows that break them:
  key reuse       a value of a once-unique column again, with other content     (restarted counters, replays)
  column order    a > b for two time columns that otherwise keep a ≤ b          (swapped or truncated times)
  rules           A goes with two values of B at the same time                  (stale lookups, reused codes)
  references      a value of X that is not (yet) a value of Y                  (orphans, feeds out of step)
  sequence        a step between values of S that the rows of a G never take    (re-scans, skipped steps)
  column swap     a row whose two far-apart columns look like each other's      (swapped fields)
  time precision  the share of times at whole seconds, minutes … midnight       (lost milliseconds, dates)
  digits          the share of numbers with 0, 1, 2 … decimals, whole tens …    (rounding, unit changes)
And, without a rule:
  pile-up         the share of a column's single most common value (or text length) in a bin  (defaults,
                  overflow, truncation)
  distinct values distinct values per row in a bin                              (one id for all, one per row)
  clock shift     a category's mean hour of day, against all rows (per day)     (time zones, clocks)
  relation        how closely two related number columns follow each other (per day, also per category)
The gap b − a between two ordered time columns is a column of its own for extremes, level and spread.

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

from . import rules as rules_mod
from . import shapes as shapes_mod
from .classify import entity_column
from .store import ColumnInfo, Store, TableInfo, q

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
ROUTINE_BLOCK_DAYS = 28  # a column whose values are replaced all the time (versions, releases): new values
ROUTINE_MIN_BLOCKS = 12  # in at least ROUTINE_SHARE of its 4-week blocks, over a year or more
ROUTINE_SHARE = 0.75
TRANSIENT_LIFE = 0.7  # in such a column, a value alive for less than this share of the span has no usual mix
LEVEL_MIN_ROWS = 8
SPREAD_MIN_ROWS = 25  # an IQR of a dozen values wanders by a factor of several on its own
Z_COUNT = 5.0  # |obs − exp| in units of the series' own (overdispersed) noise
MIN_EXCESS = 5  # rows more (or fewer) than expected before a count test may fire

# minimum severity per test (× normal)
MIN_SEV = {"rows": 3.0, "duplicates": 5.0, "nulls": 4.0, "extremes": 4.0, "level": 8.0, "spread": 3.0, "mix": 3.0, "new values": 5.0, "shape": 4.0,
           "key reuse": 5.0, "column order": 5.0, "rules": 5.0, "references": 5.0, "sequence": 5.0, "column swap": 5.0,
           "time precision": 4.0, "digits": 3.0, "pile-up": 3.0, "distinct values": 3.0, "clock shift": 8.0, "relation": 3.0}
SPREAD_Z = 6.0

TEST_LABEL = {
    "rows": "row count", "duplicates": "duplicate rows", "nulls": "null share", "extremes": "extreme values",
    "level": "level shift", "spread": "spread change", "mix": "category mix", "new values": "new values",
    "shape": "format shape", "key reuse": "key reuse", "column order": "column order", "rules": "rule break",
    "references": "references", "sequence": "sequence", "column swap": "column swap", "time precision": "time precision",
    "digits": "digits", "pile-up": "pile-up", "distinct values": "distinct values", "clock shift": "clock shift",
    "relation": "relation",
}
# the tests that judge a day at a time, whatever the table's bins: their findings span whole days
DAY_TESTS = ("clock shift", "relation")
RELATION_MIN_ROWS = 30
CLOCK_MIN_ROWS = 200
CLOCK_MIN_HOURS = 1.5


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


def _grid(store: Store, t: TableInfo, tz: str, grain: str | None = None) -> tuple[Grid, str]:
    hours = max((t.x_max - t.x_min) / HOUR_MS, 1.0)
    grain = grain or ("hour" if t.rows / hours >= HOURLY_MIN else "day")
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
    ecol: str | None = None  # the column `entity` is a value of (default: the table's entity column)
    info: dict[str, Any] = field(default_factory=dict)  # carried into the finding: rule, expr, log, grid


def _expand(h: Hit, gd: Grid, g: Grid) -> Hit:
    """A day-grid hit on the table's own grid: every hour of a day takes the day's verdict."""
    if g.grain == gd.grain:
        return h
    idx = gd.local.get_indexer(g.local.normalize())
    ok = idx >= 0

    def ex(a: np.ndarray | None, fill: Any) -> np.ndarray | None:
        if a is None:
            return None
        out = np.full(len(g.local), fill, dtype=a.dtype if a.dtype != bool else bool)
        out[ok] = a[idx[ok]]
        return out

    return Hit(h.test, h.column, h.entity, ex(h.sev, 1.0), ex(h.flag, False), ex(h.direction, 0.0), obs=ex(h.obs, np.nan),
               exp=ex(h.exp, np.nan), n=ex(h.n, 0.0), value=h.value, extra={k: ex(v, np.nan) for k, v in h.extra.items()},
               ecol=h.ecol, info=h.info)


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


def _overdispersion(v: np.ndarray, trim: bool = False) -> float:
    """How much more than Poisson a count series wanders, from its standardized deviations `v`: the larger of the
    median absolute deviation and the 90th percentile (heavy tails: weather moves a share for days). With `trim`
    (series that are near zero almost always: breaks of a rule the data keeps) the percentile is taken over the
    bins within six robust standard deviations, so a fault that fills a fifth of the bins does not raise its own bar."""
    if len(v) < 20:
        return 1.0
    a = np.abs(v - np.median(v))
    s = 1.4826 * float(np.median(a))
    core = a[a <= 6 * s] if trim and s > 0 else a
    q90 = float(np.quantile(core, 0.9)) if len(core) >= 10 else float(np.quantile(a, 0.9))
    return max(1.0, s**2, (q90 / 1.645) ** 2)


def _count_test(test: str, obs: np.ndarray, exp: np.ndarray, *, column=None, entity=None, up=True, down=False,
                n=None, value=None, valid=None, alt: list[np.ndarray] | None = None, raw: np.ndarray | None = None, period: int = 7,
                trim: bool = False) -> Hit:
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
    phi = _overdispersion(d[valid & (exp >= 1)], trim)
    z = np.abs(obs - exp) / np.sqrt(phi * (exp + 1))
    lo = max(1.5, MIN_SEV[test] / 2)
    for on, dsev, pval, excess, sign in (
        (up, up_sev, lambda: poisson.sf(obs - 1, np.maximum(exp, 1e-9)), obs - exp, 1),
        (down, 1 / up_sev, lambda: poisson.cdf(obs, np.maximum(exp, 1e-9)), exp - obs, -1),
    ):
        if not on:
            continue
        strong = valid & (z >= Z_COUNT) & (dsev >= MIN_SEV[test]) & (pval() < P_MAX) & (excess >= MIN_EXCESS)
        # evidence adds up over neighbouring bins: three weeks of 20 rows a day, each day 3× usual, is no accident
        # though no single day passes. A window passes the same gates on its sums; its bins must lean the same way.
        lean = valid & (dsev >= lo) & (excess >= 1)
        for w in _count_windows(len(obs), period):
            O, E = _rsum(np.where(valid, obs, 0), w), _rsum(np.where(valid, exp, 0), w)
            wsev = (O + 1) / (E + 1) if sign > 0 else (E + 1) / (O + 1)
            # neighbouring bins wander together (weather, campaigns): the window's own overdispersion
            wphi = max(phi, _overdispersion(((O - E) / np.sqrt(E + w))[_rsum(valid, w) >= w], trim))
            wz = np.abs(O - E) / np.sqrt(wphi * (E + w))
            wp = poisson.sf(O - 1, np.maximum(E, 1e-9)) if sign > 0 else poisson.cdf(O, np.maximum(E, 1e-9))
            ws = (wz >= Z_COUNT) & (wsev >= MIN_SEV[test]) & (wp < P_MAX) & ((O - E) * sign >= MIN_EXCESS) & (_rsum(lean, w) >= 0.6 * w)
            strong |= (_rsum(ws, w) > 0) & lean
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


def _count_windows(n: int, period: int) -> list[int]:
    """Odd window lengths for count evidence: 3 and 7 days (day bins), 5 and 25 hours (hour bins)."""
    return [w for w in ((5, 25) if period >= 168 else (3, 7)) if w < n // 3]


def _rsum(x: np.ndarray, w: int) -> np.ndarray:
    """Centered sum over w bins (w odd), the edges summing what they have."""
    return np.convolve(np.asarray(x, float), np.ones(w), mode="same")


def _rate_test(test: str, obs: np.ndarray, total: np.ndarray, period: int, floor_frac: float = 0.25, floor_abs: float = 0.0, **kw: Any) -> Hit:
    """Count test on a share of `total`: the expectation is floored (so a value that is usually absent does not
    make every single row look infinitely unusual), but the words quote the earlier weeks as they were (`raw`)."""
    with np.errstate(invalid="ignore", divide="ignore"):
        raw = total * _baseline(np.where(total > 0, obs / total, np.nan), period)
    return _count_test(test, obs, _rate_exp(obs, total, period, floor_frac, floor_abs), raw=raw, period=period, **kw)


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
    ok = n >= SPREAD_MIN_ROWS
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
        p = self.g.period
        hits = [_count_test("rows", self.n, self._count_exp(self.n), up=True, down=True, alt=self.g.monthly(self.n), period=p)]
        if self.entity:
            for k, n in self.ent_n().items():
                hits.append(_count_test("rows", n, self._count_exp(n), up=True, down=True, entity=k, period=p))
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

    def numeric(self, c, level: bool = True, expr: str | None = None) -> list[Hit]:
        """Extremes, level and spread of a column, or of `expr` (a derived column, such as the gap b − a)."""
        hits = self._numeric(c, level, expr)
        if expr:
            for h in hits:
                h.info = {"expr": expr, "log": bool(c.log)}
        return hits

    def _numeric(self, c, level: bool, expr: str | None) -> list[Hit]:
        cq = expr or q(c.name)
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
            ms = np.vstack([p["m"] for p in per.values()])
            for i, (ent, p) in enumerate(per.items()):
                # against the OTHER entities: with few entities a median that includes the entity itself is
                # often the entity, its deviation exactly 0, its scale nil and every other hour "huge"
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", RuntimeWarning)
                    peers = np.nanmedian(np.delete(ms, i, axis=0), axis=0) if len(ms) > 1 else np.zeros(ms.shape[1])
                nn = np.nan_to_num(p["nn"])
                hits.append(_level_test(p["m"] - peers, nn, self.g.period, column=c.name, entity=ent))
                hits.append(_spread_test(p["iqr"], nn, self.g.period, 0.1 * iqr, column=c.name, entity=ent))
        return hits

    def lifetimes(self, c) -> pd.DataFrame:
        """Per value of c: when it was first and last seen (ms)."""
        cq = q(c.name)
        return self.store.df(f"SELECT {cq}::VARCHAR v, min(_x) f, max(_x) l FROM {q(self.t.name)} WHERE {cq} IS NOT NULL "
                             f"AND _x >= {self.t.x_min!r} AND _x <= {self.t.x_max!r} GROUP BY 1")

    def routine_new(self, c) -> bool:
        """Whether new values are routine in c: values first seen in most 4-week blocks after the warm-up, over a
        year or more. Nothing about meaning: a column of release versions shows it, a column of countries not."""
        if not hasattr(self, "_routine"):
            self._routine: dict[str, bool] = {}
        if c.name not in self._routine:
            lt = self.lifetimes(c)
            block = ROUTINE_BLOCK_DAYS * DAY_MS
            start = self.t.x_min + NEW_WARMUP_DAYS * DAY_MS
            nb = int((self.t.x_max - start) // block)
            first = lt["f"].to_numpy(float)
            hit = {int((f - start) // block) for f in first if f >= start and (f - start) // block < nb}
            self._routine[c.name] = nb >= ROUTINE_MIN_BLOCKS and len(hit) >= ROUTINE_SHARE * nb
        return self._routine[c.name]

    def mix(self, c) -> list[Hit]:
        cq = q(c.name)
        df = self.store.df(f"SELECT bin, {cq}::VARCHAR v, count(*) k FROM {self.base} WHERE {cq} IS NOT NULL GROUP BY 1, 2")
        if df.empty:
            return []
        top = df.groupby("v")["k"].sum().sort_values(ascending=False)
        vals = list(top.index[:TOP_CATS])
        if c.kind == "categorical" and self.routine_new(c):
            lt = self.lifetimes(c).set_index("v")
            span = max(self.t.x_max - self.t.x_min, 1)
            vals = [v for v in vals if v in lt.index and (lt.at[v, "l"] - lt.at[v, "f"]) >= TRANSIENT_LIFE * span]
        nn = _series(self.g, df.groupby("bin", as_index=False)["k"].sum(), ["k"], fill=0)["k"]
        hits = []
        if c.kind == "boolean":
            vals = [v for v in vals if v.lower() == "true"]
        for val in vals:
            k = _series(self.g, df[df["v"] == val], ["k"], fill=0)["k"]
            hits.append(_rate_test("mix", k, nn, self.g.period, floor_frac=0.25, floor_abs=1e-4, column=c.name, up=True, down=True, n=nn, value=val, valid=nn > 0))
        if c.kind == "categorical" and len(top) > TOP_CATS and not self.routine_new(c):
            k = nn - sum(_series(self.g, df[df["v"] == v], ["k"], fill=0)["k"] for v in vals)
            hits.append(_rate_test("mix", k, nn, self.g.period, column=c.name, up=True, down=False, n=nn, value="(other values)", valid=nn > 0))
        return hits

    def new_values(self, c) -> list[Hit]:
        if self.routine_new(c):
            return []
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

    # --- rule tests (rules.py): the share of rows that break a rule the data otherwise keeps
    def rule_tests(self, rules: list[rules_mod.Rule]) -> list[Hit]:
        if not rules:
            return []
        sel = []
        for i, r in enumerate(rules):
            c = rules_mod.cond_sql(self.store, r)
            sel.append(f"count(*) FILTER (WHERE {r.applies}) n{i}, count(*) FILTER (WHERE ({r.applies}) AND {c}) k{i}")
        df = self.store.df(f"SELECT bin, {', '.join(sel)} FROM {self.base} GROUP BY 1")
        hits = []
        for i, r in enumerate(rules):
            s = _series(self.g, df, [f"n{i}", f"k{i}"], fill=0)
            n, k = s[f"n{i}"], s[f"k{i}"]
            with np.errstate(invalid="ignore", divide="ignore"):
                alt = [n * m for m in self.g.monthly(np.where(n > 0, k / n, np.nan))]  # month-end batches are habits
            h = _rate_test(r.test, k, n, self.g.period, floor_frac=0.25, floor_abs=1e-4, column=r.column, up=r.up, down=r.down,
                           n=n, value=r.value, valid=n > 0, alt=alt, trim=r.test not in ("time precision", "digits"))
            h.info = {"rule": r.to_json()}
            hits.append(h)
        return hits

    def family(self, learner) -> list[Hit]:
        return self.rule_tests(learner(self.store, self.t))

    def orders(self) -> list[Hit]:
        """Column order, and the gap b − a of each ordered pair as a column of its own (log scale)."""
        hits = self.family(rules_mod.column_order)
        for a, b, _ in rules_mod.order_pairs(self.store, self.t):
            col = ColumnInfo(name=f"{b} − {a}", kind="numeric", log=True)
            e = rules_mod.gap_expr(a, b)
            # a gap with a handful of values (sessions of 90, 120 or 180 minutes): its median jumps between them
            k = self.store.df(f"SELECT count(*) k FROM {q(self.t.name)} WHERE {e} IS NOT NULL GROUP BY {e} ORDER BY 1 DESC LIMIT {DISCRETE_MAX + 1}")["k"].to_numpy(float)
            tot = float(self.store.df(f"SELECT count({e}) n FROM {q(self.t.name)}")["n"].iloc[0])
            hits.extend(self.numeric(col, level=not (len(k) and k[:DISCRETE_MAX].sum() >= 0.99 * tot), expr=e))
        return hits

    def pile_up(self, c) -> list[Hit]:
        """The share of the bin's single most common value (text: most common length)."""
        cq = q(c.name)
        text = c.kind == "categorical"
        e = f"length({cq})" if text else cq
        df = self.store.df(
            f"SELECT bin, max(k) k, sum(k) nn, arg_max(v, k)::VARCHAR top FROM "
            f"(SELECT bin, {e} v, count(*) k FROM {self.base} WHERE {cq} IS NOT NULL GROUP BY 1, 2) GROUP BY 1"
        )
        s = _series(self.g, df, ["k", "nn"], fill=0)
        h = _rate_test("pile-up", s["k"], s["nn"], self.g.period, floor_abs=1e-4, column=c.name, n=s["nn"], valid=s["nn"] > 0, trim=True)
        top = np.full(len(self.g.local), None, dtype=object)
        ix = self.g.index(df["bin"])
        top[ix[ix >= 0]] = df["top"].to_numpy()[ix >= 0]
        h.extra["top"] = top
        h.info = {"pile": "length" if text else "value", "pile_expr": e}
        return [h]

    def distinct(self, c) -> list[Hit]:
        cq = q(c.name)
        df = self.store.df(f"SELECT bin, count(DISTINCT {cq}) d, count({cq}) nn FROM {self.base} GROUP BY 1")
        s = _series(self.g, df, ["d", "nn"], fill=0)
        return [_rate_test("distinct values", s["d"], s["nn"], self.g.period, column=c.name, up=True, down=True, n=s["nn"], valid=s["nn"] > 0)]

    def day_grid(self) -> tuple[Grid, str]:
        if not hasattr(self, "_gd"):
            self._gd = _grid(self.store, self.t, self.tz, "day") if self.g.grain != "day" else (self.g, self.bin_sql)
        return self._gd

    def clock(self, split: str) -> list[Hit]:
        """Per value of `split`, per day: how many hours later in the day its rows sit than all rows (circular
        means), against the same weekday in earlier weeks, in units of its own day-to-day wobble."""
        gd, bsql = self.day_grid()
        df = self.store.df(clock_sql(self.t, self.tz, bsql, split))
        if df.empty:
            return []
        hits = []
        for v, _ in df[df["v"].notna()].groupby("v"):
            off, n = clock_offsets(gd, df, v)
            dev = _wrap_hours(off - _circ_baseline(off, gd.period))
            scale = max(_scale(dev), 0.25)
            z = np.nan_to_num(np.abs(dev) / scale)
            adev = np.nan_to_num(np.abs(dev))
            strong = (z >= MIN_SEV["clock shift"]) & (adev >= CLOCK_MIN_HOURS)
            flag = _hyst(strong, (z >= MIN_SEV["clock shift"] / 2) & (adev >= CLOCK_MIN_HOURS / 2))
            h = Hit("clock shift", self.t.x, str(v), np.maximum(z, 1), _trim(flag), np.sign(np.nan_to_num(dev)), n=n,
                    extra={"dev": np.nan_to_num(dev)}, ecol=split, info={"grid": "day"})
            hits.append(_expand(h, gd, self.g))
        return hits

    def relation(self, a: str, b: str, sign: float, split: str | None) -> list[Hit]:
        """How closely a and b follow each other per day (1 − correlation of their signed logs), against the
        same weekday in earlier weeks; overall, or per value of `split`."""
        gd, bsql = self.day_grid()
        df = self.store.df(relation_sql(self.t, bsql, a, b, split))
        hits = []
        groups = df.groupby("v") if split else [(None, df)]
        for v, d in groups:
            s = _series(gd, d, ["n", "r"])
            n = np.nan_to_num(s["n"])
            r = np.where(n >= RELATION_MIN_ROWS, s["r"], np.nan)
            loose = 1 - sign * r
            base = _baseline(loose, gd.period)
            with np.errstate(invalid="ignore"):
                sev = (loose + 0.05) / (base + 0.05)
                se = (1 - np.clip(1 - base, -1, 1) ** 2) / np.sqrt(np.maximum(n, 1)) + 0.02
                z = (loose - base) / se
            sev, z = np.nan_to_num(sev, nan=1.0), np.nan_to_num(z)
            valid = np.isfinite(loose) & np.isfinite(base)
            strong = valid & (sev >= MIN_SEV["relation"]) & (z >= 6) & (np.nan_to_num(loose - base) >= 0.35)
            weak = valid & (sev >= 1.5) & (z >= 2.5)
            flag = _hyst(strong, weak)
            h = Hit("relation", f"{a} ~ {b}", None if v is None else str(v), np.maximum(sev, 1), _trim(flag), np.ones(len(n)), n=n,
                    extra={"r": np.nan_to_num(r, nan=np.nan), "usual_r": 1 - base}, ecol=split, info={"grid": "day", "pair": [a, b], "sign": sign})
            hits.append(_expand(h, gd, self.g))
        return hits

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
        st, t = self.store, self.t
        for c in t.columns:
            if c.role != "value" or c.name == self.entity:
                continue
            if (c.kind == "numeric" and not self.discrete(c)) or (c.kind == "categorical" and rules_mod.distinct(st, t, c)[1] > TOP_CATS):
                out.append(Step(name, f"{name} · {c.name} · pile-up", lambda c=c: self.pile_up(c)))
        for c in t.columns:
            if c.role == "x" or c.kind not in ("numeric", "categorical") or (c.kind == "numeric" and not rules_mod.is_int(st, t, c)):
                continue
            nn, d = rules_mod.distinct(st, t, c)
            if d >= 50 and d < 0.9 * nn:
                out.append(Step(name, f"{name} · {c.name} · distinct values", lambda c=c: self.distinct(c)))
        for label, learner in (("key reuse", rules_mod.key_reuse), ("rules (A → B)", rules_mod.dependencies),
                               ("references", rules_mod.references), ("sequences", rules_mod.sequences),
                               ("column swaps", rules_mod.swaps), ("time precision, digits", rules_mod.class_rules)):
            out.append(Step(name, f"{name} · {label}", lambda learner=learner: self.family(learner)))
        out.append(Step(name, f"{name} · column order, gaps", self.orders))
        splits = rules_mod.split_columns(st, t)
        for sp in splits:
            out.append(Step(name, f"{name} · {sp} · clock shift", lambda sp=sp: self.clock(sp)))
        for a, b, r in rules_mod.related_pairs(st, t):
            for sp in [None] + list(dict.fromkeys(([self.entity] if self.entity else []) + splits)):
                out.append(Step(name, f"{name} · {a} ~ {b}{' per ' + sp if sp else ''} · relation",
                                lambda a=a, b=b, r=r, sp=sp: self.relation(a, b, float(np.sign(r)), sp)))
        return out


def _hour_sql(tz: str) -> str:
    lt = f"timezone('{tz}', to_timestamp(_x / 1000))"
    return f"(extract(hour FROM {lt}) + extract(minute FROM {lt}) / 60.0)"


def clock_sql(t: TableInfo, tz: str, bin_sql: str, split: str, where: str = "TRUE") -> str:
    """Per day and value of `split`: rows and the mean of sin/cos of the hour of day (for circular means)."""
    h = _hour_sql(tz)
    return (f"SELECT {bin_sql} bin, {q(split)}::VARCHAR v, count(*) n, avg(sin(2 * pi() * {h} / 24)) sn, avg(cos(2 * pi() * {h} / 24)) cs "
            f"FROM {q(t.name)} WHERE _x >= {t.x_min!r} AND _x <= {t.x_max!r} AND {where} GROUP BY 1, 2")


def clock_offsets(gd: Grid, df: pd.DataFrame, v: Any) -> tuple[np.ndarray, np.ndarray]:
    """Hours by which the rows of `v` sit later in the day than all rows, per day (NaN where too few rows or no
    rhythm to speak of), and the rows of `v` per day."""
    all_ = df.assign(wsn=df["sn"] * df["n"], wcs=df["cs"] * df["n"]).groupby("bin", as_index=False)[["n", "wsn", "wcs"]].sum()
    all_["sn"], all_["cs"] = all_["wsn"] / all_["n"], all_["wcs"] / all_["n"]
    a = _series(gd, all_, ["sn", "cs"])
    one = _series(gd, df[df["v"] == v], ["n", "sn", "cs"])
    n = np.nan_to_num(one["n"])
    ang = np.arctan2(one["sn"], one["cs"]) - np.arctan2(a["sn"], a["cs"])
    off = (ang + np.pi) % (2 * np.pi) - np.pi
    ok = (n >= CLOCK_MIN_ROWS) & (np.hypot(one["sn"], one["cs"]) >= 0.1) & (np.hypot(a["sn"], a["cs"]) >= 0.1)
    return np.where(ok, off * 24 / (2 * np.pi), np.nan), np.where(ok, n, 0)


def _wrap_hours(h: np.ndarray) -> np.ndarray:
    return (h + 12) % 24 - 12


def _circ_baseline(off: np.ndarray, period: int) -> np.ndarray:
    """The scan's same-slot baseline of hour offsets, taken around the circle (a median near ±12 h must not
    average 11.5 and −11.5 to 0)."""
    ang = off / 24 * 2 * np.pi
    s, c = _baseline(np.sin(ang), period), _baseline(np.cos(ang), period)
    return np.arctan2(s, c) / (2 * np.pi) * 24


def relation_sql(t: TableInfo, bin_sql: str, a: str, b: str, split: str | None, where: str = "TRUE") -> str:
    sv = f", {q(split)}::VARCHAR v" if split else ""
    return (f"SELECT {bin_sql} bin{sv}, count(*) n, corr({_slog(q(a))}, {_slog(q(b))}) r FROM {q(t.name)} "
            f"WHERE {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL AND _x >= {t.x_min!r} AND _x <= {t.x_max!r} AND {where} "
            f"GROUP BY ALL")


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
    if h.test == "clock shift":
        d = h.extra["dev"][sl]
        dv = float(d[np.argmax(np.abs(d))])
        return f"rows of {h.ecol} = {h.entity} sit {abs(dv):.1f} h {'later' if dv > 0 else 'earlier'} in the day than usual, against all rows"
    if h.test == "relation":
        r, u = h.extra["r"][sl], h.extra["usual_r"][sl]
        k = int(np.nanargmin(np.where(np.isfinite(r), r * h.info.get("sign", 1), np.inf))) if np.isfinite(r).any() else 0
        return (f"{h.column.replace(' ~ ', ' and ')} stop following each other: correlation {_fmt(float(r[k]))} "
                f"where {_fmt(float(u[k]))} is usual")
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
    if h.test == "pile-up":
        k = i + int(np.argmax(h.sev[sl]))
        top = h.extra["top"][k]
        what = f"length {top}" if h.info.get("pile") == "length" else f"the value {top}"
        return f"{h.column}: {obs:,.0f} values ({_pct(share)}) are the bin's single most common, such as {what}, {was(_pct(usual))}"
    if h.test == "distinct values":
        return f"{h.column}: {obs:,.0f} distinct values in {n:,.0f} rows ({_pct(share)}), {was(_pct(usual))}"
    if h.test in ("time precision", "digits"):
        return f"{h.column} at {h.value}: {_pct(share)} of values ({obs:,.0f} of {n:,.0f}), {was(_pct(usual))}" if h.test == "time precision" else \
            f"{h.column} with {h.value}: {_pct(share)} of values ({obs:,.0f} of {n:,.0f}), {was(_pct(usual))}"
    rule = h.info.get("rule")
    if rule:
        broke = {"key reuse": "repeat an earlier value with other content", "column order": "break the order",
                 "rules": "break it", "references": "point to nothing (yet)", "sequence": "take an unusual step",
                 "column swap": "look swapped"}.get(h.test, "break it")
        return f"{h.column}: {obs:,.0f} rows ({_pct(share)}) {broke}, {was(_pct(usual))}. Rule: {rule['text']}"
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
            info = dict(h.info)
            value = h.value
            if h.test == "pile-up":  # the piled value at the strongest bin: the rule the detail view checks
                top = h.extra["top"][k]
                e = info.pop("pile_expr")
                lit = f"{int(float(top))}" if info["pile"] == "length" else f"CAST({rules_mod._lit(top)} AS DOUBLE)"
                value = f"length {top}" if info["pile"] == "length" else str(top)
                info["rule"] = {"test": "pile-up", "column": h.column, "text": f"{h.column} = {value}" if info["pile"] == "value" else f"{h.column} has {value}",
                                "applies": f"{q(h.column)} IS NOT NULL", "cond": f"{e} = {lit}", "value": value}
            raw.append({
                "test": h.test, "column": h.column, "entity": h.entity, "value": value, "ecol": h.ecol, "info": info,
                "i": i, "j": j, "severity": float(h.sev[k]), "direction": int(h.direction[k]) or 1,
                "text": _describe(h, i, j, int(h.direction[k])),
            })
    # one test, one column, overlapping time: merge across entities (and mix values)
    raw.sort(key=lambda f: -f["severity"])
    merged: list[dict[str, Any]] = []
    for f in raw:
        m = next((m for m in merged if m["test"] == f["test"] and m["column"] == f["column"] and m["ecol"] == f["ecol"]
                  and m["value"] == f["value"] and (m["entities"] is None) == (f["entity"] is None) and _iou(f, m) >= MERGE_IOU), None)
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
            m["also"].append({"test": f["test"], "severity": round(f["severity"], 1), "text": f["text"], "entities": f["entities"]})
            continue
        out.append({**f, "also": []})
    res = []
    for f in out:
        start, end = float(g.start_ms[f["i"]]), float(g.end_ms[f["j"] - 1])
        pred: dict[str, Any] = {"table": t.name, "time": {"column": t.x, "start": _iso(start), "end": _iso(end)}}
        ents = sorted(f["entities"]) if f["entities"] else None
        ecol = f["ecol"] or ts.entity
        if ents:
            pred["where"] = [{"column": ecol, "op": "in", "values": ents}]
            who = ents[0] if len(ents) == 1 else f"{len(ents)} {ecol} values"
            text = f"{who} · {f['text']}"
        else:
            text = f["text"]
        res.append({
            "id": _fid(t.name, f["test"], f["column"], ",".join(ents or []), f["value"], int(start)),
            "table": t.name, "test": f["test"], "test_label": TEST_LABEL[f["test"]], "column": f["column"],
            "entity_column": ecol if ents else None, "entities": ents, "value": f["value"],
            "start": start, "end": end, "grain": g.grain, "bins": f["j"] - f["i"],
            "severity": round(f["severity"], 2), "direction": "up" if f["direction"] > 0 else "down",
            "text": text, "also": f["also"], "predicate": pred, **f["info"],
        })
    return res


# ------------------------------------------------------------------ the job
class Scan:
    """One background scan at a time; results and dismissals persist in data/scan.json."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.save_lock = threading.Lock()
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
        with self.save_lock:  # one writer at a time: a decision can arrive just as the scan ends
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
