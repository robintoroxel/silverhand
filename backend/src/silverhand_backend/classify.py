"""Classifier two-sample test: how, and where, do the selected rows differ from the reference?

A gradient-boosted tree model (LightGBM) learns to tell selected rows from reference rows, on every
value column at once: numeric, categorical, boolean and nulls, including combinations and non-linear
effects that PCA cannot see. All numbers it reports are out-of-sample:

- each training row is scored by the fold model that never saw it (5-fold cross-fitting); other rows
  (the before / after context) by the average of the fold models;
- classes are weighted equally, so a row's score is a log likelihood ratio:
  log p(row | selected) / p(row | reference), shown as "×N more likely";
- AUC is compared with what chance gives for the same sample sizes (99% band of the Mann-Whitney null);
- the limit is the (1-α) quantile of the reference rows' own scores, so α of normal rows exceed it;
- per-column contributions are exact TreeSHAP splits of the selection's scores;
- rules are searched on one half of the rows and reported with the other half's coverage;
- the separation is calibrated against up to 3 comparable periods (same length, nearby, each against
  its own reference): "different" only counts as unusual when the selection separates better than
  ordinary periods do;
- for a selection of some entities (devices), numeric columns are taken relative to all entities at the
  same moment, (value - median) / spread, then compared with the same devices' own past: shared context
  (weather, a unit change on every device) cancels in the cross-device median and spread, each device's own level cancels because it is compared with
  itself, and what is left is the device's own behaviour. Each numeric column also gets "<column> Δ", the
  change from the device's previous reading, divided by the typical change of all devices at that moment: a
  stuck or oscillating sensor reads plausible values one by one and only shows in how they move. (Raw dev-07 today vs. dev-07 last week
  mostly measures the weather; dev-07 vs. the other devices mostly measures that devices differ.)

Id-like columns, columns that follow time (|Spearman with time| > 0.8) and the columns that define
the selection (its value range or filters) are left out: they would separate any two periods.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy import stats as sps
from silverhand.predicate import to_sql
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import StratifiedKFold

from . import dists
from .stats import _ms, _ref_head, _without
from .store import Store, TableInfo, q

MIN_BIN_ROWS = 30
NICE_MIN = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440]  # divide a day


def bin_ms(t: TableInfo) -> float:
    rate = t.rows / max(t.x_max - t.x_min, 1.0)
    need = MIN_BIN_ROWS / max(rate, 1e-12)
    return float(next((m for m in NICE_MIN if m * 60_000 >= need), NICE_MIN[-1]) * 60_000)


def entity_column(t: TableInfo, store: Store) -> str | None:
    """A categorical column whose values split the table evenly (devices, sensors, stores): tracked one by one,
    because a fault in one of twelve devices is invisible in the aggregate."""
    for c in t.columns:
        if c.role != "value" or c.kind != "categorical":
            continue
        shares = store.df(f"SELECT count(*) AS n FROM {q(t.name)} WHERE {q(c.name)} IS NOT NULL GROUP BY {q(c.name)}")["n"].to_numpy(float)
        if 2 <= len(shares) <= 16 and shares.max() / max(shares.min(), 1) <= 2.0:
            return c.name
    return None


SAMPLE = 20_000  # rows per side
FOLDS = 5
ROUNDS = 120
CAT_MAX = 30  # categories kept per column (by frequency), the rest is "other"
TIME_LIKE = 0.8  # |Spearman(column, time)| above this: the column follows time
MIN_SEL = 10
PLACEBOS = 3
PLACEBO_SAMPLE = 5_000
DAY_MS = 86_400_000
SCORE_CLIP = 12.0  # log-odds: ×160k either way is plenty for a plot
OTHER = "(other)"


# ----------------------------------------------------------------------------- features
_time_like_cache: dict[tuple[int, str], dict[str, float]] = {}


def _time_corr(store: Store, t: TableInfo) -> dict[str, float]:
    """|Spearman(column, time)| per numeric value column, on a sample of the whole table."""
    key = (store.generation, t.name)
    if key not in _time_like_cache:
        cols = [c.name for c in t.columns if c.role == "value" and c.kind == "numeric"]
        out: dict[str, float] = {}
        if cols:
            sel = ", ".join(f"{q(c)}::DOUBLE AS {q(c)}" for c in cols)
            df = store.df(f"SELECT _x, {sel} FROM {q(t.name)} USING SAMPLE reservoir(20000 ROWS) REPEATABLE (3)")
            for c in cols:
                d = df[["_x", c]].dropna()
                out[c] = float(abs(sps.spearmanr(d["_x"], d[c]).statistic)) if len(d) > 50 and d[c].nunique() > 1 else 0.0
        _time_like_cache[key] = out
    return _time_like_cache[key]


def features(store: Store, t: TableInfo, pred: dict[str, Any]) -> tuple[list[str], list[dict[str, str]]]:
    """Columns the model may use, and the ones left out with a reason."""
    defining = {w["column"] for w in pred.get("where") or []}
    if pred.get("value"):
        defining.add(pred["value"]["column"])
    corr = _time_corr(store, t)
    use, out = [], []
    for c in t.columns:
        if c.role != "value" or c.kind not in ("numeric", "categorical", "boolean"):
            continue
        n = c.name.lower()
        if c.name in defining:
            out.append({"column": c.name, "reason": "defines the selection"})
        elif c.kind == "numeric" and (n == "id" or n.endswith("_id")):
            out.append({"column": c.name, "reason": "an id"})
        elif corr.get(c.name, 0.0) > TIME_LIKE:
            out.append({"column": c.name, "reason": f"follows time (ρ = {corr[c.name]:.2f})"})
        else:
            use.append(c.name)
    return use, out


@dataclass
class Encoder:
    cols: list[str]
    kinds: dict[str, str]
    cats: dict[str, list[str]]  # categorical: kept values; code = index, OTHER = len, null = NaN

    @classmethod
    def fit(cls, t: TableInfo, cols: list[str], df: pd.DataFrame) -> Encoder:
        kinds = {c.name: c.kind for c in t.columns}
        kinds.update({c: "numeric" for c in cols if c not in kinds})  # derived columns
        cats = {}
        for c in cols:
            if kinds[c] == "categorical":
                vc = df[c].dropna().astype(str).value_counts()
                cats[c] = vc.index[:CAT_MAX].tolist()
        return cls(cols, kinds, cats)

    @property
    def cat_idx(self) -> list[int]:
        return [i for i, c in enumerate(self.cols) if c in self.cats]

    def matrix(self, df: pd.DataFrame) -> np.ndarray:
        X = np.empty((len(df), len(self.cols)), dtype=np.float64)
        for j, c in enumerate(self.cols):
            s = df[c]
            if c in self.cats:
                lut = {v: i for i, v in enumerate(self.cats[c])}
                codes = s.astype("string").map(lambda v: np.nan if pd.isna(v) else lut.get(v, len(lut)))
                X[:, j] = codes.to_numpy(dtype=np.float64, na_value=np.nan)
            else:
                X[:, j] = pd.to_numeric(s.astype("Float64") if self.kinds[c] == "boolean" else s, errors="coerce").to_numpy(
                    dtype=np.float64, na_value=np.nan
                )
        return X


# ----------------------------------------------------------------------------- model
def _params(n_sel: int) -> dict[str, Any]:
    return {
        "objective": "binary",
        "learning_rate": 0.08,
        "num_leaves": 15,
        "min_data_in_leaf": int(max(3, min(20, n_sel // 20))),
        "min_data_per_group": 5,
        "cat_smooth": 10.0,
        "max_cat_to_onehot": 8,
        "lambda_l2": 1.0,
        "feature_fraction": 0.9,
        "verbose": -1,
        # one thread: the samples are small, and LightGBM's OpenMP pool called from the API's worker
        # threads ran 10-15x slower with more (1.3 s vs. 20 s per selection)
        "num_threads": 1,
        "seed": 7,
        "deterministic": True,
    }


def _fit(X: np.ndarray, y: np.ndarray, w: np.ndarray, cat_idx: list[int], params: dict[str, Any]) -> lgb.Booster:
    ds = lgb.Dataset(X, y, weight=w, categorical_feature=cat_idx or "auto", free_raw_data=True)
    return lgb.train(params, ds, num_boost_round=ROUNDS)


def _chance_auc(n1: int, n0: int, level: float = 0.99) -> float:
    """Upper end of the AUC that pure chance gives for these sample sizes (Mann-Whitney null)."""
    sd = np.sqrt((n1 + n0 + 1) / (12.0 * n1 * n0))
    return float(0.5 + sps.norm.ppf(level) * sd)


# ----------------------------------------------------------------------------- rules
def _conditions(enc: Encoder, X: np.ndarray, y: np.ndarray) -> list[tuple[dict[str, Any], np.ndarray]]:
    """Candidate single conditions in real values, each with its row mask."""
    out = []
    sel, ref = y == 1, y == 0
    for j, c in enumerate(enc.cols):
        x = X[:, j]
        nan = np.isnan(x)
        if nan[sel].mean() > 0.05 or nan[ref].mean() > 0.05:
            out.append(({"column": c, "op": "is_null"}, nan))
        if c in enc.cats or enc.kinds[c] == "boolean":
            vals = np.unique(x[~nan])
            ps = np.array([np.mean(x[sel] == v) for v in vals])
            pr = np.array([np.mean(x[ref] == v) for v in vals])
            over = vals[(ps > 0) & (ps > 2 * pr + 0.005)]
            for v in vals:
                out.append(({"column": c, "op": "in", "codes": [v]}, x == v))
            if 1 < len(over) < len(vals):
                out.append(({"column": c, "op": "in", "codes": over.tolist()}, np.isin(x, over)))
        else:
            fin = x[~nan]
            if len(np.unique(fin)) < 2:
                continue
            cuts = np.unique([_round(v) for v in np.quantile(fin, np.linspace(0.05, 0.95, 19))])
            for v in cuts:
                out.append(({"column": c, "op": "gt", "value": float(v)}, ~nan & (x > v)))
                out.append(({"column": c, "op": "le", "value": float(v)}, ~nan & (x <= v)))
    return out


def _round(v: float, sig: int = 3) -> float:
    """Thresholds people can read: 3 significant digits (23.899999 → 23.9, 59635.0 → 59600)."""
    if v == 0 or not np.isfinite(v):
        return float(v)
    return float(np.round(v, sig - 1 - int(np.floor(np.log10(abs(v))))))


def _search(conds: list[tuple[dict[str, Any], np.ndarray]], y: np.ndarray, alive: np.ndarray,
            depth: int = 3, beam: int = 6) -> tuple[list[int], np.ndarray] | None:
    """Beam search for the conjunction maximising (share of selected rows) - (share of reference rows)."""
    sel, ref = (y == 1) & alive, y == 0
    ns, nr = max(sel.sum(), 1), max(ref.sum(), 1)

    def quality(m: np.ndarray) -> float:
        return (m & sel).sum() / ns - (m & ref).sum() / nr

    best: tuple[float, list[int], np.ndarray] | None = None
    frontier: list[tuple[float, list[int], np.ndarray]] = [(0.0, [], np.ones_like(sel))]
    for _ in range(depth):
        cand = []
        for qual, idx, m in frontier:
            used = {conds[i][0]["column"] for i in idx}
            for i, (cond, cm) in enumerate(conds):
                if cond["column"] in used:
                    continue
                m2 = m & cm
                q2 = quality(m2)
                if q2 > qual + 0.02:
                    cand.append((q2, idx + [i], m2))
        if not cand:
            break
        cand.sort(key=lambda c: -c[0])
        frontier = cand[:beam]
        if best is None or frontier[0][0] > best[0]:
            best = frontier[0]
    return (best[1], best[2]) if best and best[0] > 0.1 else None


def _decode(enc: Encoder, cond: dict[str, Any]) -> dict[str, Any]:
    """Condition in the predicate's `where` format, with real values."""
    c = cond["column"]
    if cond["op"] != "in":
        return {k: v for k, v in cond.items() if k != "codes"}
    if enc.kinds[c] == "boolean":
        return {"column": c, "op": "in", "values": [bool(v) for v in cond["codes"]]}
    names = [enc.cats[c][int(v)] if int(v) < len(enc.cats[c]) else OTHER for v in cond["codes"]]
    if OTHER in names:  # "everything but the known values"
        rest = [v for v in enc.cats[c] if v not in names]
        return {"column": c, "op": "not_in", "values": rest}
    return {"column": c, "op": "in", "values": names}


