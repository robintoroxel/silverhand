"""Silver data access: Parquet → DuckDB tables. refresh() reloads the ones whose files changed; datasets.py decides when
to look, so reading a table costs no file access.

The tables, and what was learned about their columns, are kept in a DuckDB file in the dataset's cache/ directory,
so a server that starts again (or a Store made again) reads only the tables whose file, entry in meta.json or
loading code changed. When another process holds that file, the tables are loaded into memory instead."""

from __future__ import annotations

import hashlib
import itertools
import logging
import os
import json
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import duckdb
import numpy as np
import pandas as pd

TOP_K = 8
BASE_MS = 1000.0  # level-0 bin width
TILE_BINS = 512


def _slog(v: float) -> float:
    return float(np.sign(v) * np.log1p(abs(v)))


def _unslog(v: float) -> float:
    return float(np.sign(v) * np.expm1(abs(v)))


def display_range(qs: list[float | None], log: bool) -> tuple[float | None, float | None]:
    """Display range from the bulk of the data: 3×IQR fences (on the log scale for log columns), capped at p0.5/p99.5.

    A unit error in 0.6 % of rows (Pa among hPa) must not squash everything else into one pixel row:
    values outside the range sit on the track's edge instead.
    """
    p005, p25, p75, p995 = qs
    if None in qs:
        return p005, p995
    f, inv = (_slog, _unslog) if log else (float, float)
    a, b, c, d = f(p005), f(p25), f(p75), f(p995)
    iqr = c - b
    if iqr <= 0:
        return p005, p995
    return inv(max(a, b - 3 * iqr)), inv(min(d, c + 3 * iqr))


@dataclass
class ColumnInfo:
    name: str
    kind: str  # numeric | boolean | categorical | timestamp
    role: str = "value"  # value | id | x
    log: bool = False
    categories: list[str] = field(default_factory=list)  # top-k, "other" is index k
    lo: float | None = None  # robust display range (p0.5 / p99.5)
    hi: float | None = None
    min: float | None = None
    max: float | None = None
    null_rate: float = 0.0

    def to_json(self) -> dict[str, Any]:
        return self.__dict__.copy()


@dataclass
class TableInfo:
    name: str
    x: str
    key: list[str]
    rows: int
    x_min: float
    x_max: float
    columns: list[ColumnInfo]
    mtime: float
    database: str = "default"  # catalog location from meta.json; table names stay unique across it
    schema: str = "main"
    order: int = 0  # position in meta.json: the catalog tree keeps that order
    strays: int = 0  # rows outside [x_min, x_max]: far from the bulk of the data (placeholder timestamps)
    undated: int = 0  # rows whose x is null: in no time range at all

    def col(self, name: str) -> ColumnInfo:
        for c in self.columns:
            if c.name == name:
                return c
        raise KeyError(name)

    def to_json(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "database": self.database,
            "schema": self.schema,
            "order": self.order,
            "x": self.x,
            "key": self.key,
            "rows": self.rows,
            "x_min": self.x_min,
            "x_max": self.x_max,
            "strays": self.strays,
            "undated": self.undated,
            "columns": [c.to_json() for c in self.columns],
        }


# one counter for every Store: two datasets never share a generation, so caches keyed by it never mix them up
_GENERATIONS = itertools.count(1)

STRAY_GAP_DAYS = 60  # this many days without rows split a table's timestamps into separate clusters


def q(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _kind(dtype: str) -> str:
    d = dtype.upper()
    if d.startswith("TIMESTAMP") or d == "DATE":
        return "timestamp"
    if d == "BOOLEAN":
        return "boolean"
    if any(d.startswith(p) for p in ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "FLOAT", "DOUBLE", "DECIMAL", "U")):
        return "numeric"
    return "categorical"


def _duck_config() -> dict[str, str]:
    """Bound DuckDB's memory so a big dataset spills to disk instead of swapping the machine: SILVERHAND_MEMORY
    (e.g. "6GB"), else 40 % of the physical memory; temporary files go to SILVERHAND_TMP or the system's."""
    import tempfile

    mem = os.environ.get("SILVERHAND_MEMORY")
    if not mem:
        try:
            mem = f"{int(os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') * 0.4 / 2**20)}MB"
        except (ValueError, OSError, AttributeError):
            mem = "4GB"
    tmp = os.environ.get("SILVERHAND_TMP") or str(Path(tempfile.gettempdir()) / "silverhand-duckdb")
    return {"memory_limit": mem, "temp_directory": tmp}


