"""Context for one scan finding, for the detail view on the Anomalies page: what the test measured around
the finding, what is usual there, the same window in earlier weeks, what the finding is made of, and
example rows. Recomputed from the data on request (one table, a few grouped queries); no domain knowledge.

  series    the test's metric per bin over a context window, with the usual median and 10–90 % range of
            the same slot (weekday, or weekday and hour) in the six weeks before (after, while history is short)
  fan       numeric tests: the values' quantiles per bin; for per-entity findings also the other entities'
  weeks     the metric over the finding's window and the same window 1…6 weeks earlier (and one later)
  breakdown values (histogram), categories, entities or new values: during the finding vs those earlier weeks
  examples  a few rows from the finding: the anomalous ones where the test singles rows out

Rule tests (rules.py: key reuse, column order, rules, references, sequence, column swap, time precision,
digits, pile-up) carry their rule in the finding; their number is the share of the rows the rule speaks about
that break it. Gaps between time columns carry their expression. Clock shift and relation judge whole days.
"""

from __future__ import annotations

import math
import warnings
from typing import Any

import numpy as np
import pandas as pd

import re
from silverhand.predicate import to_sql

from . import rules as rules_mod
from . import shapes as shapes_mod
from .classify import entity_column
from .scan import (DAY_MS, DAY_TESTS, MIN_HISTORY, NEW_WARMUP_DAYS, TOP_CATS, WEEKS, _grid, _hour_sql, _series, _slog,
                   clock_offsets, clock_sql, relation_sql)
from .store import ColumnInfo, Store, TableInfo, q

WEEK_MS = 7 * DAY_MS
HIST_BINS = 36
EXAMPLES = 10
EXAMPLE_COLS = 9
BREAKDOWN_TOP = 10
NUMERIC_TESTS = ("level", "spread", "extremes")


HISTORY_MAX = 120  # points in the per-week history


def _lit(v: Any) -> str:
    return "'" + str(v).replace("'", "''") + "'"


