"""Distributions for the detail view: selected vs. reference on shared bins.

One binning drives both the picture and the score, so the column ranked first is the one that looks
most different. The score is the population stability index (PSI) on those bins, debiased for sample
size: with few selected rows, chance alone makes two histograms differ.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd
from silverhand.predicate import to_sql, to_ts

from .store import ColumnInfo, TableInfo

BINS = 40
INT_BINS_MAX = 60  # integer columns with at most this many values get one bin per value
RUG_MAX = 60  # selections this small also send their raw values
SHIFT_Q = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95]
BOOT = 200
BOOT_MAX = 4000
CAT_TOP = 8
PSI_EPS = 1e-4
DAY_MS = 86_400_000
WEEKS = 4
EARLIER_WEEKS = 6  # the scan's baseline (scan.WEEKS): the same slot in the previous weeks
EARLIER_MIN = 3  # fewer earlier weeks than this: the next ones instead, as the scan does (scan.MIN_HISTORY)

REFS = {
    "auto": "matched window before the selection",
    "rest": "everything else with the same filters",
    "around": "the same length of time before and after",
    "weekly": "the same weekday and hour, ±4 weeks",
    "earlier": "the same weekday and hour in earlier weeks",
    "prev": "the day before",
    "window": "a picked window",
}


@dataclass
class Reference:
    cond: str  # SQL condition selecting the reference rows
    used: str  # the mode actually used (after fallbacks)
    label: str  # human description of the windows
    note: str | None  # set when a fallback happened
    windows: list[tuple[float, float]]  # time windows in ms ([] = no time restriction)


# ------------------------------------------------------------------ reference
def _ms(v: Any) -> float:
    return to_ts(v).value / 1e6


def _without(pred: dict[str, Any], *keys: str) -> dict[str, Any]:
    return {k: v for k, v in pred.items() if k not in keys}


def _days(ms: float) -> str:
    d = ms / DAY_MS
    return f"{d:.0f} days" if d >= 2 else f"{ms / 3_600_000:.0f} h"


def _auto(t: TableInfo, start: float | None, end: float | None) -> tuple[list[tuple[float, float]], str, str | None]:
    """Matched reference windows, from the past where possible. Returns (windows, label, note)."""
    lo, hi = t.x_min, t.x_max + 1
    if start is not None and end is not None:
        dur = max(end - start, 60_000.0)
        if dur < DAY_MS:  # intraday: same clock window on the previous days, so 3 am is compared with 3 am
            wins = [(start - k * DAY_MS, end - k * DAY_MS) for k in range(1, 8) if start - k * DAY_MS >= lo]
            if len(wins) >= 3:
                return wins, f"the same clock window on the {len(wins)} previous days", None
            wins = [(start + k * DAY_MS, end + k * DAY_MS) for k in range(1, 8) if end + k * DAY_MS <= hi]
            return wins, f"the same clock window on the {len(wins)} following days", "too little data before the selection: compared with the days after"
        length = np.ceil(3 * dur / DAY_MS) * DAY_MS  # about 3× as long, in whole days
        s0 = max(lo, start - length)
        if start - s0 >= min(dur, length):
            return [(s0, start)], f"the {_days(start - s0)} before", None
        e1 = min(hi, end + length)
        return [(end, e1)], f"the {_days(e1 - end)} after", "too little data before the selection: compared with the period after"
    if start is not None:  # open-ended: the time just before the change
        length = min(28 * DAY_MS, start - lo)
        if length >= DAY_MS:
            return [(start - length, start)], f"the {_days(length)} before the start", None
    return [], "", None


def _earlier(t: TableInfo, start: float, end: float) -> tuple[list[tuple[float, float]], str]:
    """The same slot in the previous weeks, or in the next ones while history is short (the scan's baseline)."""
    lo, hi = t.x_min, t.x_max + 1
    week = 7 * DAY_MS
    wins = [(start - k * week, end - k * week) for k in range(1, EARLIER_WEEKS + 1) if end - k * week > lo]
    if len(wins) >= EARLIER_MIN:
        return wins, f"the same slot in the {len(wins)} weeks before"
    wins = [(start + k * week, end + k * week) for k in range(1, EARLIER_WEEKS + 1) if start + k * week < hi]
    return wins, f"the same slot in the {len(wins)} weeks after" if wins else ""


def reference(t: TableInfo, pred: dict[str, Any], ref: str, exclude: list[dict[str, Any]] | None = None,
              ref_win: tuple[float, float] | None = None) -> Reference:
    """Reference rows for a selection. Rows of known anomalies (`exclude` predicates) never count as normal.
    `ref_win` (ms): the picked window of `ref="window"`."""
    cond = to_sql(pred)
    # same category filters (device, country, …), outside the selected time and value window
    base = to_sql(_without(pred, "time", "value"))
    excl = "".join(f" AND NOT COALESCE(({to_sql(p)}), FALSE)" for p in (exclude or []) if p.get("table") == t.name)
    rest = Reference(f"({base}) AND NOT ({cond}){excl}", "rest", REFS["rest"], None, [])
    ref = ref if ref in REFS else "auto"
    tm = pred.get("time") or {}
    start = _ms(tm["start"]) if tm.get("start") else None
    end = _ms(tm["end"]) if tm.get("end") else None

    def within(wins: list[tuple[float, float]]) -> str:
        return "(" + " OR ".join(f"(_x >= {a} AND _x < {b})" for a, b in wins) + ")"

    if ref == "rest":
        return rest
    if ref == "window":
        if not ref_win or ref_win[1] <= ref_win[0]:
            rest.note = "no window picked: compared with the rest"
            return rest
        a, b = float(ref_win[0]), float(ref_win[1])
        if start is not None and end is not None and end - start < DAY_MS:
            # a part of a day: the same clock window on each day of the picked window, as the pages take an hour
            k0, k1 = int(np.ceil((a - start) / DAY_MS)), int(np.floor((b - end) / DAY_MS))
            wins = [(start + k * DAY_MS, end + k * DAY_MS) for k in range(k0, k1 + 1)]
            if wins:
                return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "window",
                                 f"the same clock window on the {len(wins)} days of the picked window", None, wins)
        wins = [(a, b)]
        return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "window", f"the picked window, {_days(b - a)}", None, wins)
    if ref == "auto":
        wins, label, note = _auto(t, start, end)
        if not wins:
            rest.note = "no time window in the selection: compared with the rest"
            return rest
        return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "auto", label, note, wins)
    if start is None or end is None:
        rest.note = "no closed time window in the selection: compared with the rest"
        return rest
    dur = max(end - start, 60_000.0)
    if ref == "prev":
        # the same window a day before; a window of several days: as many days before
        shift = max(1.0, float(np.ceil(dur / DAY_MS - 1e-9))) * DAY_MS
        if start - shift < t.x_min:
            rest.note = "no day before in the data: compared with the rest"
            return rest
        wins = [(start - shift, end - shift)]
        label = "the day before" if shift == DAY_MS else f"the {_days(shift)} before"
        return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "prev", label, None, wins)
    if ref == "earlier":
        if dur > 7 * DAY_MS - 1:
            r = reference(t, pred, "auto", exclude)
            r.note = "a window longer than a week has no slot in earlier weeks: " + (r.note or f"compared with {r.label}")
            return r
        wins, label = _earlier(t, start, end)
        if not wins:
            rest.note = "no earlier or later week in the data: compared with the rest"
            return rest
        return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "earlier", label, None, wins)
    if ref == "around":
        wins = [(start - dur, start), (end, end + dur)]
        return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "around", REFS["around"], None, wins)
    if dur > 7 * DAY_MS - 1:
        rest.note = "selection longer than a week: compared with the rest"
        return rest
    wins = [(start + k * 7 * DAY_MS, end + k * 7 * DAY_MS) for k in range(-WEEKS, WEEKS + 1) if k]
    return Reference(f"({base}) AND {within(wins)} AND NOT ({cond}){excl}", "weekly", REFS["weekly"], None, wins)