TABLES_FILE = "tables.duckdb"  # in the dataset's cache/ directory
_LOADED = "_sh_loaded"  # a table in that file: per loaded table, what it was loaded from and its TableInfo
# what makes a loaded table: this file's code. Another version of it loads every table again.
_LOADER = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:16]
log = logging.getLogger("uvicorn.error")


class Loading:
    """How far a Store is in loading its tables, for a page to show while it waits. Safe to read from any thread."""

    READ = 0.7  # share of a table's time spent reading its file; the column statistics take the rest

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._con: duckdb.DuckDBPyConnection | None = None
        self._sizes: dict[str, int] = {}  # the tables to load, by bytes of their file
        self._done: list[str] = []
        self._table: str | None = None
        self._stats = 0.0  # share of the current table's columns done
        self._part = 0.0  # the most of the current table seen done: the queries after its read start again at 0

    def start(self, con: duckdb.DuckDBPyConnection, sizes: dict[str, int]) -> None:
        with self._lock:
            self._con, self._sizes, self._done, self._table, self._stats, self._part = con, dict(sizes), [], None, 0.0, 0.0

    def table(self, name: str) -> None:
        with self._lock:
            if self._table is not None:
                self._done.append(self._table)
            self._table, self._stats, self._part = name, 0.0, 0.0

    def stats(self, share: float) -> None:
        with self._lock:
            self._stats = share

    def end(self) -> None:
        with self._lock:
            self._con, self._sizes, self._done, self._table = None, {}, [], None

    def snapshot(self) -> dict[str, Any] | None:
        """None when nothing is loading; else the share done (by bytes), the table being read, and counts."""
        with self._lock:
            if not self._sizes:
                return None
            total = sum(self._sizes.values()) or 1
            part = 0.0
            if self._table is not None:
                if self._stats:
                    part = self.READ + (1 - self.READ) * self._stats
                else:
                    try:  # the running query's own progress, in percent (-1: none)
                        part = self.READ * max(0.0, self._con.query_progress()) / 100 if self._con else 0.0
                    except duckdb.Error:
                        part = 0.0
            self._part = max(self._part, min(1.0, part))
            done = sum(self._sizes[n] for n in self._done) + self._sizes.get(self._table or "", 0) * self._part
            return {"fraction": min(1.0, done / total), "table": self._table, "tables_done": len(self._done),
                    "tables": len(self._sizes)}


def _connect(data_dir: Path) -> duckdb.DuckDBPyConnection:
    """The dataset's tables file, or memory when it cannot be used (another process holds it, a read-only disk)."""
    path = data_dir / "cache" / TABLES_FILE
    for attempt in range(2):
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            return duckdb.connect(str(path), config=_duck_config())
        except duckdb.IOException as e:  # locked by another process, or no access
            log.warning("tables of %s load into memory: %s", data_dir.name, str(e).splitlines()[0])
            break
        except (duckdb.Error, OSError) as e:  # e.g. a file from another DuckDB version: start it again
            if attempt or not path.exists():
                log.warning("tables of %s load into memory: %s", data_dir.name, e)
                break
            log.warning("starting %s again: %s", path, e)
            for p in (path, path.with_name(path.name + ".wal")):
                p.unlink(missing_ok=True)
    return duckdb.connect(":memory:", config=_duck_config())


def _from_json(d: dict[str, Any]) -> TableInfo:
    return TableInfo(**{**d, "columns": [ColumnInfo(**c) for c in d["columns"]]})


def silver_files(silver: Path) -> dict[str, Path]:
    """The table files of a silver directory (not quarantines, temporary or hidden files), by table name."""
    if not silver.exists():
        return {}
    return {p.stem: p for p in sorted(silver.glob("*.parquet")) if "__" not in p.stem and not p.stem.startswith("_")}


def _stamp(p: Path) -> tuple[int, int]:
    st = p.stat()
    return st.st_mtime_ns, st.st_size


def signature(data_dir: Path) -> tuple:
    """What a dataset's tables are read from, without reading them: name, modification time and size of each file."""
    meta = data_dir / "meta.json"
    files = silver_files(data_dir / "silver")
    return (("meta.json", _stamp(meta) if meta.exists() else None), *((n, _stamp(p)) for n, p in files.items()))