def rules(enc: Encoder, X: np.ndarray, y: np.ndarray, max_rules: int = 3, relative: set[str] | None = None,
          derived: set[str] | None = None) -> list[dict[str, Any]]:
    """Up to three rules covering the selection (sequential covering), each checked on held-out rows."""
    rng = np.random.default_rng(11)
    n_sel = int((y == 1).sum())
    holdout = n_sel >= 40
    half = rng.random(len(y)) < 0.5 if holdout else np.ones(len(y), bool)
    A, B = (half, ~half) if holdout else (half, half)
    conds_A = _conditions(enc, X[A], y[A])
    yA, yB = y[A], y[B]
    alive = np.ones(A.sum(), bool)
    out = []
    for _ in range(max_rules):
        found = _search(conds_A, yA, alive)
        if not found:
            break
        idx, mA = found
        alive &= ~mA
        # the same conditions on the other half
        mB = np.ones(B.sum(), bool)
        for i in idx:
            cond = conds_A[i][0]
            j = enc.cols.index(cond["column"])
            x = X[B][:, j]
            mB &= {
                "is_null": lambda: np.isnan(x),
                "in": lambda: np.isin(x, cond.get("codes", [])),
                "gt": lambda: ~np.isnan(x) & (x > cond.get("value", 0)),
                "le": lambda: ~np.isnan(x) & (x <= cond.get("value", 0)),
            }[cond["op"]]()
        cs = float(mB[yB == 1].mean()) if (yB == 1).any() else 0.0
        cr = float(mB[yB == 0].mean()) if (yB == 0).any() else 0.0
        lift = cs / max(cr, 1.0 / max((yB == 0).sum(), 1))
        if cs < 0.1 or lift < (2 if holdout else 4):
            continue
        where = [_decode(enc, conds_A[i][0]) for i in idx]
        for w in where:
            if relative and w["column"] in relative and w["op"] in ("gt", "le"):
                w["relative"] = True  # a threshold on (value - other entities' median) / their spread, not on the value
            if derived and w["column"] in derived:
                w["derived"] = True  # change from the previous reading: not a column a filter can use
        out.append({
            "where": where,
            "applicable": not any(w.get("relative") or w.get("derived") for w in where),
            "sel_share": cs,
            "ref_share": cr,
            "lift": float(lift),
            "checked": "held-out half" if holdout else "in-sample (selection too small to hold out)",
        })
        if alive[yA == 1].mean() < 0.1:
            break
    return out


