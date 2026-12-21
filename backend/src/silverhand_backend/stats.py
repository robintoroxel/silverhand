"""Selection analytics: contrast pivot table and PCA monitoring (T² / Q)."""

from __future__ import annotations

import copy
from typing import Any

import numpy as np
import pandas as pd
from scipy import stats as sps
from silverhand.predicate import to_sql, to_ts

from . import dists
from .store import Store, TableInfo, q

NONSEL_SAMPLE = 200_000
EPS = 1e-9
REF_SAMPLE = 20_000
PSI_WEIGHT = 10.0  # PSI 0.25 ("significant shift" by convention) scores like a robust z of 2.5


def _num(v: Any) -> float | None:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if np.isfinite(f) else None


def _without(pred: dict[str, Any], *keys: str) -> dict[str, Any]:
    p = copy.deepcopy(pred)
    for k in keys:
        p.pop(k, None)
    return p


def _ms(v: Any) -> float:
    return to_ts(v).value / 1e6


# ------------------------------------------------------------------ contrast
def _numeric_row(name: str, a: pd.Series, b: pd.Series) -> dict[str, Any]:
    an, bn = a.dropna().astype("float64"), b.dropna().astype("float64")
    null_a = 1 - len(an) / max(len(a), 1)
    null_b = 1 - len(bn) / max(len(b), 1)
    row: dict[str, Any] = {
        "column": name,
        "kind": "numeric",
        "null_sel": null_a,
        "null_non": null_b,
        "distinct_sel": int(an.nunique()),
        "distinct_non": int(bn.nunique()),
    }
    if len(an) == 0 or len(bn) == 0:
        row.update(median_sel=_num(an.median()) if len(an) else None, median_non=_num(bn.median()) if len(bn) else None,
                   delta=None, robust_z=None, iqr_ratio=None)
    else:
        ma, mb = float(an.median()), float(bn.median())
        mad = float(np.median(np.abs(bn - mb))) * 1.4826
        scale = mad if mad > EPS else float(bn.std() or 0) or 1.0
        iqr_a = float(an.quantile(0.75) - an.quantile(0.25))
        iqr_b = float(bn.quantile(0.75) - bn.quantile(0.25))
        row.update(
            median_sel=ma, median_non=mb, delta=ma - mb, robust_z=(ma - mb) / scale,
            iqr_ratio=(iqr_a + 1e-6 * scale) / (iqr_b + 1e-6 * scale),
            p95_sel=_num(an.quantile(0.95)), p95_non=_num(bn.quantile(0.95)),
        )
    z = abs(row["robust_z"] or 0)
    p = max(null_b, 0.0)
    null_score = abs(null_a - null_b) / np.sqrt(p * (1 - p) + 1e-3)
    spread = abs(np.log2(row["iqr_ratio"])) if row.get("iqr_ratio") else 0.0
    row["score"] = float(max(z, null_score, spread))
    row["driver"] = "median" if row["score"] == z else ("nulls" if row["score"] == null_score else "spread")
    return row


def _categorical_row(name: str, a: pd.Series, b: pd.Series) -> dict[str, Any]:
    sa = a.astype("string").value_counts(normalize=True, dropna=True)
    sb = b.astype("string").value_counts(normalize=True, dropna=True)
    cats = sa.index.union(sb.index)
    sa, sb = sa.reindex(cats, fill_value=0.0), sb.reindex(cats, fill_value=0.0)
    d = (sa - sb).sort_values(key=np.abs, ascending=False)
    changes = [
        {"value": str(k), "share_sel": float(sa[k]), "share_non": float(sb[k])} for k in d.index[:4]
    ]
    null_a = float(a.isna().mean()) if len(a) else 0.0
    null_b = float(b.isna().mean()) if len(b) else 0.0
    top = d.index[0] if len(d) else None
    score = 0.0
    if top is not None:
        p = float(sb[top])
        score = abs(float(d.iloc[0])) / np.sqrt(p * (1 - p) + 2e-3)
    new_mask = (sa > 0) & (sb == 0)
    new_cats = int(new_mask.sum())
    new_share = float(sa[new_mask].sum())
    score = max(score, new_share / np.sqrt(2e-3))  # categories never seen outside the selection
    null_score = abs(null_a - null_b) / np.sqrt(null_b * (1 - null_b) + 1e-3)
    return {
        "column": name,
        "kind": "categorical",
        "null_sel": null_a,
        "null_non": null_b,
        "distinct_sel": int(a.nunique()),
        "distinct_non": int(b.nunique()),
        "changes": changes,
        "tvd": float(0.5 * np.abs(sa - sb).sum()),
        "new_categories": new_cats,
        "new_share": new_share,
        "score": float(max(score, null_score)),
        "driver": "share" if score >= null_score else "nulls",
    }