# ------------------------------------------------------------------ scoring
def psi(p: np.ndarray, r: np.ndarray, n_p: int, n_r: int) -> tuple[float, float]:
    """(raw PSI, PSI minus what sampling noise alone would give). p, r are shares over the same bins."""
    p = np.asarray(p, float) + PSI_EPS
    r = np.asarray(r, float) + PSI_EPS
    p, r = p / p.sum(), r / r.sum()
    raw = float(np.sum((p - r) * np.log(p / r)))
    # E[PSI] under H0 ≈ (k−1)(1/n_p + 1/n_r) for k occupied bins (it is a Jeffreys divergence)
    k = int(np.sum((p > 2 * PSI_EPS) | (r > 2 * PSI_EPS)))
    noise = max(k - 1, 0) * (1 / max(n_p, 1) + 1 / max(n_r, 1))
    return raw, max(raw - noise, 0.0)


def baseline_psi(b: pd.Series, groups: np.ndarray | None, vec) -> float:
    """How different the reference's own parts are from each other (median leave-one-out PSI, noise-adjusted).

    Slow signals (weather, pressure) make any short window differ from other days; that is not an anomaly,
    so only the part of a selection's PSI beyond this day-to-day variation counts.
    """
    if groups is None or len(groups) != len(b):
        return 0.0
    vals = []
    for g in np.unique(groups):
        m = groups == g
        n_in, n_out = int(m.sum()), int((~m).sum())
        if n_in < 5 or n_out < 5:
            continue
        vals.append(psi(vec(b[m]), vec(b[~m]), n_in, n_out)[1])
    return float(np.median(vals)) if len(vals) >= 2 else 0.0


