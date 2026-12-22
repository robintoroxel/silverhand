"""Saved page results: served without the tables, recomputed when files or time demand it, computed once."""
from __future__ import annotations

import os
import shutil
import threading
import time
from pathlib import Path

import pandas as pd
import pytest

from silverhand_backend import counts, datasets, main, store as store_mod
from silverhand_backend.datasets import Registry
from silverhand_backend.pages import KEEP_VERSIONS, PageCache
from silverhand_synth import atelier

PAGES = ["/api/catalog", "/api/calendar", "/api/loom", "/api/shapes", "/api/keys", "/api/counts/bookings", "/api/counts/bookings?grain=hour"]


@pytest.fixture(scope="module")
def made(tmp_path_factory: pytest.TempPathFactory) -> Path:
    r = tmp_path_factory.mktemp("pages")
    atelier.generate(r / "atelier")
    return r


@pytest.fixture
def root(made: Path, tmp_path: Path) -> Path:
    shutil.copytree(made, tmp_path / "data")
    return tmp_path / "data"


def client(root: Path, monkeypatch: pytest.MonkeyPatch):
    from fastapi.testclient import TestClient

    monkeypatch.setattr(main, "registry", Registry(root, None))
    return TestClient(main.app)


def drop_rows(root: Path, table: str, keep: int) -> None:
    p = root / "atelier" / "silver" / f"{table}.parquet"
    tmp = p.with_suffix(".tmp")
    pd.read_parquet(p).iloc[:keep].to_parquet(tmp, index=False)
    tmp.replace(p)


def rows(cat: dict, table: str) -> int:
    return next(t["rows"] for t in cat["tables"] if t["name"] == table)


def wait(cond, seconds: float = 20) -> None:
    end = time.time() + seconds
    while not cond():
        assert time.time() < end, "timed out"
        time.sleep(0.02)


def test_restart_serves_without_loading_tables(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    c = client(root, monkeypatch)
    first = {p: c.get(p) for p in PAGES}
    assert all(r.status_code == 200 for r in first.values())

    def no_store(*a, **k):
        raise AssertionError("the tables were loaded")

    monkeypatch.setattr(datasets, "Store", no_store)
    c = client(root, monkeypatch)  # a new registry: nothing in memory
    for p in PAGES:
        assert c.get(p).content == first[p].content, p


def test_changed_file_changes_results(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    c = client(root, monkeypatch)
    a, shapes = c.get("/api/catalog").json(), c.get("/api/shapes").content
    drop_rows(root, "bookings", 1000)
    b = c.get("/api/catalog").json()
    assert a["generation"] != b["generation"] and rows(b, "bookings") == 1000 < rows(a, "bookings")
    assert c.get("/api/shapes").content != shapes


def test_unknown_table_and_step(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    c = client(root, monkeypatch)
    assert c.get("/api/counts/nope").status_code == 404
    assert c.get("/api/counts/nope/grain?step=60").status_code == 404
    assert c.get("/api/counts/bookings/grain?step=7").status_code == 400


def test_watcher(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """With the watcher running, requests do not look at the files, results are prepared in the background, and
    a changed file is published; a broken one keeps the previous state until it is whole again."""
    monkeypatch.setattr(datasets, "WATCH_SECONDS", 0.05)
    c = client(root, monkeypatch)
    reg = main.registry
    with c:  # runs the app's lifespan: watcher and preparation
        a = c.get("/api/catalog").json()
        d = reg.get("atelier")
        wait(lambda: d.loaded and any((d.dir / "cache" / d.version).glob("shapes*")))

        looked_by: set[str] = set()
        real = store_mod.signature
        monkeypatch.setattr(datasets, "signature", lambda p: (looked_by.add(threading.current_thread().name), real(p))[1])
        for p in PAGES:
            assert c.get(p).status_code == 200
        wait(lambda: looked_by)
        assert looked_by == {"silverhand-watch"}

        drop_rows(root, "bookings", 1000)
        wait(lambda: rows(c.get("/api/catalog").json(), "bookings") == 1000)
        b = c.get("/api/catalog").json()
        assert b["generation"] != a["generation"]

        good = (d.dir / "silver" / "bookings.parquet").read_bytes()
        (d.dir / "silver" / "bookings.parquet").write_bytes(good[: len(good) // 2])
        time.sleep(0.3)
        assert c.get("/api/catalog").json() == b
        (d.dir / "silver" / "bookings.parquet").write_bytes(good)
        wait(lambda: d.store.signature == real(d.dir) == d.published[1])
        assert rows(c.get("/api/catalog").json(), "bookings") == 1000


def test_at_most_max_loaded(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(datasets, "MAX_LOADED", 2)
    for n in ("b", "c"):
        shutil.copytree(root / "atelier", root / n)
    reg = Registry(root, None)
    for n in ("atelier", "b", "c"):
        reg.get(n).store  # noqa: B018
    assert [d.name for d in reg.all() if d.loaded] == ["b", "c"]


def test_one_computation_for_simultaneous_requests(tmp_path: Path) -> None:
    cache = PageCache(tmp_path)
    cache.use("v1")
    calls = []

    def make():
        calls.append(1)
        time.sleep(0.1)
        return b"x", None, True

    ts = [threading.Thread(target=lambda: cache.get_or_make("v1", "k", make)) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(calls) == 1


def test_expiry_versions_and_damaged_files(tmp_path: Path) -> None:
    cache = PageCache(tmp_path)
    cache.use("v0")
    cache.put("v0", "old", b"x", time.time() * 1000 - 1)
    assert cache.get("v0", "old") is None
    cache.put("v0", "k", b"a\nb", None)
    fresh = PageCache(tmp_path)
    fresh.use("v0")
    assert fresh.get("v0", "k") == b"a\nb"  # from disk
    fresh._path("v0", "k").write_bytes(b"")
    again = PageCache(tmp_path)
    again.use("v0")
    assert again.get("v0", "k") is None
    for i in range(1, 6):
        cache.use(f"v{i}")
        cache.put(f"v{i}", "k", b"x", None)
        os.utime(tmp_path / f"v{i}", (i, i))
    cache.use("v6")
    assert len([p for p in tmp_path.iterdir()]) <= KEEP_VERSIONS
    assert tmp_path in cache._path("v", "../../etc/passwd").parents and ".." not in str(cache._path("v", "../../x"))


def test_counts_hold_until_the_running_period_ends() -> None:
    tz = "Europe/Berlin"
    ms = lambda s: pd.Timestamp(s, tz=tz).value / 1e6  # noqa: E731
    t = store_mod.TableInfo("t", "x", [], 1, 0.0, ms("2026-12-10 10:30"), [], 0.0)
    at = lambda s: pd.Timestamp(s, tz=tz)  # noqa: E731
    assert counts.holds_until(t, "day", tz, at("2026-12-10 12:00")) == ms("2026-12-11")
    assert counts.holds_until(t, "day", tz, at("2026-12-11 00:00")) is None
    assert counts.holds_until(t, "hour", tz, at("2026-12-10 10:45")) == ms("2026-12-10 11:00")
    assert counts.holds_until(t, "hour", tz, at("2026-12-10 12:00")) is None