def _slot_stats(x: np.ndarray, period: int, idx: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """For the bins idx: median, 10 % and 90 % of the same slot in the previous WEEKS periods (the next
    WEEKS while the history is short), the scan's baseline with a range around it."""
    n = len(x)
    ks = np.arange(1, WEEKS + 1)[:, None] * period
    def pick(pos: np.ndarray) -> np.ndarray:
        ok = (pos >= 0) & (pos < n)
        return np.where(ok, x[np.clip(pos, 0, n - 1)], np.nan)
    past, fut = pick(idx[None, :] - ks), pick(idx[None, :] + ks)
    use_past = (~np.isnan(past)).sum(axis=0) >= MIN_HISTORY
    stack = np.where(use_past[None, :], past, fut)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        return tuple(np.nanquantile(stack, qq, axis=0) for qq in (0.5, 0.1, 0.9))  # type: ignore[return-value]


def _share_band(val: np.ndarray, n: np.ndarray, p: np.ndarray, fit: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """10–90 % range of a share in a bin of n rows around the usual share p: the sampling noise of n rows
    (wide for a 40-row hour, a hairline for a 40,000-row one) plus the share's own drift between bins,
    measured on the bins outside the finding (`fit`)."""
    p = np.clip(np.nan_to_num(p, nan=np.nan), 0, 1)
    with np.errstate(invalid="ignore", divide="ignore"):
        bv = np.where(n > 0, p * (1 - p) / n, np.nan)
    ok = fit & (n > 0) & np.isfinite(val) & np.isfinite(p) & np.isfinite(bv)
    tau2 = 0.0
    if ok.sum() >= 10:
        r2 = (val[ok] - p[ok]) ** 2
        tau2 = max(0.0, float(np.median(r2)) / 0.455 - float(np.median(bv[ok])))  # median of χ²₁ ≈ 0.455
    sd = np.sqrt(bv + tau2)
    return np.clip(p - 1.2816 * sd, 0, 1), np.clip(p + 1.2816 * sd, 0, 1)


def _clean(a: np.ndarray | None) -> list[float | None] | None:
    if a is None:
        return None
    return [None if not np.isfinite(v) else round(float(v), 6) for v in np.asarray(a, float)]


def _num(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


class Ctx:
    def __init__(self, store: Store, t: TableInfo, f: dict[str, Any], tz: str, grid: tuple[Any, str] | None = None):
        self.store, self.t, self.f, self.tz = store, t, f, tz
        self.test = f["test"]
        day = f.get("grid") == "day" or self.test in DAY_TESTS
        self.g, self.bin_sql = grid if grid and not day else _grid(store, t, tz, "day" if day else None)
        self.rule = f.get("rule")
        names = {c.name for c in t.columns}
        col = f.get("column")
        if f.get("expr"):  # a derived column: the gap b − a
            self.col = ColumnInfo(name=col, kind="numeric", log=bool(f.get("log")))
            self.cq = f["expr"]
        elif col in names:
            self.col, self.cq = t.col(col), q(col)
        else:  # a rule's label ("a ≤ b"): no column of its own
            self.col, self.cq = None, None
        ents = f.get("entities") or []
        self.ent_col = f.get("entity_column")
        self.scope = f"{q(self.ent_col)}::VARCHAR IN ({', '.join(map(_lit, ents))})" if ents and self.ent_col else "TRUE"
        self.base = f"(SELECT {self.bin_sql} AS bin, * FROM {q(t.name)})"
        self.start, self.end = float(f["start"]), float(f["end"])
        self.log = bool(self.col and self.col.log)

    # ------------------------------------------------------------- per bin
    def _per_bin(self, select: str, where: str = "TRUE") -> pd.DataFrame:
        return self.store.df(f"SELECT bin, {select} FROM {self.base} WHERE {where} GROUP BY 1")

    def _thresholds(self) -> tuple[str, float, float]:
        """The scan's 'far outside the usual range': 3 IQR beyond the quartiles, over the whole table."""
        if not hasattr(self, "_thr"):
            self._thr = self._thresholds_q()
        return self._thr

    def _thresholds_q(self) -> tuple[str, float, float]:
        v = _slog(self.cq) if self.log else self.cq
        p25, p75 = self.store.df(f"SELECT quantile_cont({v}, 0.25) a, quantile_cont({v}, 0.75) b FROM {q(self.t.name)}").iloc[0]
        iqr = float(p75 - p25)
        if iqr <= 0:
            return v, float(p25) - 1e-9, float(p75) + 1e-9
        return v, float(p25) - 3 * iqr, float(p75) + 3 * iqr

    def _top_values(self) -> list[str]:
        return list(self.store.df(
            f"SELECT {self.cq}::VARCHAR v FROM {q(self.t.name)} WHERE {self.cq} IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC LIMIT {TOP_CATS}"
        )["v"])

    def _mix_cond(self) -> str:
        if self.f.get("value") == "(other values)":
            return f"{self.cq}::VARCHAR NOT IN ({', '.join(map(_lit, self._top_values()))})"
        return f"{self.cq}::VARCHAR = {_lit(self.f.get('value'))}"

    def _shape_cond(self) -> str:
        """Values in a shape the column rarely has, as in the scan."""
        if not hasattr(self, "_shape_rule"):
            self._shape_rule = shapes_mod.learn(self.store, self.t, self.col, self.tz)
        return self._shape_rule.rare_sql(self.cq)

    def _new_sql(self) -> tuple[str, str]:
        """CTE and condition for rows whose value was first seen within a day (after the warm-up), as in the scan."""
        warm = self.g.local[0] + pd.Timedelta(days=NEW_WARMUP_DAYS)
        cte = (f"WITH b AS {self.base}, fs AS (SELECT {self.cq} v, min(bin) f FROM b WHERE {self.cq} IS NOT NULL GROUP BY 1), "
               f"j AS (SELECT b.*, fs.f AS _first FROM b LEFT JOIN fs ON b.{self.cq} = fs.v)")
        cond = f"(_first >= bin - INTERVAL 1 DAY AND _first > TIMESTAMP '{warm}')"
        return cte, cond

    def _rule_cond(self) -> tuple[str, str]:
        """(rows the rule speaks about, rows that break it), as SQL."""
        if not hasattr(self, "_rc"):
            self._rc = (self.rule["applies"], rules_mod.cond_sql(self.store, self.rule))
        return self._rc

    def _rule_sel(self, share: bool = True) -> str:
        app, cond = self._rule_cond()
        k = f"count(*) FILTER (WHERE ({app}) AND {cond})"
        n = f"count(*) FILTER (WHERE {app})"
        return (f"{k}::DOUBLE / nullif({n}, 0) v, " if share else "") + f"{k} k, {n} n"

    def _clock(self, where: str = "TRUE") -> tuple[np.ndarray, np.ndarray]:
        df = self.store.df(clock_sql(self.t, self.tz, self.bin_sql, self.ent_col, where))
        return clock_offsets(self.g, df, (self.f.get("entities") or [None])[0])

    def _pair(self) -> tuple[str, str]:
        return tuple(self.f.get("pair") or self.f["column"].split(" ~ "))  # type: ignore[return-value]

    def metric(self) -> tuple[np.ndarray, np.ndarray, np.ndarray, str]:
        """(value per bin, k per bin, n per bin, unit): the number the test watches."""
        g, test = self.g, self.test
        if test == "clock shift":
            off, n = self._clock()
            return off, off, n, "value"
        if test == "relation":
            a, b = self._pair()
            s = _series(g, self.store.df(relation_sql(self.t, self.bin_sql, a, b, None, self.scope)), ["n", "r"])
            n = np.nan_to_num(s["n"])
            return np.where(n >= 30, s["r"], np.nan), s["r"], n, "value"
        if self.rule:
            s = _series(g, self._per_bin(self._rule_sel(share=False), self.scope), ["k", "n"], fill=0)
            with np.errstate(invalid="ignore", divide="ignore"):
                return np.where(s["n"] > 0, s["k"] / s["n"], np.nan), s["k"], s["n"], "share"
        if test == "distinct values":
            s = _series(g, self._per_bin(f"count(DISTINCT {self.cq}) k, count({self.cq}) n", self.scope), ["k", "n"], fill=0)
            with np.errstate(invalid="ignore", divide="ignore"):
                return np.where(s["n"] > 0, s["k"] / s["n"], np.nan), s["k"], s["n"], "share"
        if test == "rows":
            s = _series(g, self._per_bin("count(*) n", self.scope), ["n"], fill=0)
            return s["n"], s["n"], s["n"], "rows"
        if test == "new values":
            cte, cond = self._new_sql()
            df = self.store.df(f"{cte} SELECT bin, count(*) FILTER (WHERE {cond}) k, count(*) n FROM j WHERE {self.scope} GROUP BY 1")
            s = _series(g, df, ["k", "n"], fill=0)
            return s["k"], s["k"], s["n"], "rows"
        if test == "duplicates":
            cols = ", ".join(q(c.name) for c in self.t.columns)
            sel = f"count(*) - count(DISTINCT ({cols})) k, count(*) n"
        elif test == "nulls":
            sel = f"count(*) - count({self.cq}) k, count(*) n"
        elif test == "mix":
            sel = f"count(*) FILTER (WHERE {self._mix_cond()}) k, count({self.cq}) n"
        elif test == "extremes":
            v, lo, hi = self._thresholds()
            sel = f"count(*) FILTER (WHERE {v} < {lo!r} OR {v} > {hi!r}) k, count({self.cq}) n"
        elif test == "shape":
            sel = f"count(*) FILTER (WHERE {self._shape_cond()}) k, count({self.cq}) n"
        else:
            raise ValueError(test)
        s = _series(g, self._per_bin(sel, self.scope), ["k", "n"], fill=0)
        with np.errstate(invalid="ignore", divide="ignore"):
            share = np.where(s["n"] > 0, s["k"] / s["n"], np.nan)
        return share, s["k"], s["n"], "share"

    def fan(self) -> dict[str, np.ndarray]:
        """Quantiles of the column per bin in the finding's scope (and, per entity, the other entities' medians)."""
        cq = self.cq
        df = self._per_bin(
            f"count({cq}) n, quantile_cont({cq}, [0.05, 0.25, 0.5, 0.75, 0.95]) qs, min({cq}) lo, max({cq}) hi", self.scope
        )
        for i, name in enumerate(["p05", "p25", "p50", "p75", "p95"]):
            df[name] = [r[i] if r is not None and len(r) > i else np.nan for r in df["qs"]]
        out = _series(self.g, df, ["n", "p05", "p25", "p50", "p75", "p95", "lo", "hi"])
        if self.scope != "TRUE":
            e = q(self.ent_col)
            pdf = self.store.df(
                f"SELECT bin, {e}::VARCHAR ent, median({cq}) m FROM {self.base} WHERE NOT ({self.scope}) AND {e} IS NOT NULL GROUP BY 1, 2"
            )
            if not pdf.empty:
                mat = np.vstack([_series(self.g, d, ["m"])["m"] for _, d in pdf.groupby("ent")])
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", RuntimeWarning)
                    out["peer_p25"], out["peer_p50"], out["peer_p75"] = (np.nanquantile(mat, qq, axis=0) for qq in (0.25, 0.5, 0.75))
        return out

    # ------------------------------------------------------------- windows
    def week_windows(self) -> list[dict[str, Any]]:
        """The finding's window and the same window shifted by whole weeks (at least the finding's length)."""
        span = self.end - self.start
        step = WEEK_MS * max(1, math.ceil(span / WEEK_MS - 1e-9))
        out = [{"k": 0, "start": self.start, "end": self.end}]
        for k in list(range(-WEEKS, 0)) + [1]:
            s, e = self.start + k * step, self.end + k * step
            if e <= self.t.x_min or s > self.t.x_max:
                continue
            out.append({"k": k, "start": s, "end": e, "partial": s < self.t.x_min or e > self.t.x_max + 1})
        return sorted(out, key=lambda w: w["k"])

    def _window_case(self, wins: list[dict[str, Any]]) -> str:
        return "CASE " + " ".join(f"WHEN _x >= {w['start']!r} AND _x < {w['end']!r} THEN {w['k']}" for w in wins) + " END"

    def history(self) -> dict[str, Any]:
        """The test's number per week over all the data, weeks aligned on the finding's start (several weeks per
        point for long tables): whether the finding is a one-off, the start of something that stays, or a habit."""
        k0 = math.floor((self.t.x_min - self.start) / WEEK_MS)
        k1 = math.floor((self.t.x_max - self.start) / WEEK_MS)
        step = WEEK_MS * max(1, math.ceil((k1 - k0 + 1) / HISTORY_MAX))
        k0 = math.floor((self.t.x_min - self.start) / step)
        k1 = math.floor((self.t.x_max - self.start) / step)
        wins = [{"k": k, "start": self.start + k * step, "end": self.start + (k + 1) * step,
                 "partial": self.start + k * step < self.t.x_min or self.start + (k + 1) * step > self.t.x_max + 1}
                for k in range(k0, k1 + 1)]
        wexpr = f"floor((_x - {self.start!r}) / {step!r})::INT"
        return {"unit": self.weeks_unit, "step_ms": step, "windows": self.weeks(wins, wexpr)}

    def weeks(self, wins: list[dict[str, Any]], wexpr: str | None = None) -> list[dict[str, Any]]:
        """The test's number aggregated over each window (`wexpr`: SQL that gives a row's window k)."""
        case = wexpr or self._window_case(wins)
        test, cq = self.test, self.cq
        src = f"(SELECT {case} AS w, * FROM {self.base} WHERE {self.scope})"
        if test == "clock shift":
            h = _hour_sql(self.tz)
            allsrc = f"(SELECT {case} AS w, * FROM {self.base})"
            df = self.store.df(
                f"SELECT w, avg(sin(2 * pi() * {h} / 24)) FILTER (WHERE {self.scope}) s1, avg(cos(2 * pi() * {h} / 24)) FILTER (WHERE {self.scope}) c1, "
                f"avg(sin(2 * pi() * {h} / 24)) s0, avg(cos(2 * pi() * {h} / 24)) c0, count(*) FILTER (WHERE {self.scope}) n "
                f"FROM {allsrc} WHERE w IS NOT NULL GROUP BY 1"
            )
            ang = np.arctan2(df["s1"].astype(float), df["c1"].astype(float)) - np.arctan2(df["s0"].astype(float), df["c0"].astype(float))
            df["v"] = ((ang + np.pi) % (2 * np.pi) - np.pi) * 24 / (2 * np.pi)
            df["k"] = None
            return self._weeks_out(wins, df)
        if test == "relation":
            a, b = self._pair()
            sel = f"corr({_slog(q(a))}, {_slog(q(b))}) v, NULL k, count(*) n"
            df = self.store.df(f"SELECT w, {sel} FROM {src} WHERE w IS NOT NULL AND {q(a)} IS NOT NULL AND {q(b)} IS NOT NULL GROUP BY 1")
            return self._weeks_out(wins, df)
        if self.rule:
            sel = self._rule_sel()
        elif test == "distinct values":
            sel = f"count(DISTINCT {cq})::DOUBLE / nullif(count({cq}), 0) v, count(DISTINCT {cq}) k, count({cq}) n"
        elif test == "rows":
            sel = "count(*) v, count(*) k, count(*) n"
        elif test == "duplicates":
            cols = ", ".join(q(c.name) for c in self.t.columns)
            sel = f"(count(*) - count(DISTINCT ({cols})))::DOUBLE / count(*) v, count(*) - count(DISTINCT ({cols})) k, count(*) n"
        elif test == "nulls":
            sel = f"(count(*) - count({cq}))::DOUBLE / count(*) v, count(*) - count({cq}) k, count(*) n"
        elif test == "mix":
            c = self._mix_cond()
            sel = f"(count(*) FILTER (WHERE {c}))::DOUBLE / nullif(count({cq}), 0) v, count(*) FILTER (WHERE {c}) k, count({cq}) n"
        elif test == "extremes":
            v, lo, hi = self._thresholds()
            c = f"{v} < {lo!r} OR {v} > {hi!r}"
            sel = f"(count(*) FILTER (WHERE {c}))::DOUBLE / nullif(count({cq}), 0) v, count(*) FILTER (WHERE {c}) k, count({cq}) n"
        elif test == "shape":
            c = self._shape_cond()
            sel = f"(count(*) FILTER (WHERE {c}))::DOUBLE / nullif(count({cq}), 0) v, count(*) FILTER (WHERE {c}) k, count({cq}) n"
        elif test == "level":
            sel = f"median({cq}) v, NULL k, count({cq}) n"
        elif test == "spread":
            sel = f"quantile_cont({cq}, 0.75) - quantile_cont({cq}, 0.25) v, NULL k, count({cq}) n"
        elif test == "new values":
            cte, cond = self._new_sql()
            src = f"(SELECT {case} AS w, * FROM j WHERE {self.scope})"
            df = self.store.df(f"{cte} SELECT w, count(*) FILTER (WHERE {cond}) v, count(*) FILTER (WHERE {cond}) k, count(*) n FROM {src} WHERE w IS NOT NULL GROUP BY 1")
            return self._weeks_out(wins, df)
        else:
            raise ValueError(test)
        df = self.store.df(f"SELECT w, {sel} FROM {src} WHERE w IS NOT NULL GROUP BY 1")
        if test == "level" and self.scope != "TRUE":  # per entity the scan compares with the other entities
            psrc = f"(SELECT {case} AS w, * FROM {self.base} WHERE NOT ({self.scope}))"
            peers = self.store.df(f"SELECT w, median({cq}) p FROM {psrc} WHERE w IS NOT NULL GROUP BY 1")
            df = df.merge(peers, on="w", how="left")
        return self._weeks_out(wins, df)

    def _weeks_out(self, wins: list[dict[str, Any]], df: pd.DataFrame) -> list[dict[str, Any]]:
        by = {int(r["w"]): r for _, r in df.iterrows()}
        out = []
        for w in wins:
            r = by.get(w["k"])
            out.append({**w, "value": _num(r["v"]) if r is not None else (0.0 if self.test in ("rows", "new values") else None),
                        "k": w["k"], "count": _num(r["k"]) if r is not None else None, "n": _num(r["n"]) if r is not None else 0,
                        "peers": _num(r["p"]) if r is not None and "p" in r else None})
        return out

    # ------------------------------------------------------------- breakdown
    def breakdown(self, wins: list[dict[str, Any]]) -> dict[str, Any] | None:
        earlier = [w for w in wins if w["k"] < 0]
        if not earlier:
            earlier = [w for w in wins if w["k"] != 0]
        if not earlier:
            return None
        during = f"(_x >= {self.start!r} AND _x < {self.end!r})"
        before = "(" + " OR ".join(f"(_x >= {w['start']!r} AND _x < {w['end']!r})" for w in earlier) + ")"
        side = f"CASE WHEN {during} THEN 'during' WHEN {before} THEN 'before' END"
        src = f"(SELECT {side} AS side, * FROM {self.base} WHERE {self.scope})"
        test, cq = self.test, self.cq
        n_before = len(earlier)

        if test == "clock shift":
            h = f"lpad(floor({_hour_sql(self.tz)})::INT::VARCHAR, 2, '0')"
            df = self.store.df(f"SELECT side, {h} v, count(*) c FROM {src} WHERE side IS NOT NULL GROUP BY 1, 2")
            tot = df.groupby("side")["c"].sum()
            items = []
            for hh in [f"{i:02d}" for i in range(24)]:
                get = lambda sd: float(df[(df["side"] == sd) & (df["v"] == hh)]["c"].sum()) / max(float(tot.get(sd, 0)), 1.0)  # noqa: E731
                items.append({"label": f"{hh}:00", "during": get("during"), "before": get("before"), "flagged": False})
            return {"kind": "cats", "unit": "share", "items": items, "weeks": n_before, "title": "Hour of day"}
        if test in ("relation", "distinct values"):
            return None
        if self.rule and (self.rule.get("expr") or self.f.get("pile")):
            app, _ = self._rule_cond()
            if self.f.get("pile") == "length":
                e, hl = f"'length ' || length({q(self.f['column'])})::VARCHAR", self.f.get("value")
            elif self.f.get("pile"):
                e, hl = f"{q(self.f['column'])}::VARCHAR", self.f.get("value")
            else:
                e, hl = self.rule["expr"], self.f.get("value")
            df = self.store.df(f"SELECT side, {e} v, count(*) c FROM {src} WHERE side IS NOT NULL AND {app} GROUP BY 1, 2")
            out = self._cats(df, "v", highlight=hl, weeks=n_before)
            if self.f.get("pile") == "value":  # one value among thousands: the top values and the rest
                out["items"] = out["items"][:BREAKDOWN_TOP + 1]
            return out
        if self.rule:
            ent = self.ent_col or entity_column(self.t, self.store)
            if not ent:
                return None
            src_all = f"(SELECT {side} AS side, * FROM {self.base})"
            app, cond = self._rule_cond()
            df = self.store.df(f"SELECT side, {q(ent)}::VARCHAR ent, (count(*) FILTER (WHERE ({app}) AND {cond}))::DOUBLE / "
                               f"nullif(count(*) FILTER (WHERE {app}), 0) v FROM {src_all} WHERE side IS NOT NULL AND {q(ent)} IS NOT NULL GROUP BY 1, 2")
            if df.empty:
                return None
            piv = df.pivot(index="ent", columns="side", values="v").reindex(columns=["during", "before"]).fillna(0.0)
            piv["score"] = np.abs(piv["during"] - piv["before"])
            piv = piv.sort_values("score", ascending=False).head(BREAKDOWN_TOP)
            return {"kind": "entities", "column": ent, "unit": "share", "weeks": n_before, "what": "share of rows that break the rule",
                    "items": [{"label": k, "during": float(r["during"]), "before": float(r["before"]), "flagged": False} for k, r in piv.iterrows()]}

        if test in NUMERIC_TESTS:
            v = _slog(cq) if self.log else cq
            r = self.store.df(f"SELECT quantile_cont({v}, [0.005, 0.995]) qs, min({v}) mn, max({v}) mx FROM {src} WHERE side IS NOT NULL").iloc[0]
            if r["qs"] is None or len(r["qs"]) < 2 or r["qs"][0] is None:
                return None
            lo, hi = float(r["qs"][0]), float(r["qs"][1])
            if test == "extremes":  # the far-out values are the point: cover them
                lo, hi = float(r["mn"]), float(r["mx"])
            if hi <= lo:
                hi = lo + 1.0
            w = (hi - lo) / HIST_BINS
            df = self.store.df(
                f"SELECT side, least(greatest(floor(({v} - {lo!r}) / {w!r}), -1), {HIST_BINS}) b, count(*) c "
                f"FROM {src} WHERE side IS NOT NULL AND {v} IS NOT NULL GROUP BY 1, 2"
            )
            hist = {s: [0.0] * (HIST_BINS + 2) for s in ("during", "before")}  # [below, bins…, above]
            for _, row in df.iterrows():
                hist[row["side"]][int(row["b"]) + 1] += float(row["c"])
            med = self.store.df(f"SELECT side, median({v}) m, quantile_cont({v}, 0.25) a, quantile_cont({v}, 0.75) b FROM {src} WHERE side IS NOT NULL GROUP BY 1")
            stats = {r["side"]: {"median": _num(r["m"]), "p25": _num(r["a"]), "p75": _num(r["b"])} for _, r in med.iterrows()}
            out: dict[str, Any] = {"kind": "hist", "edges": [lo + i * w for i in range(HIST_BINS + 1)], "log": self.log,
                                   "during": hist["during"], "before": hist["before"], "stats": stats, "weeks": n_before}
            if test == "extremes":
                _, tlo, thi = self._thresholds()
                out["range"] = [tlo, thi]
            return out

        if test == "mix":
            df = self.store.df(f"SELECT side, {cq}::VARCHAR v, count(*) c FROM {src} WHERE side IS NOT NULL AND {cq} IS NOT NULL GROUP BY 1, 2")
            return self._cats(df, "v", highlight=self.f.get("value"), weeks=n_before)

        if test == "shape":
            self._shape_cond()
            df = self.store.df(f"SELECT side, {self._shape_rule.sql(cq)} v, count(*) c FROM {src} WHERE side IS NOT NULL AND {cq} IS NOT NULL GROUP BY 1, 2")
            return self._cats(df, "v", highlight=None, weeks=n_before)

        if test == "new values":
            cte, cond = self._new_sql()
            df = self.store.df(
                f"{cte} SELECT {cq}::VARCHAR v, count(*) c, min(_x) first FROM j WHERE {self.scope} AND {during} AND {cond} "
                f"GROUP BY 1 ORDER BY 2 DESC LIMIT 12"
            )
            tot = self.store.df(f"{cte} SELECT count(DISTINCT {cq}) d, count(*) c FROM j WHERE {self.scope} AND {during} AND {cond}").iloc[0]
            return {"kind": "new", "values": [{"value": r["v"], "rows": int(r["c"]), "first": float(r["first"])} for _, r in df.iterrows()],
                    "distinct": int(tot["d"]), "rows": int(tot["c"])}

        # rows, nulls, duplicates: which entities carry it
        ent = self.ent_col or entity_column(self.t, self.store)
        if not ent:
            return None
        e = q(ent)
        src_all = f"(SELECT {side} AS side, * FROM {self.base})"
        if test == "rows":
            sel = "count(*) v"
        elif test == "nulls":
            sel = f"(count(*) - count({cq}))::DOUBLE / count(*) v"
        else:
            cols = ", ".join(q(c.name) for c in self.t.columns)
            sel = f"(count(*) - count(DISTINCT ({cols})))::DOUBLE / count(*) v"
        df = self.store.df(f"SELECT side, {e}::VARCHAR ent, {sel} FROM {src_all} WHERE side IS NOT NULL AND {e} IS NOT NULL GROUP BY 1, 2")
        if df.empty:
            return None
        piv = df.pivot(index="ent", columns="side", values="v")
        piv["during"] = piv.get("during", 0.0)
        piv["before"] = piv.get("before", 0.0)
        piv = piv.fillna(0.0)
        if test == "rows":  # per window, comparable with the finding's window
            piv["before"] = piv["before"] / n_before
        flagged = set(self.f.get("entities") or [])
        # the flagged entities first, then the biggest changes: ratio for counts, difference for shares
        if test == "rows":
            piv["score"] = np.abs(np.log((piv["during"] + 1) / (piv["before"] + 1)))
        else:
            piv["score"] = np.abs(piv["during"] - piv["before"])
        piv["flag"] = [k in flagged for k in piv.index]
        piv = piv.sort_values(["flag", "score"], ascending=False).head(BREAKDOWN_TOP)
        return {"kind": "entities", "column": ent, "unit": "rows" if test == "rows" else "share", "weeks": n_before,
                "items": [{"label": k, "during": float(r["during"]), "before": float(r["before"]), "flagged": k in flagged} for k, r in piv.iterrows()]}

    def _cats(self, df: pd.DataFrame, col: str, highlight: str | None, weeks: int) -> dict[str, Any]:
        tot = df.groupby("side")["c"].sum()
        share = {s: (d.set_index(col)["c"] / max(float(tot.get(s, 0)), 1.0)) for s, d in df.groupby("side")}
        dur, bef = share.get("during", pd.Series(dtype=float)), share.get("before", pd.Series(dtype=float))
        keys = set(dur.index) | set(bef.index)
        order = sorted(keys, key=lambda k: -max(float(dur.get(k, 0)), float(bef.get(k, 0))))
        if highlight == "(other values)":
            highlight = None
        top = order[:BREAKDOWN_TOP]
        if highlight and highlight not in top:
            top = top[:-1] + [highlight]
        items = [{"label": k, "during": float(dur.get(k, 0)), "before": float(bef.get(k, 0)), "flagged": k == highlight} for k in top]
        rest = [k for k in order if k not in top]
        if rest:
            items.append({"label": f"({len(rest)} other values)", "during": float(dur.reindex(rest).fillna(0).sum()),
                          "before": float(bef.reindex(rest).fillna(0).sum()), "flagged": self.f.get("value") == "(other values)"})
        return {"kind": "cats", "unit": "share", "items": items, "weeks": weeks}

    # ------------------------------------------------------------- examples
    def examples(self) -> dict[str, Any]:
        t, test, cq = self.t, self.test, self.cq
        during = f"_x >= {self.start!r} AND _x < {self.end!r}"
        cols = [c.name for c in t.columns]
        named = self.columns_named()
        first = [t.x] + ([self.ent_col or ""] if self.ent_col else []) + named
        order_cols = list(dict.fromkeys([c for c in first if c in cols] + cols))[:EXAMPLE_COLS]
        sel = ", ".join(q(c) for c in order_cols)
        where = f"{during} AND {self.scope}"
        note = "a sample of the rows in the finding"
        extra = ""
        if test == "nulls":
            where += f" AND {cq} IS NULL"
            note = f"rows where {self.f['column']} is null"
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        elif test == "extremes":
            v, lo, hi = self._thresholds()
            where += f" AND ({v} < {lo!r} OR {v} > {hi!r})"
            mid = (lo + hi) / 2
            note = f"the most extreme values of {self.f['column']}"
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY abs({v} - {mid!r}) DESC LIMIT {EXAMPLES}"
        elif test == "mix":
            where += f" AND {self._mix_cond()}"
            note = f"rows with {self.f['column']} = {self.f.get('value')}"
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        elif test == "duplicates":
            allc = ", ".join(q(c) for c in cols)
            note = "rows that occur more than once, with how often"
            extra = "copies"
            sql = (f"SELECT {sel}, count(*) AS copies FROM {q(t.name)} WHERE {where} GROUP BY {allc} HAVING count(*) > 1 "
                   f"ORDER BY copies DESC LIMIT {EXAMPLES}")
        elif test == "shape":
            where += f" AND {self._shape_cond()}"
            note = f"rows where {self.f['column']} has an unusual shape"
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        elif test == "new values":
            cte, cond = self._new_sql()
            note = f"rows with values of {self.f['column']} not seen before"
            sql = f"{cte} SELECT {sel} FROM j WHERE {where} AND {cond} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        elif self.rule and self.f.get("direction") != "down":
            app, cond = self._rule_cond()
            where += f" AND ({app}) AND {cond}"
            note = f"rows that break the rule: {self.rule['text']}" if test not in ("time precision", "digits", "pile-up") else \
                f"rows with {self.f['column']} at {self.f.get('value')}"
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        else:
            sql = f"SELECT {sel} FROM {q(t.name)} WHERE {where} ORDER BY hash(_rid) LIMIT {EXAMPLES}"
        df = self.store.df(sql)
        if t.x in df.columns and test != "duplicates":
            df = df.sort_values(t.x)
        names = order_cols + ([extra] if extra else [])
        rows = [[_cell(v) for v in r] for r in df[names].itertuples(index=False)]
        return {"columns": names, "rows": rows, "note": note, "highlight": named[0] if named else self.f.get("column"), "highlights": named}

    def columns_named(self) -> list[str]:
        """The table's columns a finding is about: its column, or the ones in a rule's label ("a ≤ b", "x → t.y")."""
        cols = [c.name for c in self.t.columns]
        label = self.f.get("column") or ""
        if label in cols:
            return [label]
        parts = re.split(r" ≤ | ↔ | → | within | ~ | − ", label)
        return [p for p in parts if p in cols]

    # ------------------------------------------------------------- all
    def build(self) -> dict[str, Any]:
        g = self.g
        span = self.end - self.start
        bin_ms = float(np.median(g.end_ms - g.start_ms)) if len(g.start_ms) else DAY_MS
        hourly = g.grain == "hour"
        # a few times the finding's length around it: a one-hour finding gets two days each side (~100 bins),
        # not ten days in which it would be a one-pixel sliver
        before = min(max(4 * span, (2 if hourly else 21) * DAY_MS), (28 if hourly else 180) * DAY_MS)
        after = min(max(2 * span, (2 if hourly else 10) * DAY_MS), (7 if hourly else 60) * DAY_MS)
        sl = (g.end_ms > self.start - before) & (g.start_ms < self.end + after)
        idx = np.flatnonzero(sl)
        out: dict[str, Any] = {
            "id": self.f["id"], "grain": g.grain, "bin_ms": bin_ms, "tz": self.tz,
            "t": _clean(g.start_ms[sl]), "t_end": _clean(g.end_ms[sl]),
        }
        if self.test in NUMERIC_TESTS and self.col is not None and self.col.kind == "numeric":
            fan = self.fan()
            fan_out = {k: _clean(v[sl]) for k, v in fan.items()}
            for k in ("p25", "p50", "p75"):
                med, _, _ = _slot_stats(fan[k], g.period, idx)
                fan_out[f"usual_{k}"] = _clean(med)
            out["fan"] = fan_out
            out["log"] = self.log
            if self.test in ("level", "spread"):
                out["dev"] = self._dev(fan, idx)
            if self.test == "extremes":
                _, lo, hi = self._thresholds()
                inv = (lambda x: float(np.sign(x) * np.expm1(abs(x)))) if self.log else float
                out["range"] = [inv(lo), inv(hi)]
        if self.test not in ("level", "spread"):
            val, k, n = self.metric()[:3]
            unit = self.metric_unit
            med, p10, p90 = _slot_stats(val, g.period, idx)
            if unit == "share":
                inside = (g.end_ms[idx] > self.start) & (g.start_ms[idx] < self.end)
                p10, p90 = _share_band(val[idx], n[idx], med, ~inside)
            out["series"] = {"unit": unit, "value": _clean(val[sl]), "k": _clean(k[sl]), "n": _clean(n[sl]),
                             "usual": _clean(med), "lo": _clean(p10), "hi": _clean(p90)}
        wins = self.week_windows()
        out["weeks"] = {"unit": self.weeks_unit, "windows": self.weeks(wins)}
        out["history"] = self.history()
        out["breakdown"] = self.breakdown(wins)
        out["examples"] = self.examples()
        return out

    def _dev(self, fan: dict[str, np.ndarray], idx: np.ndarray) -> dict[str, Any]:
        """The number the level or spread test watches per bin, with its usual value and 10–90 % range: the
        median (per entity: the other entities' median today plus where this entity usually sits relative to
        them, as the scan measures it) or the IQR, against the same slot in earlier weeks."""
        g = self.g
        if self.test == "level":
            med = fan["p50"]
            if "peer_p50" in fan:
                rel = med - fan["peer_p50"]
                c, lo, hi = _slot_stats(rel, g.period, idx)
                base = fan["peer_p50"][idx]
                c, lo, hi = base + c, base + lo, base + hi
                label = "median vs the other entities"
            else:
                c, lo, hi = _slot_stats(med, g.period, idx)
                label = "median"
            val = med[idx]
        else:
            iqr = fan["p75"] - fan["p25"]
            c, lo, hi = _slot_stats(iqr, g.period, idx)
            val = iqr[idx]
            label = "middle 50 % width (IQR)"
        return {"label": label, "value": _clean(val), "usual": _clean(c), "lo": _clean(lo), "hi": _clean(hi)}

    @property
    def metric_unit(self) -> str:
        if self.test in ("clock shift", "relation"):
            return "value"
        return "rows" if self.test in ("rows", "new values") else "share"

    @property
    def weeks_unit(self) -> str:
        return {"level": "median", "spread": "IQR"}.get(self.test, self.metric_unit)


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


def finding_context(store: Store, f: dict[str, Any], tz: str) -> dict[str, Any]:
    t = store.table(f["table"])
    return Ctx(store, t, f, tz).build()


# ------------------------------------------------------------------ relations between findings
# Measured facts only: which rows two findings share, and what each one's number is over its window once the
# other's rows are left out, next to the same window in earlier weeks. No causes, no roots, no merged severity:
# shares of a column add up to one, a common outside cause moves several things at once, and which of two
# findings "explains" the other is often symmetric. A person reads the evidence and groups.

RELATED_MAX = 12


def _row_set(c: Ctx) -> str | None:
    """SQL condition over the table's columns (and bin, _x) for the rows this finding singles out. None where
    the test singles out no rows (level, spread: every row moves a little) or the flagged rows are missing
    (a drop: fewer rows, fewer nulls, a category going quiet)."""
    if c.test in ("level", "spread", "distinct values", "clock shift", "relation") or c.f.get("direction") == "down":
        return None
    win = f"_x >= {c.start!r} AND _x < {c.end!r} AND {c.scope}"
    if c.rule:
        app, cond = c._rule_cond()
        return f"{win} AND ({app}) AND {cond}"
    if c.test == "rows":
        return win
    if c.test == "nulls":
        return f"{win} AND {c.cq} IS NULL"
    if c.test == "extremes":
        v, lo, hi = c._thresholds()
        return f"{win} AND ({v} < {lo!r} OR {v} > {hi!r})"
    if c.test == "mix":
        return f"{win} AND {c.cq} IS NOT NULL AND {c._mix_cond()}"
    if c.test == "shape":
        return f"{win} AND {c._shape_cond()}"
    if c.test == "duplicates":
        cols = ", ".join(q(x.name) for x in c.t.columns)
        return (f"{win} AND hash({cols}) IN (SELECT hash({cols}) FROM {q(c.t.name)} WHERE _x >= {c.start!r} AND _x < {c.end!r} "
                f"GROUP BY {cols} HAVING count(*) > 1)")
    if c.test == "new values":
        g = c.g
        i = int(np.argmin(np.abs(g.start_ms - c.start)))
        first = g.local[i] - pd.Timedelta(days=1)
        warm = g.local[0] + pd.Timedelta(days=NEW_WARMUP_DAYS)
        return (f"{win} AND {c.cq} IN (SELECT {c.cq} FROM {c.base} WHERE {c.cq} IS NOT NULL GROUP BY 1 "
                f"HAVING min(bin) >= TIMESTAMP '{first}' AND min(bin) > TIMESTAMP '{warm}')")
    return None


def _without(c: Ctx, excl: str) -> dict[str, Any]:
    """The finding's number over its window with and without the rows `excl`, and the same window in earlier weeks."""
    if not hasattr(c, "_wk"):
        wins = [w for w in c.week_windows() if w["k"] <= 0]
        c._wk = c.weeks(wins)
    cur = next((w for w in c._wk if w["k"] == 0), None)
    earlier = [w["value"] for w in c._wk if w["k"] < 0 and w["value"] is not None]
    scope = c.scope
    c.scope = f"({scope}) AND NOT coalesce({excl}, FALSE)"
    try:
        wo = c.weeks([{"k": 0, "start": c.start, "end": c.end}])[0]
    finally:
        c.scope = scope
    return {
        "unit": c.weeks_unit, "value": cur["value"] if cur else None, "without": wo["value"], "n_without": wo["n"],
        "usual": float(np.median(earlier)) if earlier else None,
        "lo": float(min(earlier)) if earlier else None, "hi": float(max(earlier)) if earlier else None,
    }


def finding_relations(store: Store, f: dict[str, Any], findings: list[dict[str, Any]], tz: str) -> list[dict[str, Any]]:
    """Evidence between `f` and the other findings on its table that overlap it in time."""
    t = store.table(f["table"])
    cands = [o for o in findings if o["id"] != f["id"] and o["table"] == f["table"] and o["start"] < f["end"] and o["end"] > f["start"]]
    cands.sort(key=lambda o: -(min(o["end"], f["end"]) - max(o["start"], f["start"])) / max(o["end"] - o["start"], 1))
    a = Ctx(store, t, f, tz)
    grid = (a.g, a.bin_sql)
    ra = _row_set(a)
    out = []
    for o in cands[:RELATED_MAX]:
        b = Ctx(store, t, o, tz, grid)
        rb = _row_set(b)
        rel: dict[str, Any] = {"id": o["id"]}
        if ra and rb:
            lo, hi = min(a.start, b.start), max(a.end, b.end)
            r = store.df(
                f"SELECT count(*) FILTER (WHERE {ra}) na, count(*) FILTER (WHERE {rb}) nb, count(*) FILTER (WHERE ({ra}) AND ({rb})) nab "
                f"FROM {a.base} WHERE _x >= {lo!r} AND _x < {hi!r}"
            ).iloc[0]
            rel["rows"] = {"this": int(r["na"]), "other": int(r["nb"]), "shared": int(r["nab"])}
        if ra:
            rel["other_without_this"] = _without(b, ra)
        if rb:
            rel["this_without_other"] = _without(a, rb)
        out.append(rel)
    return out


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
