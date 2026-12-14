"""Shared pieces of the dataset generators: ground truth, local-time rhythms, and the writer.

Every dataset writes the same layout into its own directory:

    raw/<table>.parquet     the incoming feed, anomalies included (ETL input)
    silver/<table>.parquet  initial silver = raw (as if no countermeasure were deployed)
    clean/<table>.parquet   the same data without anomalies (test oracle)
    truth.json              planted anomalies and decoys, with predicates and fixes
    meta.json               per-table x column, keys, column roles, catalog location; the reporting time zone
    dataset.json            title, description, size and the test families that dominate (for the picker)

The control schema (control.sqlite) and scan results (scan.json) in the same directory belong to the
person working on the dataset: regenerating the data leaves them alone.
"""

from __future__ import annotations

import json
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq


@dataclass
class Truth:
    anomalies: list[dict[str, Any]] = field(default_factory=list)
    decoys: list[dict[str, Any]] = field(default_factory=list)

    def add(self, id: str, type: str, table: str, columns: list[str], predicate: dict[str, Any], description: str,
            countermeasure: dict[str, Any] | None, detectors: list[str], expect_top: str | None = None, rows: int = 0) -> None:
        self.anomalies.append(dict(id=id, type=type, table=table, columns=columns, predicate={"table": table, **predicate},
                                   description=description, countermeasure=countermeasure, detectors=detectors,
                                   expect_top=expect_top, rows_affected=int(rows)))

    def decoy(self, id: str, table: str, columns: list[str], predicate: dict[str, Any], description: str) -> None:
        self.decoys.append(dict(id=id, type="legit_event", table=table, columns=columns,
                                predicate={"table": table, **predicate}, description=description))


def window(col: str, start: Any, end: Any | None) -> dict[str, Any]:
    iso = lambda t: None if t is None else pd.Timestamp(t).isoformat()  # noqa: E731
    return {"column": col, "start": iso(start), "end": iso(end)}


def span_of(ts: pd.Series | np.ndarray, pad: str = "1min") -> tuple[pd.Timestamp, pd.Timestamp]:
    """The [first, last + pad) window of the rows an anomaly touched (UTC naive)."""
    t = pd.DatetimeIndex(ts)
    return t.min().floor(pad), t.max().floor(pad) + pd.Timedelta(pad)


def to_utc(local: pd.DatetimeIndex | np.ndarray, tz: str) -> np.ndarray:
    """Local wall-clock times (naive) → UTC (naive, datetime64[us]). People live by the local clock: rhythms are
    drawn in local time, so the reporting time zone sees the same day across a DST change. Times in the
    skipped spring hour move an hour later (not onto the hour itself); the repeated autumn hour is read as the first one."""
    ix = pd.DatetimeIndex(local)
    utc = ix.tz_localize(tz, ambiguous=np.ones(len(ix), bool), nonexistent=pd.Timedelta(hours=1)).tz_convert("UTC").tz_localize(None)
    return utc.as_unit("us").to_numpy()


def poisson_times(rng: np.random.Generator, start: pd.Timestamp, end: pd.Timestamp, rate: Callable[[pd.DatetimeIndex], np.ndarray],
                  step: str = "5min", unit_ms: int = 1) -> pd.DatetimeIndex:
    """Event times on [start, end) (local, naive): `rate(t)` is the expected events per `step` starting at t.
    Times are spread uniformly inside each step, rounded to `unit_ms` (1000: whole seconds)."""
    grid = pd.date_range(start, end, freq=step, inclusive="left")
    lam = np.maximum(rate(grid), 0)
    k = rng.poisson(lam)
    n = int(k.sum())
    base = np.repeat(grid.as_unit("ms").asi8, k)
    step_ms = int(pd.Timedelta(step) / pd.Timedelta(milliseconds=1))
    off = rng.integers(0, step_ms, n)
    off -= off % unit_ms
    return pd.DatetimeIndex(np.sort(base + off).astype("datetime64[ms]"))


def hour_curve(h: np.ndarray, peaks: list[tuple[float, float, float]], floor: float) -> np.ndarray:
    """floor + Σ height·exp(−((h − at) / width)²): a day's rhythm from a few bumps (h: fractional hour)."""
    out = np.full(len(h), floor, float)
    for at, width, height in peaks:
        out += height * np.exp(-(((h - at) / width) ** 2))
    return out


def frac_hour(t: pd.DatetimeIndex) -> np.ndarray:
    return t.hour.to_numpy() + t.minute.to_numpy() / 60


