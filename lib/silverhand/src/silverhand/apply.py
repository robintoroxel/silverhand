"""Declarative countermeasures, interpreted against a pandas DataFrame.

Order of application is deterministic: row removals first (quarantine, drop,
dedupe), then value fixes (set_null, clip, impute, scale, map_values), then
soft flags. Within a phase countermeasures run in (anomaly created_at,
countermeasure_id) order.

Idempotency: every row a value fix or flag touches gets the countermeasure id
appended to ``_sh_applied``. A second ``apply`` on the output skips rows that
already carry the id, so e.g. ``scale`` never divides twice. Row removals are
idempotent by nature (matching rows are gone, or unique after dedupe).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd

from .predicate import mask

APPLIED_COL = "_sh_applied"
FLAGS_COL = "_sh_flags"

PHASE = {
    "quarantine": 0,
    "drop": 0,
    "dedupe": 1,
    "set_null": 2,
    "clip": 2,
    "impute": 2,
    "scale": 2,
    "map_values": 2,
    "flag": 3,
}
KINDS = tuple(PHASE)


@dataclass
class Countermeasure:
    countermeasure_id: str
    anomaly_id: str
    kind: str
    params: dict[str, Any]
    predicate: dict[str, Any]
    version: int = 1
    sort_key: str = ""


@dataclass
class ReportEntry:
    anomaly_id: str
    countermeasure_id: str
    version: int
    kind: str
    rows_touched: int


@dataclass
class Report:
    table: str
    rows_in: int
    rows_out: int = 0
    entries: list[ReportEntry] = field(default_factory=list)
    quarantined: pd.DataFrame | None = None

    def total_touched(self) -> int:
        return sum(e.rows_touched for e in self.entries)

    def __str__(self) -> str:
        lines = [f"silverhand report for {self.table}: {self.rows_in} rows in, {self.rows_out} out"]
        for e in self.entries:
            lines.append(f"  {e.anomaly_id} {e.kind:<10} v{e.version}: {e.rows_touched} rows")
        return "\n".join(lines)


def _contains_token(series: pd.Series, token: str) -> np.ndarray:
    s = series.fillna("").astype(str)
    return np.asarray(("," + s + ",").str.contains("," + token + ",", regex=False), dtype=bool)


def _append_token(df: pd.DataFrame, col: str, rows: np.ndarray, token: str) -> None:
    cur = df.loc[rows, col].fillna("").astype(str)
    df.loc[rows, col] = np.where(cur == "", token, cur + "," + token)


def _columns(params: dict[str, Any]) -> list[str]:
    cols = params.get("columns")
    if cols is None and params.get("column"):
        cols = [params["column"]]
    if not cols:
        raise ValueError("countermeasure needs 'columns' (or 'column')")
    return list(cols)


def _assign(df: pd.DataFrame, col: str, rows: np.ndarray, values: Any) -> None:
    """Assign while keeping nullable dtypes sane (ints become floats on NULL)."""
    if pd.api.types.is_integer_dtype(df[col]) and not pd.api.types.is_extension_array_dtype(df[col]):
        df[col] = df[col].astype("Int64") if np.all(pd.notna(values)) else df[col].astype("float64")
    if isinstance(values, (pd.Series, np.ndarray)) and pd.api.types.is_integer_dtype(df[col].dtype):
        values = np.round(np.asarray(values, dtype="float64"))
    df.loc[rows, col] = values


def apply_countermeasures(
    df: pd.DataFrame, table: str, countermeasures: list[Countermeasure]
) -> tuple[pd.DataFrame, Report]:
    report = Report(table=table, rows_in=len(df))
    df = df.reset_index(drop=True).copy()
    if not countermeasures:
        report.rows_out = len(df)
        return df, report

    if APPLIED_COL not in df.columns:
        df[APPLIED_COL] = ""
    if any(c.kind == "flag" for c in countermeasures) and FLAGS_COL not in df.columns:
        df[FLAGS_COL] = ""

    quarantined: list[pd.DataFrame] = []
    ordered = sorted(countermeasures, key=lambda c: (PHASE.get(c.kind, 9), c.sort_key, c.countermeasure_id))

    for cm in ordered:
        if cm.kind not in PHASE:
            raise ValueError(f"unknown countermeasure kind {cm.kind!r}")
        p = cm.params or {}
        m = mask(df, cm.predicate)

        if cm.kind in ("quarantine", "drop"):
            touched = int(m.sum())
            if cm.kind == "quarantine" and touched:
                q = df.loc[m].copy()
                q["_sh_anomaly_id"] = cm.anomaly_id
                quarantined.append(q)
            df = df.loc[~m].reset_index(drop=True)

        elif cm.kind == "dedupe":
            keys = p.get("keys") or [c for c in df.columns if not c.startswith("_sh_")]
            sub = df.loc[m]
            dup_idx = sub.index[sub.duplicated(subset=keys, keep="first")]
            touched = len(dup_idx)
            df = df.drop(index=dup_idx).reset_index(drop=True)

        else:
            rows = m & ~_contains_token(df[APPLIED_COL], cm.countermeasure_id)
            touched = int(rows.sum())
            if touched:
                if cm.kind == "set_null":
                    for col in _columns(p):
                        if pd.api.types.is_integer_dtype(df[col]) and not pd.api.types.is_extension_array_dtype(df[col]):
                            df[col] = df[col].astype("Int64")
                        df.loc[rows, col] = None
                elif cm.kind == "clip":
                    for col in _columns(p):
                        _assign(df, col, rows, df.loc[rows, col].clip(lower=p.get("lo"), upper=p.get("hi")))
                elif cm.kind == "impute":
                    for col in _columns(p):
                        only_null = p.get("only_null", False)
                        r = rows & df[col].isna().to_numpy() if only_null else rows
                        _assign(df, col, r, p["value"])
                elif cm.kind == "scale":
                    factor = float(p.get("factor", 1.0))
                    offset = float(p.get("offset", 0.0))
                    for col in _columns(p):
                        _assign(df, col, rows, df.loc[rows, col].astype("float64") * factor + offset)
                elif cm.kind == "map_values":
                    col = p["column"]
                    mapping = p["mapping"]
                    df.loc[rows, col] = df.loc[rows, col].map(lambda x: mapping.get(x, x) if isinstance(x, str) else x)
                elif cm.kind == "flag":
                    _append_token(df, FLAGS_COL, rows, str(p.get("flag", cm.anomaly_id)))
                _append_token(df, APPLIED_COL, rows, cm.countermeasure_id)

        report.entries.append(
            ReportEntry(cm.anomaly_id, cm.countermeasure_id, cm.version, cm.kind, int(touched))
        )

    if quarantined:
        report.quarantined = pd.concat(quarantined, ignore_index=True)
    report.rows_out = len(df)
    return df, report