def _sample_clause(n: int) -> str:
    return f"USING SAMPLE reservoir({NONSEL_SAMPLE} ROWS) REPEATABLE (7)" if n > NONSEL_SAMPLE else ""


def _ref_head(r: dists.Reference) -> dict[str, Any]:
    return {"ref": r.used, "ref_label": r.label, "ref_note": r.note, "ref_windows": [list(w) for w in r.windows]}


def contrast(store: Store, pred: dict[str, Any], pivot: str | None = None, ref: str = "auto",
             exclude: list[dict[str, Any]] | None = None, ref_win: tuple[float, float] | None = None) -> dict[str, Any]:
    t = store.table(pred["table"])
    cols = [c for c in t.columns if c.role != "x" and c.kind in ("numeric", "categorical", "boolean")]
    names = [c.name for c in cols if c.role == "value"]
    cond = to_sql(pred)
    r = dists.reference(t, pred, ref, exclude, ref_win)
    ref_cond = r.cond
    sel_list = ", ".join(q(n) for n in names) + ", _x"
    cur = store.cursor()
    n_sel = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE {cond}").fetchone()[0]
    n_non = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE {ref_cond}").fetchone()[0]
    head = {"table": t.name, "n_sel": int(n_sel), "n_non": int(n_non), **_ref_head(r), "ref_counts": _window_counts(store, t, r)}
    if n_sel == 0 or n_non == 0:
        note = r.note or ("" if n_sel == 0 else "the reference is empty")
        return {**head, "ref_note": note or None, "rows": [], "pivot": None}
    sel = store.df(f"SELECT {sel_list} FROM {q(t.name)} WHERE {cond} {_sample_clause(n_sel)}")
    non = store.df(f"SELECT * FROM (SELECT {sel_list} FROM {q(t.name)} WHERE {ref_cond}) {_sample_clause(n_non)}")

    rng = np.random.default_rng(7)
    # parts of the reference (its windows, or time quartiles) to measure its own variation
    rx = non["_x"].to_numpy()
    if len(r.windows) >= 2:
        groups = np.full(len(rx), -1)
        for gi, (ws, we) in enumerate(r.windows):
            groups[(rx >= ws) & (rx < we)] = gi
    elif len(rx) >= 20:
        groups = np.digitize(rx, np.quantile(rx, [0.25, 0.5, 0.75]))
    else:
        groups = None
    rows = []
    for c in cols:
        if c.name not in names:
            continue
        if c.kind in ("categorical", "boolean"):  # booleans compare shares; an IQR of 0/1 is meaningless
            row = _categorical_row(c.name, sel[c.name], non[c.name])
            row["dist"], raw, adj = dists.categorical_dist(sel[c.name], non[c.name], groups)
        else:
            row = _numeric_row(c.name, sel[c.name], non[c.name])
            row["dist"], raw, adj = dists.numeric_dist(c, sel[c.name], non[c.name], rng, groups)
        row["kind"] = c.kind
        row["psi"], row["psi_adj"] = raw, adj
        if PSI_WEIGHT * adj > row["score"]:
            row["score"], row["driver"] = float(PSI_WEIGHT * adj), "distribution"
        rows.append(row)

    rows.extend(_row_level(store, t, pred, n_sel))
    rows.sort(key=lambda r: -(r.get("score") or 0))

    piv = None
    if pivot:
        piv = _pivot(sel, non, pivot, [r["column"] for r in rows if not r["column"].startswith("(")][:6], t)
    return {**head, "rows": rows, "pivot": piv}