def in_window(t: pd.Series | pd.DatetimeIndex | np.ndarray, a: Any, b: Any | None = None) -> np.ndarray:
    t = pd.DatetimeIndex(np.asarray(t))
    m = np.asarray(t >= pd.Timestamp(a))
    if b is not None:
        m &= np.asarray(t < pd.Timestamp(b))
    return m


# ------------------------------------------------------------------ writing
Chunks = Callable[[], Iterable[tuple[pd.DataFrame, pd.DataFrame]]]


def _write_chunks(paths: list[Path], chunks: Iterable[tuple[pd.DataFrame, pd.DataFrame]]) -> int:
    """Streams (raw, clean) chunks into raw, silver (= raw) and clean Parquet files; returns raw rows."""
    raw_p, silver_p, clean_p = paths
    writers: dict[str, pq.ParquetWriter] = {}
    n = 0
    try:
        for raw, clean in chunks:
            for key, df, p in (("raw", raw, raw_p), ("clean", clean, clean_p)):
                tab = pa.Table.from_pandas(df, preserve_index=False)
                if key not in writers:
                    writers[key] = pq.ParquetWriter(p, tab.schema)
                writers[key].write_table(tab.cast(writers[key].schema))
            n += len(raw)
    finally:
        for w in writers.values():
            w.close()
    shutil.copyfile(raw_p, silver_p)
    return n


def prepare_dirs(out: Path) -> None:
    """Empty raw/, silver/ and clean/ (control.sqlite and scan.json stay)."""
    out.mkdir(parents=True, exist_ok=True)
    for sub in ("raw", "silver", "clean"):
        d = out / sub
        if d.exists():
            shutil.rmtree(d)
        d.mkdir(parents=True)


class TableWriter:
    """Streams one table's (raw, clean) chunks into raw/, silver/ (= raw) and clean/ as they are made."""

    def __init__(self, out: Path, name: str):
        self.paths = {k: out / k / f"{name}.parquet" for k in ("raw", "silver", "clean")}
        self.w: dict[str, pq.ParquetWriter] = {}
        self.rows = 0

    def write(self, raw: pd.DataFrame, clean: pd.DataFrame) -> None:
        for key, df in (("raw", raw), ("silver", raw), ("clean", clean)):
            tab = pa.Table.from_pandas(df, preserve_index=False)
            if key not in self.w:
                self.w[key] = pq.ParquetWriter(self.paths[key], tab.schema)
            self.w[key].write_table(tab.cast(self.w[key].schema))
        self.rows += len(raw)

    def close(self) -> int:
        for w in self.w.values():
            w.close()
        return self.rows


def write_dataset(out: Path, *, tables: dict[str, tuple[pd.DataFrame, pd.DataFrame] | Chunks | int], meta: dict[str, dict[str, Any]],
                  tz: str, truth: Truth, info: dict[str, Any], seed: int, start: pd.Timestamp, end: pd.Timestamp,
                  prepared: bool = False) -> dict[str, int]:
    """Writes one dataset into `out` (its tables in `meta`'s order). A table is (raw, clean) frames, a callable
    yielding (raw, clean) chunks for tables too big to hold twice in memory, or the row count of a table already
    written with TableWriter (then `prepared`: prepare_dirs was called first)."""
    if not prepared:
        prepare_dirs(out)
    rows: dict[str, int] = {}
    for name in meta:
        t = tables[name]
        paths = [out / sub / f"{name}.parquet" for sub in ("raw", "silver", "clean")]
        if isinstance(t, int):
            rows[name] = t
        elif callable(t):
            rows[name] = _write_chunks(paths, t())
        else:
            raw, clean = t
            raw.to_parquet(paths[0], index=False)
            raw.to_parquet(paths[1], index=False)
            clean.to_parquet(paths[2], index=False)
            rows[name] = len(raw)
    truth.anomalies.sort(key=lambda a: a["id"])
    (out / "truth.json").write_text(json.dumps({"seed": seed, "range": {"start": start.isoformat(), "end": end.isoformat()},
                                                "anomalies": truth.anomalies, "decoys": truth.decoys}, indent=2, default=str))
    (out / "meta.json").write_text(json.dumps({"reporting_tz": tz, "tables": meta}, indent=2))
    total = sum(rows.values())
    (out / "dataset.json").write_text(json.dumps({**info, "rows": total, "tables": len(meta), "tz": tz,
                                                  "anomalies": len(truth.anomalies), "decoys": len(truth.decoys)}, indent=2))
    return {**rows, "anomalies": len(truth.anomalies)}