# ------------------------------------------------------------------ numeric
def _edges(c: ColumnInfo, a: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, str]:
    both = np.concatenate([a, b])
    lo = c.lo if c.lo is not None else float(np.nanquantile(both, 0.005))
    hi = c.hi if c.hi is not None else float(np.nanquantile(both, 0.995))
    if not np.isfinite(lo) or not np.isfinite(hi) or hi <= lo:
        lo, hi = float(np.min(both)), float(np.max(both))
        if hi <= lo:
            hi = lo + 1.0
    integer = len(both) > 0 and bool(np.all(np.mod(both, 1) == 0))
    if integer and hi - lo <= INT_BINS_MAX:
        return np.arange(np.floor(lo) - 0.5, np.ceil(hi) + 1.0, 1.0), "int"
    if c.log and lo > 0:
        return np.geomspace(lo, hi, BINS + 1), "log"
    return np.linspace(lo, hi, BINS + 1), "linear"


def _shares(v: np.ndarray, edges: np.ndarray) -> tuple[np.ndarray, float, float]:
    n = max(len(v), 1)
    h, _ = np.histogram(np.clip(v, edges[0], edges[-1]), bins=edges)
    under = float(np.sum(v < edges[0]))
    over = float(np.sum(v > edges[-1]))
    h = h.astype(float)
    h[0] -= under
    h[-1] -= over
    return h / n, under / n, over / n


def shift_function(a: np.ndarray, b: np.ndarray, rng: np.random.Generator) -> dict[str, Any] | None:
    """Selected minus reference quantiles, with a bootstrap 90 % band on the selected side."""
    if len(a) < 5 or len(b) < 5:
        return None
    qa = np.quantile(a, SHIFT_Q)
    qb = np.quantile(b, SHIFT_Q)
    s = a if len(a) <= BOOT_MAX else rng.choice(a, BOOT_MAX, replace=False)
    boot = np.quantile(rng.choice(s, (BOOT, len(s)), replace=True), SHIFT_Q, axis=1)  # (q, BOOT)
    lo = np.quantile(boot, 0.05, axis=1) - qb
    hi = np.quantile(boot, 0.95, axis=1) - qb
    return {"q": SHIFT_Q, "sel": qa.tolist(), "ref": qb.tolist(), "diff": (qa - qb).tolist(), "lo": lo.tolist(), "hi": hi.tolist()}