def _window_counts(store: Store, t: TableInfo, r: dists.Reference) -> list[int]:
    """Rows of the reference in each of its windows, in their order ([] without windows)."""
    if not r.windows:
        return []
    case = " ".join(f"WHEN _x >= {float(a)!r} AND _x < {float(b)!r} THEN {i}" for i, (a, b) in enumerate(r.windows))
    got = dict(store.cursor().execute(f"SELECT CASE {case} END w, count(*) FROM {q(t.name)} WHERE {r.cond} GROUP BY w").fetchall())
    return [int(got.get(i, 0)) for i in range(len(r.windows))]


def _row_level(store: Store, t: TableInfo, pred: dict[str, Any], n_sel: int) -> list[dict[str, Any]]:
    """Pseudo-rows: row rate per hour and duplicate-key share."""
    out = []
    tm = pred.get("time")
    cur = store.cursor()
    if tm:
        start = _ms(tm["start"]) if tm.get("start") else t.x_min
        end = _ms(tm["end"]) if tm.get("end") else t.x_max + 1
        base = _without(pred, "time", "value")
        n_in = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE {to_sql(base)} AND _x >= ? AND _x < ?", [start, end]).fetchone()[0]
        n_all = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE {to_sql(base)}").fetchone()[0]
        span = max(t.x_max - t.x_min, 1.0)
        dur_in = max(end - start, 1.0)
        dur_out = max(span - dur_in, 1.0)
        r_in = n_in / dur_in * 3.6e6
        r_out = (n_all - n_in) / dur_out * 3.6e6
        ratio = (r_in + 1e-3) / (r_out + 1e-3)
        out.append({
            "column": "(row rate / h)", "kind": "rows", "median_sel": r_in, "median_non": r_out,
            "delta": r_in - r_out, "robust_z": None, "iqr_ratio": None, "ratio": ratio,
            "score": float(abs(np.log2(ratio)) * 1.5), "driver": "row rate",
        })
    if t.key:
        keys = ", ".join(q(k) for k in t.key)
        cond = to_sql(pred)
        d_sel = cur.execute(
            f"SELECT count(*) - count(DISTINCT ({keys})) FROM {q(t.name)} WHERE {cond}").fetchone()[0]
        d_non = cur.execute(
            f"SELECT count(*) - count(DISTINCT ({keys})) FROM {q(t.name)} WHERE NOT ({cond})").fetchone()[0]
        n_non = max(t.rows - n_sel, 1)
        s_sel, s_non = d_sel / max(n_sel, 1), d_non / n_non
        out.append({
            "column": "(duplicate keys)", "kind": "rows", "median_sel": s_sel, "median_non": s_non,
            "delta": s_sel - s_non, "robust_z": None, "iqr_ratio": None,
            "score": float(abs(s_sel - s_non) / np.sqrt(s_non * (1 - s_non) + 1e-3)), "driver": "duplicates",
        })
    return out


def _pivot(sel: pd.DataFrame, non: pd.DataFrame, by: str, columns: list[str], t: TableInfo) -> dict[str, Any]:
    groups = sel[by].astype("string").value_counts().index[:12].tolist()
    cells = []
    for g in groups:
        a = sel[sel[by].astype("string") == g]
        b = non[non[by].astype("string") == g]
        row = {"group": g, "n_sel": int(len(a)), "share_sel": len(a) / max(len(sel), 1),
               "share_non": len(b) / max(len(non), 1), "cells": {}}
        for c in columns:
            if c == by or c not in sel.columns:
                continue
            kind = t.col(c).kind
            if kind in ("categorical", "boolean"):
                r = _categorical_row(c, a[c], b[c])
                top = r["changes"][0] if r["changes"] else None
                row["cells"][c] = {"score": r["score"], "label": f"{top['value']}: {top['share_non']:.0%}→{top['share_sel']:.0%}" if top else ""}
            else:
                r = _numeric_row(c, a[c], b[c])
                z = r.get("robust_z")
                row["cells"][c] = {"score": r["score"], "label": f"z={z:+.1f}" if z is not None else "–"}
        cells.append(row)
    return {"by": by, "columns": [c for c in columns if c != by], "groups": cells}


