"""Row-count cells: the day grid finds exactly the planted volume anomalies, the hour grid the intraday ones."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from silverhand_backend.counts import ROWS, count_cells
from silverhand_backend.store import Store

TZ = "Europe/Berlin"
NOW = pd.Timestamp("2026-12-09", tz="UTC")  # after the generated window, so every period is finished


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def _events(store: Store, grain: str) -> dict[str, list[tuple[str, str, str]]]:
    out = {}
    for name in ("orders", "customers", "sensor_readings"):
        c = count_cells(store, store.table(name), grain, TZ, now=NOW)
        assert len(c["starts"]) == len(c["tracks"][ROWS]["n"])
        out[name] = [
            (e["kind"], e["track"], pd.Timestamp(e["start"], unit="ms", tz="UTC").tz_convert(TZ).strftime("%m-%d %H"))
            for e in c["events"]
        ]
    return out


def test_day_grain_finds_exactly_the_volume_anomalies(store: Store) -> None:
    ev = _events(store, "day")
    assert ev["orders"] == [("spike", ROWS, "11-18 00")]  # A20 bulk import
    assert ev["customers"] == [("spike", ROWS, "11-21 00")]  # A21 mass re-save
    assert ev["sensor_readings"] == [("gap", ROWS, "11-10 00")]  # A22 feed gap


def test_hour_grain_finds_intraday_bursts(store: Store) -> None:
    ev = _events(store, "hour")
    hours = {h for k, _, h in ev["orders"] if k == "spike"}
    assert "11-09 03" in hours  # A04 triplicate load (02:00 UTC)
    assert "11-18 03" in hours  # A20
    assert "11-22 17" in hours  # A05 backfill after the outage
    assert ev["sensor_readings"] == [("gap", ROWS, "11-10 00")]  # one 24-cell run


def test_placeholder_timestamps_are_strays(store: Store) -> None:
    """1970-01-01 (A23) and 1900-01-01 (A24) stay in the tables but do not stretch their span."""
    from silverhand_backend.counts import fine_cells, plan

    o, c = store.table("orders"), store.table("customers")
    assert (o.strays, c.strays) == (140, 85)
    assert pd.Timestamp(o.x_min, unit="ms").year == 2026 and pd.Timestamp(c.x_min, unit="ms").year == 2026
    p = plan(store, TZ)
    assert p["top"] == "month"
    days = {(s["table"], pd.Timestamp(s["start"], unit="ms", tz="UTC").tz_convert(TZ).strftime("%Y-%m-%d"), s["n"]) for s in p["strays"]}
    assert days == {("orders", "1970-01-01", 140), ("customers", "1900-01-01", 85)}
    cells = count_cells(store, o, "hour", TZ, now=NOW)
    assert [s["n"] for s in cells["strays"]] == [140]
    assert pd.Timestamp(cells["starts"][0], unit="ms").year == 2026
    fc = fine_cells(store, o, TZ, "1970-01-01", 15)
    assert sum(fc["n"]) == 140 and max(fc["median"]) == 0