def numeric_dist(c: ColumnInfo, a: pd.Series, b: pd.Series, rng: np.random.Generator,
                 groups: np.ndarray | None = None) -> tuple[dict[str, Any], float, float]:
    av = a.dropna().astype("float64").to_numpy()
    bv = b.dropna().astype("float64").to_numpy()
    null_a = 1 - len(av) / max(len(a), 1)
    null_b = 1 - len(bv) / max(len(b), 1)
    if len(av) == 0 and len(bv) == 0:
        return {"type": "numeric", "edges": [], "scale": "linear", "sel": [], "ref": [], "under": [0, 0], "over": [0, 0],
                "null": [null_a, null_b]}, 0.0, 0.0
    edges, scale = _edges(c, av, bv)
    hs, ua, oa = _shares(av, edges)
    hr, ub, ob = _shares(bv, edges)
    # PSI over: underflow, bins, overflow, null, with everything as a share of all rows
    pa = np.concatenate([[ua], hs, [oa]]) * (1 - null_a)
    pb = np.concatenate([[ub], hr, [ob]]) * (1 - null_b)
    raw, adj = psi(np.append(pa, null_a), np.append(pb, null_b), len(a), len(b))

    def vec(s: pd.Series) -> np.ndarray:
        v = s.dropna().astype("float64").to_numpy()
        nl = 1 - len(v) / max(len(s), 1)
        h, u, o = _shares(v, edges)
        return np.append(np.concatenate([[u], h, [o]]) * (1 - nl), nl)

    base = baseline_psi(b, groups, vec)
    adj = max(adj - base, 0.0)
    out: dict[str, Any] = {
        "psi_baseline": base,
        "type": "numeric",
        "scale": scale,
        "edges": edges.tolist(),
        "sel": hs.tolist(),
        "ref": hr.tolist(),
        "under": [ua, ub],
        "over": [oa, ob],
        "null": [null_a, null_b],
        "range": [float(av.min()) if len(av) else None, float(av.max()) if len(av) else None],
        "shift": shift_function(av, bv, rng),
    }
    if 0 < len(av) <= RUG_MAX:
        out["rug"] = np.sort(av).tolist()
    return out, raw, adj


# ------------------------------------------------------------------ categorical
def categorical_dist(a: pd.Series, b: pd.Series, groups: np.ndarray | None = None) -> tuple[dict[str, Any], float, float]:
    sa = a.astype("string").value_counts(dropna=True)
    sb = b.astype("string").value_counts(dropna=True)
    cats = sa.index.union(sb.index)
    sa = sa.reindex(cats, fill_value=0) / max(len(a), 1)
    sb = sb.reindex(cats, fill_value=0) / max(len(b), 1)
    null_a = float(a.isna().mean()) if len(a) else 0.0
    null_b = float(b.isna().mean()) if len(b) else 0.0
    raw, adj = psi(np.append(sa.to_numpy(), null_a), np.append(sb.to_numpy(), null_b), len(a), len(b))

    def vec(s: pd.Series) -> np.ndarray:
        vc = s.astype("string").value_counts(dropna=True).reindex(cats, fill_value=0) / max(len(s), 1)
        return np.append(vc.to_numpy(dtype=float), float(s.isna().mean()) if len(s) else 0.0)

    base = baseline_psi(b, groups, vec)
    adj = max(adj - base, 0.0)
    order = pd.concat([sa, sb], axis=1).max(axis=1).sort_values(ascending=False).index
    top = list(order[:CAT_TOP])
    items = [{"value": str(k), "sel": float(sa[k]), "ref": float(sb[k]), "new": bool(sb[k] == 0 and sa[k] > 0)} for k in top]
    rest = [k for k in order[CAT_TOP:]]
    if rest:
        items.append({"value": f"other ({len(rest)})", "sel": float(sa[rest].sum()), "ref": float(sb[rest].sum()),
                      "new": False, "other": True, "new_share": float(sa[[k for k in rest if sb[k] == 0]].sum())})
    return {"type": "categorical", "items": items, "null": [null_a, null_b], "psi_baseline": base}, raw, adj