# ----------------------------------------------------------------------------- reference
_entity_cache: dict[tuple[int, str], str | None] = {}


def _entity(store: Store, t: TableInfo) -> str | None:
    key = (store.generation, t.name)
    if key not in _entity_cache:
        _entity_cache[key] = entity_column(t, store)
    return _entity_cache[key]


def entity_pick(store: Store, t: TableInfo, pred: dict[str, Any]) -> str | None:
    """The entity column when the selection picks some of its values over a time span, else None."""
    ent = _entity(store, t)
    if not ent or not (pred.get("time") or {}).get("start"):
        return None
    return ent if any(w["column"] == ent and w.get("op", "in") == "in" for w in pred.get("where") or []) else None


@dataclass
class Context:
    """Per-time-bin median and spread (IQR) of each numeric column across all entities: the shared context."""
    entity: str
    w: float
    med: pd.DataFrame  # index: bin number; columns: numeric value columns
    iqr: pd.DataFrame  # same shape: interquartile range across entities in the bin
    dmed: pd.DataFrame  # "<column> Δ": median change from the previous reading across entities in the bin

    def relative(self, df: pd.DataFrame) -> pd.DataFrame:
        """Numeric columns as (value - cross-entity median) / cross-entity spread at the same moment."""
        if not len(df):
            return df
        out = df.copy()
        b = np.floor(df["_x"].to_numpy() / self.w).astype(np.int64)
        m, s = self.med.reindex(b), self.iqr.reindex(b)
        for c in self.med.columns:
            if c in out.columns:
                floor = max(float(np.nanmedian(self.iqr[c].to_numpy(dtype=float))), 1e-9) * 0.25  # quiet bins: no ÷0
                spread = np.fmax(s[c].to_numpy(dtype=float), floor)
                x = pd.to_numeric(out[c], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
                out[c] = np.round((x - m[c].to_numpy(dtype=float)) / spread, 4)
        d = self.dmed.reindex(b)
        for c in self.dmed.columns:
            if c in out.columns:
                floor = max(float(np.nanmedian(self.dmed[c].to_numpy(dtype=float))), 1e-9) * 0.25
                x = pd.to_numeric(out[c], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
                out[c] = np.round(x / np.fmax(d[c].to_numpy(dtype=float), floor), 4)
        return out


_ctx_cache: dict[tuple[int, str], Context] = {}


def context(store: Store, t: TableInfo, ent: str) -> Context:
    key = (store.generation, t.name)
    if key not in _ctx_cache:
        cols = [c.name for c in t.columns if c.role == "value" and c.kind == "numeric"]
        w = bin_ms(t)
        agg = store.df(
            f"SELECT CAST(floor(_x / {w!r}) AS BIGINT) AS b, "
            + ", ".join(
                f"median({q(c)}::DOUBLE) AS {q('m_' + c)}, "
                f"quantile_cont({q(c)}::DOUBLE, 0.75) - quantile_cont({q(c)}::DOUBLE, 0.25) AS {q('s_' + c)}"
                for c in cols
            )
            + f" FROM {q(t.name)} GROUP BY 1"
        ).set_index("b")
        med = agg[[f"m_{c}" for c in cols]].set_axis(cols, axis=1)
        iqr = agg[[f"s_{c}" for c in cols]].set_axis(cols, axis=1)
        lagged = ", ".join(
            f"abs({q(c)}::DOUBLE - lag({q(c)}::DOUBLE) OVER (PARTITION BY {q(ent)} ORDER BY _x)) AS {q(c + ' Δ')}" for c in cols
        )
        dmed = store.df(
            f"WITH d AS (SELECT _x, {lagged} FROM {q(t.name)}) SELECT CAST(floor(_x / {w!r}) AS BIGINT) AS b, "
            + ", ".join(f"median({q(c + ' Δ')}) AS {q(c + ' Δ')}" for c in cols)
            + " FROM d GROUP BY 1"
        ).set_index("b")
        _ctx_cache[key] = Context(ent, w, med, iqr, dmed)
    return _ctx_cache[key]


# ----------------------------------------------------------------------------- calibration
def _separation(enc: Encoder, sel: pd.DataFrame, ref: pd.DataFrame, alpha: float,
                folds: int = 3) -> tuple[float, float, float] | None:
    """(AUC, divergence, share above limit) of selected vs. reference rows, cross-fitted, on small samples:
    for calibration. The share catches a short fault inside a long selection, which the averages dilute.

    The divergence is mean score of selected rows minus mean score of reference rows (a Jeffreys
    divergence estimate, in nats). Unlike AUC it does not saturate at 1: a stuck sensor separates far
    more strongly than a weather change, though both reach AUC 1."""
    if len(sel) < MIN_SEL or len(ref) < 20:
        return None
    X = enc.matrix(pd.concat([sel, ref], ignore_index=True))
    y = np.r_[np.ones(len(sel)), np.zeros(len(ref))].astype(int)
    w = np.where(y == 1, 0.5 * len(y) / len(sel), 0.5 * len(y) / len(ref))
    oof = np.zeros(len(y))
    params = _params(len(sel))
    for tr, te in StratifiedKFold(min(folds, len(sel)), shuffle=True, random_state=1).split(X, y):
        oof[te] = _fit(X[tr], y[tr], w[tr], enc.cat_idx, params).predict(X[te], raw_score=True)
    oof = np.clip(oof, -SCORE_CLIP, SCORE_CLIP)
    limit = np.quantile(oof[y == 0], 1 - alpha)
    return float(roc_auc_score(y, oof)), float(oof[y == 1].mean() - oof[y == 0].mean()), float(np.mean(oof[y == 1] > limit))


def placebos(store: Store, t: TableInfo, pred: dict[str, Any], col_sql: str, enc: Encoder,
             exclude: list[dict[str, Any]], alpha: float, adj: Any = lambda df: df) -> list[dict[str, Any]]:
    """The same test on up to PLACEBOS ordinary periods of the selection's length: how separable is any
    such period from its own reference? Earlier periods first (whole days apart for short selections,
    so the time of day matches), later ones when the data starts too soon."""
    tm = pred.get("time") or {}
    if not (tm.get("start") and tm.get("end")):
        return []
    start, end = _ms(tm["start"]), _ms(tm["end"])
    dur = end - start
    shift = np.ceil(dur / DAY_MS) * DAY_MS if dur < DAY_MS else dur
    cands = [-(i + 1) * shift for i in range(PLACEBOS)] + [(i + 1) * shift for i in range(PLACEBOS)]
    sample = f"USING SAMPLE reservoir({PLACEBO_SAMPLE} ROWS) REPEATABLE (5)"
    out: list[dict[str, Any]] = []
    for off in cands:
        s, e = start + off, end + off
        pp = {**pred, "time": {**tm, "start": pd.Timestamp(s, unit="ms").isoformat(), "end": pd.Timestamp(e, unit="ms").isoformat()}}
        if s < t.x_min + dur or e > t.x_max:  # needs room for its own reference before it
            continue
        r = dists.reference(t, pp, "auto", [*exclude, pred])
        sel = adj(store.df(f"SELECT * FROM (SELECT {col_sql} FROM {q(t.name)} WHERE {to_sql(pp)}) {sample}"))
        ref = adj(store.df(f"SELECT * FROM (SELECT {col_sql} FROM {q(t.name)} WHERE {r.cond}) {sample}"))
        a = _separation(enc, sel, ref, alpha)
        if a is not None:
            out.append({"start": s, "end": e, "auc": a[0], "divergence": a[1], "share_above": a[2]})
        if len(out) >= PLACEBOS:
            break
    return out


# ----------------------------------------------------------------------------- main
def classify(
    store: Store,
    pred: dict[str, Any],
    *,
    alpha: float = 0.01,
    ref_len_factor: float = 1.0,
    max_points: int = 6000,
    ref: str = "auto",
    exclude: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    t = store.table(pred["table"])
    tbl = q(t.name)
    cols, left_out = features(store, t, pred)
    if not cols:
        return {"error": "no usable columns for the classifier", "excluded": left_out}
    col_sql = "rowid AS _rid, _x, " + ", ".join(q(c) for c in cols)

    ent = entity_pick(store, t, pred)
    ctx = context(store, t, ent) if ent else None
    derived: list[str] = []
    if ent:  # change from the same device's previous reading
        nums = [c.name for c in t.columns if c.name in cols and c.kind == "numeric"]
        derived = [f"{c} Δ" for c in nums]
        col_sql += "".join(
            f", abs({q(c)}::DOUBLE - lag({q(c)}::DOUBLE) OVER (PARTITION BY {q(ent)} ORDER BY _x)) AS {q(c + ' Δ')}" for c in nums
        )
        cols = cols + derived
    adj = ctx.relative if ctx else (lambda df: df)
    sel = adj(store.df(f"SELECT {col_sql} FROM {tbl} WHERE {to_sql(pred)} ORDER BY _x"))
    n_sel_all = len(sel)
    if n_sel_all < MIN_SEL:
        return {"error": f"too few selected rows for the classifier ({n_sel_all}, need {MIN_SEL})", "excluded": left_out}
    r = dists.reference(t, pred, ref, exclude)
    sample = f"USING SAMPLE reservoir({SAMPLE} ROWS) REPEATABLE (7)"
    ref_df = adj(store.df(f"SELECT * FROM (SELECT {col_sql} FROM {tbl} WHERE {r.cond}) {sample}"))
    note = r.note or ""
    if len(ref_df) < 50 and r.used != "rest":
        r = dists.reference(t, pred, "rest", exclude)
        ref_df = adj(store.df(f"SELECT * FROM (SELECT {col_sql} FROM {tbl} WHERE {r.cond}) {sample}"))
        note = "too few reference rows: compared with the rest"
    if len(ref_df) < 20:
        return {"error": "the reference is empty", "excluded": left_out}
    sel_s = sel.sample(SAMPLE, random_state=0) if n_sel_all > SAMPLE else sel

    train = pd.concat([sel_s, ref_df], ignore_index=True)
    y = np.r_[np.ones(len(sel_s)), np.zeros(len(ref_df))].astype(int)
    enc = Encoder.fit(t, cols, train)
    X = enc.matrix(train)
    n1, n0 = len(sel_s), len(ref_df)
    w = np.where(y == 1, 0.5 * len(y) / n1, 0.5 * len(y) / n0)

    folds = min(FOLDS, n1)
    params = _params(n1)
    oof = np.zeros(len(y))
    shap_sel = np.zeros((n1, len(cols)))
    models = []
    for tr, te in StratifiedKFold(folds, shuffle=True, random_state=0).split(X, y):
        m = _fit(X[tr], y[tr], w[tr], enc.cat_idx, params)
        models.append(m)
        oof[te] = m.predict(X[te], raw_score=True)
        te_sel = te[y[te] == 1]
        if len(te_sel):
            shap_sel[te_sel] = m.predict(X[te_sel], pred_contrib=True)[:, :-1]
    oof = np.clip(oof, -SCORE_CLIP, SCORE_CLIP)

    auc = float(roc_auc_score(y, oof))
    chance = _chance_auc(n1, n0)
    limit = float(np.quantile(oof[y == 0], 1 - alpha))

    # per-row score: out-of-fold for rows the models trained on, the fold average for all others
    oof_by_rid = dict(zip(train["_rid"].to_numpy().tolist(), oof.tolist()))

    def score(df: pd.DataFrame) -> np.ndarray:
        if not len(df):
            return np.zeros(0)
        s = np.mean([m.predict(enc.matrix(df), raw_score=True) for m in models], axis=0)
        known = df["_rid"].map(oof_by_rid)
        s = np.where(known.notna(), known.to_numpy(dtype=float, na_value=0.0), s)
        return np.clip(s, -SCORE_CLIP, SCORE_CLIP)

    tm = pred.get("time")
    base = _without(pred, "time", "value")
    win = f"SELECT {col_sql} FROM {tbl} WHERE {to_sql(base)} AND _x >= ? AND _x < ? ORDER BY _x"
    if tm and tm.get("start") and tm.get("end"):
        start, end = _ms(tm["start"]), _ms(tm["end"])
        length = (end - start) * ref_len_factor
        windows = {"before": adj(store.df(win, [start - length, start])), "selected": sel, "after": adj(store.df(win, [end, end + length]))}
    elif tm and tm.get("start"):
        start = _ms(tm["start"])
        length = min(start - t.x_min, t.x_max - start)
        windows = {"before": adj(store.df(win, [start - length, start])), "selected": sel, "after": sel.iloc[0:0]}
    else:
        windows = {"before": ref_df.sort_values("_x"), "selected": sel, "after": sel.iloc[0:0]}

    out_windows = []
    rng = np.random.default_rng(0)
    for name, df in windows.items():
        if len(df) > 4 * SAMPLE:  # long context: score a sample, enough for the plot and the share
            df = df.iloc[np.sort(rng.choice(len(df), 4 * SAMPLE, replace=False))]
        s = score(df)
        x = df["_x"].to_numpy()
        idx = np.arange(len(x))
        if len(idx) > max_points:
            idx = np.sort(rng.choice(len(x), max_points, replace=False))
        out_windows.append({
            "name": name,
            "n": int(len(df)) if name != "selected" else n_sel_all,
            "x": x[idx].tolist(),
            "score": np.round(s[idx], 3).tolist(),
            "share_above": float(np.mean(s > limit)) if len(s) else None,
            "median_score": float(np.median(s)) if len(s) else None,
        })

    m_shap = shap_sel.mean(axis=0)
    pos = np.clip(m_shap, 0, None)
    contrib = sorted(
        ({"column": c, "logodds": float(m_shap[j]), "factor": float(np.exp(m_shap[j])), "share": float(pos[j] / max(pos.sum(), 1e-9))}
         for j, c in enumerate(cols)),
        key=lambda c: -c["logodds"],
    )
    plac = placebos(store, t, pred, col_sql, enc, exclude or [], alpha, adj)
    # the selection's divergence, measured exactly like the placebos' (same sample size, same folds)
    small = lambda df: df.sample(PLACEBO_SAMPLE, random_state=5) if len(df) > PLACEBO_SAMPLE else df  # noqa: E731
    own = _separation(enc, small(sel_s), small(ref_df), alpha) if plac else None
    divergence = own[1] if own else float(oof[y == 1].mean() - oof[y == 0].mean())
    share = own[2] if own else float(np.mean(oof[y == 1] > limit))
    typical = max((p["divergence"] for p in plac), default=None)
    typical_share = max((p["share_above"] for p in plac), default=None)
    # how far beyond ordinary periods, by the average (divergence) or by a burst of rows (share above the limit);
    # only 3 periods, so their max understates the tail: 2x to count at all, 3x to count as clear
    ratio = max(divergence / max(typical, 0.05), share / max(typical_share, 2 * alpha) if share >= 5 * alpha else 0.0) \
        if typical is not None and typical_share is not None else None
    if auc <= max(chance, 0.55):
        verdict = "no different from normal"
    elif ratio is not None and ratio <= 2.0:
        verdict = "within normal variation"  # different from its reference, but no more than ordinary periods are
    elif auc >= 0.75 and (ratio is None or ratio >= 3.0):
        verdict = "clearly different"
    else:
        verdict = "slightly different"
    return {
        "table": t.name,
        "features": cols,
        "excluded": left_out,
        "n_sel": n_sel_all,
        "n_sel_used": int(n1),
        "n_ref": int(n0),
        "auc": auc,
        "chance_auc": chance,
        "verdict": verdict,
        "placebos": plac,
        "divergence": divergence,
        "typical_divergence": typical,
        "share_above": share,
        "typical_share_above": typical_share,
        "alpha": alpha,
        "limit": limit,
        "median_sel_score": float(np.median(oof[y == 1])),
        "windows": out_windows,
        "contributions": contrib,
        "rules": rules(enc, X, y, relative=set(ctx.med.columns) if ctx else set(), derived=set(derived)) if verdict in ("clearly different", "slightly different") else [],
        # numeric columns are relative to the other entities at the same moment (see Context)
        "relative_to": ent,
        "note": note,
        **_ref_head(r),
    }