# ----------------------------------------------------------------------- PCA
def _signed_log(x: np.ndarray) -> np.ndarray:
    return np.sign(x) * np.log1p(np.abs(x))


def _jackson_mudholkar(resid_eig: np.ndarray, alpha: float) -> float:
    th1, th2, th3 = (float(np.sum(resid_eig**i)) for i in (1, 2, 3))
    if th1 <= EPS or th2 <= EPS:
        return float("nan")
    h0 = 1 - 2 * th1 * th3 / (3 * th2**2)
    if abs(h0) < 1e-6:
        h0 = 1e-6
    ca = sps.norm.ppf(1 - alpha)
    inner = ca * np.sqrt(2 * th2 * h0**2) / th1 + 1 + th2 * h0 * (h0 - 1) / th1**2
    return float(th1 * max(inner, EPS) ** (1 / h0))


def pca(
    store: Store,
    pred: dict[str, Any],
    *,
    ref_min_rows: int = 500,
    var_target: float = 0.9,
    alpha: float = 0.01,
    ref_len_factor: float = 1.0,
    max_points: int = 6000,
    ref: str = "auto",
    exclude: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    t = store.table(pred["table"])
    feats = [c.name for c in t.columns if c.role == "value" and c.kind == "numeric"]
    logs = {c.name for c in t.columns if c.log}
    cur = store.cursor()
    tbl = q(t.name)
    col_sql = ", ".join(f"{q(f)}::DOUBLE AS {q(f)}" for f in feats) + ", _x"

    tm = pred.get("time")
    base = _without(pred, "time", "value")
    sel = store.df(f"SELECT {col_sql} FROM {tbl} WHERE {to_sql(pred)} ORDER BY _x")
    # the model is fitted on the same reference as the contrast table
    r = dists.reference(t, pred, ref, exclude)
    sample = f"USING SAMPLE reservoir({REF_SAMPLE} ROWS) REPEATABLE (7)"
    ref_df = store.df(f"SELECT * FROM (SELECT {col_sql} FROM {tbl} WHERE {r.cond}) {sample} ORDER BY _x")
    ref_note = r.note or ""
    if len(ref_df) < max(len(feats) + 2, 20) and r.used != "rest":
        r = dists.reference(t, pred, "rest", exclude)
        ref_df = store.df(f"SELECT * FROM (SELECT {col_sql} FROM {tbl} WHERE {r.cond}) {sample} ORDER BY _x")
        ref_note = "too few reference rows: fitted on the rest"
    # before / after: context shown in the plot, each as long as the selection × ref_len_factor
    if tm and tm.get("start") and tm.get("end"):
        start, end = _ms(tm["start"]), _ms(tm["end"])
        length = (end - start) * ref_len_factor
        win = f"SELECT {col_sql} FROM {tbl} WHERE {to_sql(base)} AND _x >= ? AND _x < ? ORDER BY _x"
        windows = {"before": store.df(win, [start - length, start]), "selected": sel, "after": store.df(win, [end, end + length])}
    elif tm and tm.get("start"):
        start = _ms(tm["start"])
        length = min(start - t.x_min, (t.x_max - start))
        win = f"SELECT {col_sql} FROM {tbl} WHERE {to_sql(base)} AND _x >= ? AND _x < ? ORDER BY _x"
        windows = {"before": store.df(win, [start - length, start]), "selected": sel, "after": sel.iloc[0:0]}
    else:
        windows = {"before": ref_df, "selected": sel, "after": sel.iloc[0:0]}
    ref = ref_df

    # preprocessing fitted on the reference window
    X_ref = ref[feats].to_numpy(dtype=np.float64, copy=True)
    for j, f in enumerate(feats):
        if f in logs:
            X_ref[:, j] = _signed_log(X_ref[:, j])
    med = np.nanmedian(X_ref, axis=0) if len(X_ref) else np.zeros(len(feats))
    X_ref = np.where(np.isnan(X_ref), med, X_ref)
    mu = X_ref.mean(axis=0)
    sd = X_ref.std(axis=0, ddof=1) if len(X_ref) > 1 else np.ones(len(feats))
    keep = np.isfinite(sd) & (sd > 1e-9) & np.isfinite(med)
    feats_k = [f for f, k in zip(feats, keep) if k]
    if len(feats_k) < 2 or len(X_ref) < len(feats_k) + 2:
        return {"error": "not enough numeric columns or reference rows for PCA", "n_ref": int(len(X_ref)), "features": feats_k}
    mu, sd, med_k = mu[keep], sd[keep], med[keep]
    Z = (X_ref[:, keep] - mu) / sd
    n, p = Z.shape
    _, s, vt = np.linalg.svd(Z, full_matrices=False)
    eig = s**2 / (n - 1)
    cum = np.cumsum(eig) / eig.sum()
    k = int(np.searchsorted(cum, var_target) + 1)
    k = max(1, min(k, p - 1))
    P = vt[:k].T
    lam = eig[:k]

    t2_lim = k * (n - 1) * (n + 1) / (n * (n - k)) * sps.f.ppf(1 - alpha, k, n - k)
    q_lim = _jackson_mudholkar(eig[k:], alpha)

    def score(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        X = df[feats_k].to_numpy(dtype=np.float64, copy=True)
        for j, f in enumerate(feats_k):
            if f in logs:
                X[:, j] = _signed_log(X[:, j])
        imputed = np.isnan(X).any(axis=1)
        X = np.where(np.isnan(X), med_k, X)
        Zw = (X - mu) / sd
        T = Zw @ P
        t2 = np.sum(T**2 / lam, axis=1)
        R = Zw - T @ P.T
        qv = np.sum(R**2, axis=1)
        t2c = Zw * ((T / lam) @ P.T)
        return t2, qv, R**2, t2c, imputed

    out_windows = []
    contrib = None
    for name, df in windows.items():
        if len(df) == 0:
            out_windows.append({"name": name, "n": 0, "x": [], "t2": [], "q": [], "share_t2": None, "share_q": None})
            continue
        t2, qv, r2, t2c, imputed = score(df)
        x = df["_x"].to_numpy()
        idx = np.arange(len(x))
        if len(idx) > max_points:
            idx = np.sort(np.random.default_rng(0).choice(len(x), max_points, replace=False))
        out_windows.append({
            "name": name,
            "n": int(len(df)),
            "x": x[idx].tolist(),
            "t2": np.round(t2[idx], 4).tolist(),
            "q": np.round(qv[idx], 4).tolist(),
            "share_t2": float(np.mean(t2 > t2_lim)),
            "share_q": float(np.mean(qv > q_lim)) if np.isfinite(q_lim) else None,
            "imputed_share": float(imputed.mean()),
            "median_t2": float(np.median(t2)),
            "median_q": float(np.median(qv)),
        })
        if name == "selected":
            qc = r2.mean(axis=0)
            tc = t2c.mean(axis=0)
            contrib = [
                {"column": f, "q": float(qc[j]), "q_share": float(qc[j] / max(qc.sum(), EPS)),
                 "t2": float(tc[j]), "t2_share": float(tc[j] / max(np.abs(tc).sum(), EPS))}
                for j, f in enumerate(feats_k)
            ]
            contrib.sort(key=lambda c: -c["q"])

    return {
        "table": t.name,
        "features": feats_k,
        "log_features": [f for f in feats_k if f in logs],
        "k": k,
        "explained": float(cum[k - 1]),
        "eigenvalues": eig.tolist(),
        "n_ref": int(n),
        "alpha": alpha,
        "t2_limit": float(t2_lim),
        "q_limit": float(q_lim),
        "windows": out_windows,
        "contributions": contrib or [],
        "note": ref_note,
        **_ref_head(r),
    }