class Store:
    def __init__(self, data_dir: Path, loading: Loading | None = None):
        self.data_dir = Path(data_dir)
        self.silver = self.data_dir / "silver"
        self.loading = loading or Loading()
        self.con = _connect(self.data_dir)
        self.con.execute("SET enable_progress_bar = true; SET enable_progress_bar_print = false")  # for query_progress
        self.lock = threading.RLock()
        self.tables: dict[str, TableInfo] = {}
        self.generation = 0
        self.signature: tuple | None = None  # the files the loaded tables came from; None while (re)loading
        self._stamps: dict[str, tuple[int, int]] = {}
        self.meta: dict[str, Any] = {}
        self._open()
        self.refresh()

    def _open(self) -> None:
        """Set up the tables file: its record of what is loaded, without the tables whose file is gone. (Views of
        segments stay: segments.py makes each again, by the same name, when asked for it.)"""
        c = self.con
        c.execute(f"CREATE TABLE IF NOT EXISTS {_LOADED} (name VARCHAR PRIMARY KEY, made_from VARCHAR, info VARCHAR)")
        files = silver_files(self.silver)
        for (t,) in c.execute("SELECT table_name FROM duckdb_tables() WHERE database_name = current_database()").fetchall():
            if t != _LOADED and t not in files:
                c.execute(f"DROP TABLE IF EXISTS {q(t)}")
        c.execute(f"DELETE FROM {_LOADED} WHERE name NOT IN (SELECT table_name FROM duckdb_tables() WHERE database_name = current_database())")

    def _made_from(self, name: str, stamp: Any) -> str:
        return json.dumps([_LOADER, stamp, self.meta.get(name), list(self.meta).index(name) if name in self.meta else len(self.meta)], default=str)

    def _saved(self, name: str, made_from: str) -> TableInfo | None:
        """The table as an earlier Store loaded it from the same file, entry in meta.json and code."""
        r = self.con.execute(f"SELECT made_from, info FROM {_LOADED} WHERE name = ?", [name]).fetchone()
        if r is None or r[0] != made_from:
            return None
        return _from_json(json.loads(r[1]))

    # -------------------------------------------------------------- loading
    def refresh(self) -> bool:
        """Reload tables whose Parquet, or entry in meta.json, changed. Returns True when anything changed."""
        with self.lock:
            sig = signature(self.data_dir)  # before reading: a file replaced meanwhile shows up as a change next time
            if sig == self.signature:
                return False
            self.signature = None
            files = silver_files(self.silver)
            stamps = dict(sig[1:])
            meta_path = self.data_dir / "meta.json"
            before, self.meta = self.meta, json.loads(meta_path.read_text())["tables"] if meta_path.exists() else {}
            changed = set(files) != set(self.tables)
            todo: dict[str, str] = {}
            for name, path in files.items():
                stamp = stamps.get(name)
                if name in self.tables and self._stamps.get(name) == stamp and before.get(name) == self.meta.get(name):
                    continue
                made_from = self._made_from(name, stamp)
                saved = self._saved(name, made_from)
                if saved is not None:
                    self.tables[name] = saved
                else:
                    todo[name] = made_from
                self._stamps[name] = stamp
                changed = True
            self.loading.start(self.con, {n: files[n].stat().st_size for n in todo})
            try:
                for name, made_from in todo.items():
                    self.loading.table(name)
                    path = files[name]
                    self.con.execute(f"DELETE FROM {_LOADED} WHERE name = ?", [name])
                    self._load(name, path, path.stat().st_mtime)
                    info = json.dumps(self.tables[name].to_json() | {"mtime": self.tables[name].mtime})
                    self.con.execute(f"INSERT OR REPLACE INTO {_LOADED} VALUES (?, ?, ?)", [name, made_from, info])
            except BaseException:
                for n in todo:  # loaded again next time
                    self._stamps.pop(n, None)
                raise
            finally:
                self.loading.end()
            for gone in set(self.tables) - set(files):
                del self.tables[gone]
                self._stamps.pop(gone, None)
                self.con.execute(f"DROP TABLE IF EXISTS {q(gone)}")
                self.con.execute(f"DELETE FROM {_LOADED} WHERE name = ?", [gone])
            if changed:
                self.generation = next(_GENERATIONS)
            self.signature = sig
            return changed

    def _load(self, name: str, path: Path, mtime: float) -> None:
        m = self.meta.get(name, {})
        schema = self.con.execute(f"DESCRIBE SELECT * FROM read_parquet('{path}')").fetchall()
        cols = [(r[0], r[1]) for r in schema]
        x = m.get("x") or next((c for c, t in cols if _kind(t) == "timestamp"), None)
        if x is None:
            raise ValueError(f"table {name} has no timestamp column for the x axis")
        self.con.execute(
            f"CREATE OR REPLACE TABLE {q(name)} AS "
            f"SELECT *, epoch_ms({q(x)}::TIMESTAMP)::DOUBLE AS _x, "  # ::TIMESTAMP: also nanosecond timestamps
            f"(row_number() OVER (ORDER BY {q(x)}) - 1)::BIGINT AS _rid "
            f"FROM read_parquet('{path}') ORDER BY _x"
        )
        rows = self.con.execute(f"SELECT count(*) FROM {q(name)}").fetchone()[0]
        x_min, x_max, strays = self._span(name)
        undated = self.con.execute(f"SELECT count(*) FROM {q(name)} WHERE _x IS NULL").fetchone()[0]

        infos: list[ColumnInfo] = []
        ids = set(m.get("ids", []))
        logs = set(m.get("log", []))
        for i, (c, t) in enumerate(cols):
            self.loading.stats((i + 0.5) / len(cols))
            if c.startswith("_sh_"):
                continue
            kind = _kind(t)
            role = "x" if c == x else ("id" if c in ids else "value")
            info = ColumnInfo(name=c, kind=kind, role=role, log=c in logs)
            nn = self.con.execute(f"SELECT count({q(c)}) FROM {q(name)}").fetchone()[0]
            info.null_rate = 1 - nn / rows if rows else 0.0
            if kind == "numeric":
                r = self.con.execute(
                    f"SELECT min({q(c)}), max({q(c)}), quantile_cont({q(c)}, [0.005, 0.25, 0.75, 0.995]) FROM {q(name)}"
                ).fetchone()
                info.min, info.max = _f(r[0]), _f(r[1])
                if r[2]:
                    info.lo, info.hi = display_range([_f(v) for v in r[2]], info.log)
            elif kind == "categorical":
                cats = self.con.execute(
                    f"SELECT {q(c)}::VARCHAR v FROM {q(name)} WHERE {q(c)} IS NOT NULL "
                    f"GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT {TOP_K}"
                ).fetchall()
                info.categories = [v[0] for v in cats]
            elif kind == "boolean":
                info.lo, info.hi = 0.0, 1.0
            infos.append(info)
        self.tables[name] = TableInfo(
            name=name, x=x, key=m.get("key", []), rows=int(rows), x_min=float(x_min), x_max=float(x_max),
            columns=infos, mtime=mtime, database=m.get("database", "default"), schema=m.get("schema", "main"),
            order=list(self.meta).index(name) if name in self.meta else len(self.meta), strays=strays, undated=int(undated),
        )

    def _span(self, name: str) -> tuple[float, float, int]:
        """The table's time span: its days cut into clusters wherever STRAY_GAP_DAYS pass without rows, and the
        cluster with the most rows kept. Rows in the other clusters (1970-01-01, 1900-01-01 and other
        placeholder timestamps) are strays: they stay in the table but do not stretch the span every page and
        test works on. Returns (x_min, x_max, stray rows)."""
        days = self.con.execute(
            f"SELECT floor(_x / 86400000) d, count(*) n, min(_x), max(_x) FROM {q(name)} WHERE _x IS NOT NULL GROUP BY 1 ORDER BY 1"
        ).fetchall()
        if not days:
            return 0.0, 0.0, 0
        clusters: list[list[tuple]] = [[days[0]]]
        for prev, cur in zip(days, days[1:]):
            if cur[0] - prev[0] > STRAY_GAP_DAYS:
                clusters.append([])
            clusters[-1].append(cur)
        main = max(clusters, key=lambda c: sum(r[1] for r in c))
        total = sum(r[1] for r in days)
        return float(main[0][2]), float(main[-1][3]), int(total - sum(r[1] for r in main))

    # -------------------------------------------------------------- queries
    def cursor(self) -> duckdb.DuckDBPyConnection:
        return self.con.cursor()

    def table(self, name: str) -> TableInfo:
        if name not in self.tables:
            raise KeyError(name)
        return self.tables[name]

    def origin_ms(self) -> float:
        """Shared x origin for all tables: the earliest timestamp, floored to a day."""
        if not self.tables:
            return 0.0
        lo = min(t.x_min for t in self.tables.values())
        return float(np.floor(lo / 86_400_000) * 86_400_000)

    def df(self, sql: str, params: list[Any] | None = None) -> pd.DataFrame:
        with self.lock:
            cur = self.cursor()
        return cur.execute(sql, params or []).df()


def _f(v: Any) -> float | None:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if np.isfinite(f) else None
