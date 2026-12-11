"""Classifier two-sample test: finds planted anomalies with the right column, stays quiet on ordinary periods."""

from __future__ import annotations

from pathlib import Path

import pytest

from silverhand_backend.classify import classify
from silverhand_backend.store import Store

QUIET = ("no different from normal", "within normal variation")


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def _by_id(truth: dict, i: str) -> dict:
    return next(a for a in truth["anomalies"] if a["id"] == i)


def test_category_drift_is_found_with_a_rule(store: Store, truth: dict) -> None:
    r = classify(store, _by_id(truth, "A03")["predicate"])  # FR cancellation wave
    assert r["verdict"] == "clearly different"
    assert r["auc"] > r["chance_auc"] + 0.1
    assert r["contributions"][0]["column"] == "status"
    rule = r["rules"][0]
    assert rule["where"] == [{"column": "status", "op": "in", "values": ["CANCELLED"]}] and rule["applicable"]
    assert rule["sel_share"] > 0.4 and rule["ref_share"] < 0.05
    sel = next(w for w in r["windows"] if w["name"] == "selected")
    before = next(w for w in r["windows"] if w["name"] == "before")
    assert sel["share_above"] > 10 * max(before["share_above"], 0.01)


@pytest.mark.parametrize(("aid", "column"), [("A16", "power"), ("A17", "temperature"), ("A18", "humidity")])
def test_single_device_faults_are_found_despite_weather(store: Store, truth: dict, aid: str, column: str) -> None:
    """Device selections are compared relative to the other devices at the same moment, against their own past."""
    r = classify(store, _by_id(truth, aid)["predicate"])
    assert r["relative_to"] == "device_id"
    assert r["verdict"] == "clearly different", (r["divergence"], r["typical_divergence"])
    assert r["contributions"][0]["column"].removesuffix(" Δ") == column  # the value, or how it changes (A16: stuck)


@pytest.mark.parametrize(
    ("table", "col", "start", "end", "device"),
    [
        ("orders", "order_ts", "2026-07-07T09:00:00", "2026-07-07T15:00:00", None),
        ("customers", "updated_at", "2026-07-01T00:00:00", "2026-07-08T00:00:00", None),
        ("sensor_readings", "ts", "2026-07-14T00:00:00", "2026-07-15T00:00:00", None),  # weather alone
        ("sensor_readings", "ts", "2026-07-14T00:00:00", "2026-07-15T00:00:00", "dev-03"),
        ("sensor_readings", "ts", "2026-08-20T02:00:00", "2026-08-20T08:00:00", "dev-07"),
    ],
)
def test_ordinary_periods_stay_quiet(store: Store, table: str, col: str, start: str, end: str, device: str | None) -> None:
    pred: dict = {"table": table, "time": {"column": col, "start": start, "end": end}}
    if device:
        pred["where"] = [{"column": "device_id", "op": "in", "values": [device]}]
    r = classify(store, pred)
    assert r["verdict"] in QUIET, (r["auc"], r["divergence"], r["typical_divergence"])
    assert r["rules"] == []


def test_ids_and_the_selections_own_columns_are_left_out(store: Store, truth: dict) -> None:
    r = classify(store, _by_id(truth, "A14")["predicate"])  # selected by pressure > 10000
    left = {e["column"]: e["reason"] for e in r["excluded"]}
    assert left["pressure"] == "defines the selection"
    assert "pressure" not in r["features"]
    r = classify(store, _by_id(truth, "A01")["predicate"])
    assert "customer_id" in {e["column"] for e in r["excluded"]}


def test_a_short_stuck_period_inside_a_long_selection_is_not_averaged_away(store: Store) -> None:
    """A16 (dev-07 power frozen 02:00-08:00) inside 36 h: rows look plausible one by one, but power stops
    changing; the share of rows above the limit is calibrated against comparable periods."""
    r = classify(store, {
        "table": "sensor_readings",
        "time": {"column": "ts", "start": "2026-11-16T00:00:00", "end": "2026-11-17T12:00:00"},
        "where": [{"column": "device_id", "op": "in", "values": ["dev-07"]}],
    })
    assert r["verdict"] in ("slightly different", "clearly different")
    assert r["contributions"][0]["column"] == "power Δ"
    assert r["share_above"] > 2 * r["typical_share_above"]
    rule = r["rules"][0]
    assert rule["where"][0]["column"] == "power Δ" and rule["where"][0]["op"] == "le" and not rule["applicable"]
