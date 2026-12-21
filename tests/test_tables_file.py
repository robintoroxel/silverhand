"""The loaded tables are kept in cache/tables.duckdb: a Store made again reads only what changed since."""
from __future__ import annotations

import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import pyarrow.parquet as pq
import pytest

from silverhand_backend import store as store_mod
from silverhand_backend.store import Loading, Store
from silverhand_synth import atelier


@pytest.fixture(scope="module")
def source(tmp_path_factory: pytest.TempPathFactory) -> Path:
    d = tmp_path_factory.mktemp("tables") / "atelier"
    atelier.generate(d)
    return d


@pytest.fixture
def ds(source: Path, tmp_path: Path) -> Path:
    d = tmp_path / "atelier"
    shutil.copytree(source, d, ignore=shutil.ignore_patterns("cache"))
    return d


def loads(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    seen: list[str] = []
    real = Store._load

    def spy(self: Store, name: str, path: Path, mtime: float) -> None:
        seen.append(name)
        real(self, name, path, mtime)

    monkeypatch.setattr(Store, "_load", spy)
    return seen


def test_a_store_made_again_reads_the_saved_tables(ds: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    first = Store(ds)
    names, infos = set(first.tables), {n: t.to_json() for n, t in first.tables.items()}
    rows = {n: first.df(f"SELECT count(*) n FROM {store_mod.q(n)}")["n"][0] for n in names}
    assert (ds / "cache" / store_mod.TABLES_FILE).exists()
    first.con.close()
    del first

    seen = loads(monkeypatch)
    again = Store(ds)
    assert seen == []
    assert {n: t.to_json() for n, t in again.tables.items()} == infos
    assert {n: again.df(f"SELECT count(*) n FROM {store_mod.q(n)}")["n"][0] for n in names} == rows


def test_only_a_changed_table_loads_again(ds: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    s = Store(ds)
    name = next(iter(s.tables))
    s.con.close()
    del s
    path = ds / "silver" / f"{name}.parquet"
    t = pq.read_table(path)
    pq.write_table(t.slice(0, t.num_rows // 2), path)

    seen = loads(monkeypatch)
    again = Store(ds)
    assert seen == [name]
    assert again.table(name).rows == t.num_rows // 2


def test_a_removed_table_leaves_the_file(ds: Path) -> None:
    s = Store(ds)
    name = next(iter(s.tables))
    s.con.close()
    del s
    (ds / "silver" / f"{name}.parquet").unlink()
    again = Store(ds)
    assert name not in again.tables
    assert again.con.execute("SELECT count(*) FROM duckdb_tables() WHERE table_name = ?", [name]).fetchone()[0] == 0


def test_other_loading_code_loads_everything_again(ds: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    s = Store(ds)
    names = set(s.tables)
    s.con.close()
    del s
    monkeypatch.setattr(store_mod, "_LOADER", "other")
    seen = loads(monkeypatch)
    Store(ds)
    assert set(seen) == names


def test_held_by_another_process_loads_into_memory(ds: Path) -> None:
    (ds / "cache").mkdir()
    path = ds / "cache" / store_mod.TABLES_FILE
    holder = subprocess.Popen(
        [sys.executable, "-c", f"import duckdb, sys, time; c = duckdb.connect({str(path)!r}); print('ok', flush=True); time.sleep(60)"],
        stdout=subprocess.PIPE, text=True,
    )
    try:
        assert holder.stdout.readline().strip() == "ok"
        s = Store(ds)
        assert s.tables
        assert s.con.execute("SELECT current_database()").fetchone()[0] == "memory"
    finally:
        holder.kill()
        holder.wait()


def test_loading_reports_its_progress(ds: Path) -> None:
    loading = Loading()
    seen: list[dict] = []
    stop = threading.Event()

    def watch() -> None:
        while not stop.is_set():
            if (snap := loading.snapshot()) is not None:
                seen.append(snap)
            time.sleep(0.001)

    w = threading.Thread(target=watch)
    w.start()
    try:
        s = Store(ds, loading)
    finally:
        stop.set()
        w.join()
    assert loading.snapshot() is None
    assert seen, "no progress seen while loading"
    assert all(0 <= x["fraction"] <= 1 and x["tables"] == len(s.tables) for x in seen)
    assert {x["table"] for x in seen} <= set(s.tables)
    fr = [x["fraction"] for x in seen]
    assert fr == sorted(fr)  # it never goes back
