"""Value shapes: the learned rules, the scan's format-shape test, and the Value Shapes / Daily Counts endpoints."""

from __future__ import annotations

from pathlib import Path

import numpy as np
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


def test_placeholders_in_the_synthetic_data(store: Store) -> None:
    p = shapes.profile(store, TZ)
    got = {(c["table"], c["column"], float(x["value"])) for c in p["columns"] for x in c["placeholders"] if c["kind"] == "numeric"}
    assert ("orders", "amount", -999999.0) in got and ("orders", "quantity", 9999.0) in got
    assert ("orders", "amount", 999.0) not in got, "a single 999 is a price"
    assert all(sum(n for _, n in x["cells"]) == x["count"] for c in p["columns"] for x in c["placeholders"])


def test_placeholders_are_rare_or_out_of_range(tmp_path: Path) -> None:
    import pandas as pd

    n = 1000
    d = pd.DataFrame({
        "ts": pd.date_range("2026-01-01", periods=n, freq="h"),
        "country": ["DE", "FR"] * (n // 2),
        "city": ["Porto", "Faro"] * (n // 2),
        "discount": ["none", "Summer"] * (n // 2),
        "born": ["1980-05-0%d" % (i % 9 + 1) for i in range(n)],
        "score": [float(i % 100) for i in range(n)],
    })
    d.loc[10:12, "country"] = "NA"  # Namibia
    d.loc[10:12, "city"] = "N/A"
    d.loc[20, "city"] = " "
    d.loc[10:11, "born"] = "1970-01-01"  # two birthdays
    d.loc[30, "born"] = "1900-01-01"
    d.loc[40, "score"] = -99
    (tmp_path / "silver").mkdir()
    d.to_parquet(tmp_path / "silver" / "t.parquet")
    (tmp_path / "meta.json").write_text('{"tables": {"t": {"x": "ts"}}}')
    p = shapes.profile(Store(tmp_path), TZ)
    got = {c["column"]: {x["value"]: x["count"] for x in c["placeholders"]} for c in p["columns"] if c["role"] == "value"}
    assert got == {"country": {}, "city": {"N/A": 3, " ": 1}, "discount": {}, "born": {"1900-01-01": 1}, "score": {"-99.0": 1}}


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


def test_within_hour_dispersion_tells_noise_from_pattern() -> None:
    rng = np.random.default_rng(0)
    noise = rng.poisson(8, 12 * 2000)  # rows at random: cells differ only by counting
    burst = np.tile([90, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 6], 2000)  # a load at a fixed minute of every hour
    assert 0.8 < counts.within_hour_dispersion(noise, 12) < 1.2
    assert counts.within_hour_dispersion(burst, 12) > 50
    assert counts.within_hour_dispersion(np.zeros(24, dtype=int), 12) == 0


def test_calendar_plan_names_the_telling_grain(store: Store) -> None:
    for name, t in counts.plan(store)["tables"].items():
        steps = t["steps"]
        assert t["telling"] is None if not steps else t["telling"] in steps, name
