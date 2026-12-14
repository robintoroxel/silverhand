"""Week Loom: the weeks × weekdays × hours grid and its baseline (the scan's own)."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from silverhand_backend import loom
from silverhand_backend.store import Store

TZ = "Europe/Berlin"


@pytest.fixture(scope="module")
def grid(data_dir: Path) -> dict:
    return loom.loom(Store(data_dir), TZ)


def slot(g: dict, day: str, hour: int) -> int:
    return (pd.Timestamp(day) - pd.Timestamp(g["monday"])).days * 24 + hour


def test_grid_starts_on_a_monday_and_covers_the_data(grid: dict) -> None:
    assert grid["grain"] == "hour" and grid["slots"] == 24
    assert pd.Timestamp(grid["monday"]).day_of_week == 0
    assert 0 <= grid["lo"] < 7 * 24 and grid["hi"] < grid["weeks"] * 7 * 24
    for t in grid["tables"]:
        assert len(t["n"]) == len(t["b"]) == grid["weeks"] * 7 * 24
        # outside the data the baseline is unknown, not zero
        assert t["b"][grid["hi"] + 1 :] == [None] * (len(t["b"]) - grid["hi"] - 1)


def test_load_faults_stand_out_against_the_same_slot_in_earlier_weeks(grid: dict) -> None:
    orders = next(t for t in grid["tables"] if t["name"] == "orders")
    # bulk import: 40,000 historical orders stamped Wed 18 Nov 03:00 Berlin
    k = slot(grid, "2026-11-18", 3)
    assert orders["n"][k] > 30_000 and orders["b"][k] < 200
    # web ingestion down Sun 22 Nov afternoon: the backlog lands at 17:00
    k = slot(grid, "2026-11-22", 17)
    assert orders["n"][k] > 2.5 * orders["b"][k]
    sensors = next(t for t in grid["tables"] if t["name"] == "sensor_readings")
    # the sensor feed is down for all of Tue 10 Nov
    day = [slot(grid, "2026-11-10", h) for h in range(24)]
    assert sum(sensors["n"][k] for k in day) == 0 and min(sensors["b"][k] for k in day) > 100


def test_endpoint(data_dir: Path) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend.main import app

    g = TestClient(app).get("/api/loom").json()
    assert g["tz"] and g["monday"] and {t["name"] for t in g["tables"]} >= {"orders", "sensor_readings"}
