"""Value shapes: the learned rules, the scan's format-shape test, and the Value Shapes / Daily Counts endpoints."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from silverhand_backend import counts, scan, shapes
from silverhand_backend.store import Store

TZ = "Europe/Berlin"


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def test_shape_sql_digits(store: Store) -> None:
    exact = store.df(f"SELECT {shapes.shape_sql(repr('DE 1519.95x'), True)} s").iloc[0]["s"]
    runs = store.df(f"SELECT {shapes.shape_sql(repr('DE 1519.95x'), False)} s").iloc[0]["s"]
    assert exact == "A 9999.99a"
    assert runs == "A 9.9a"


def test_rules_learned_from_the_column(store: Store) -> None:
    # quantity has a fixed layout (1, 2, … 10): digit counts are kept, so the fat-finger 9999 is rare
    q = shapes.learn(store, store.table("orders"), store.table("orders").col("quantity"), TZ)
    assert q.exact and "9" in q.usual and "9999" not in q.usual
    # amounts are free decimals: digit runs collapse, so 1519.95 is as usual as 31.5
    a = shapes.learn(store, store.table("orders"), store.table("orders").col("amount"), TZ)
    assert not a.exact and a.usual == ["9.9"]
    # free-text countries ('Germany', 'de', 'DE ') are rare next to the usual two capitals
    c = shapes.learn(store, store.table("customers"), store.table("customers").col("country"), TZ)
    assert c.usual == ["A"]
    assert {"Aa", "a", "A "} & set(c.shares)


def test_profile_grain_and_shapes(store: Store) -> None:
    p = shapes.profile(store, TZ)
    assert p["grain"] == "day"  # six months of data: one bar per day
    assert len(p["starts"]) == len(p["labels"]) == len(p["ends"])
    col = next(c for c in p["columns"] if c["table"] == "customers" and c["column"] == "country")
    rare = [s for s in col["shapes"] if not s["usual"]]
    assert rare and all(s["cells"] for s in rare)
    assert all(sum(n for _, n, _ in s["cells"]) == s["count"] for s in col["shapes"])


def test_scan_finds_format_shapes(store: Store) -> None:
    ts = scan.TableScan(store, store.table("customers"), TZ)
    fs = scan.findings_from(ts, ts.shape(store.table("customers").col("country")))
    assert fs, "the free-text countries are a burst of unusual shapes"
    assert fs[0]["test"] == "shape" and "unusual shape" in fs[0]["text"]


def test_calendar_plan_is_decided_by_the_data(store: Store) -> None:
    p = counts.plan(store)
    assert p["top"] == "month"
    assert p["tables"]["sensor_readings"]["steps"][-1] == 1  # 12 devices every 90 s: minutes still hold rows
    assert p["tables"]["products"]["steps"] == []  # a few rows a day: days only


def test_fine_cells(store: Store) -> None:
    f = counts.fine_cells(store, store.table("orders"), TZ, "2026-11-10", 15)
    assert len(f["n"]) == len(f["median"]) == len(f["value"]) == 96
    assert f["weeks"] >= 9 and sum(f["n"]) > 0


def test_endpoints(data_dir: Path) -> None:
    from silverhand_backend.main import app

    c = TestClient(app)
    assert c.get("/api/calendar").json()["tz"]
    assert c.get("/api/counts/orders/fine", params={"day": "2026-11-10", "step": 60}).status_code == 200
    assert c.get("/api/counts/orders/fine", params={"day": "2026-11-10", "step": 7}).status_code == 400
    assert c.get("/api/shapes").json()["columns"]
