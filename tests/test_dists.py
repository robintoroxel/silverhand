"""Distribution comparison in the detail view: references, debiased PSI, overflow bins."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from silverhand_backend import dists, stats
from silverhand_backend.store import Store


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def _by_id(truth: dict, i: str) -> dict:
    return next(a for a in truth["anomalies"] if a["id"] == i)


def test_psi_is_debiased_for_small_samples() -> None:
    rng = np.random.default_rng(0)
    edges = np.linspace(-4, 4, 41)
    a = np.histogram(rng.normal(size=15), edges)[0] / 15
    b = np.histogram(rng.normal(size=100_000), edges)[0] / 100_000
    raw, adj = dists.psi(a, b, 15, 100_000)
    assert raw > 0.5  # 15 rows in 40 bins look very different by chance alone …
    assert adj < 0.25  # … which the correction removes


def test_rest_keeps_the_selection_filters(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A16")  # dev-07 stuck power: compare with dev-07 elsewhere, not with other devices
    res = stats.contrast(store, a["predicate"], ref="rest")
    rows = {r["column"]: r for r in res["rows"]}
    assert res["ref"] == "rest"
    assert rows["device_id"]["psi_adj"] == 0
    assert res["rows"][0]["column"] == "power"


def test_unit_change_lands_in_the_overflow_bin(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A14")  # pressure in Pa
    row = next(r for r in stats.contrast(store, a["predicate"], ref="around")["rows"] if r["column"] == "pressure")
    d = row["dist"]
    assert d["over"][0] > 0.8 and d["over"][1] < 0.01
    assert row["driver"] in ("distribution", "median")


def test_reference_falls_back_without_a_closed_window(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A13")  # open-ended level shift
    for ref in ("around", "weekly"):
        res = stats.contrast(store, a["predicate"], ref=ref)
        assert res["ref"] == "rest" and res["ref_note"]


def test_weekly_reference_uses_same_hours(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A01")  # 10-minute spike
    res = stats.contrast(store, a["predicate"], ref="weekly")
    assert res["ref"] == "weekly"
    assert 0 < res["n_non"] < 2000  # eight 10-minute windows, not the whole table
    assert res["rows"][0]["column"] == "amount"


def test_auto_reference_is_matched_and_from_the_past(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A16")  # 6 h at night: same clock window on the previous days
    res = stats.contrast(store, a["predicate"])
    assert res["ref"] == "auto" and len(res["ref_windows"]) == 7
    start = pd.Timestamp(a["predicate"]["time"]["start"]).value / 1e6
    assert all(e <= start and (start - s) % 86_400_000 == 0 for s, e in res["ref_windows"])
    assert res["rows"][0]["column"] == "power"
    long = _by_id(truth, "A22")  # a day-long window: the ~3 days before
    (s, e), = stats.contrast(store, {**long["predicate"], "table": "sensor_readings"})["ref_windows"]
    assert e == pd.Timestamp(long["predicate"]["time"]["start"]).value / 1e6 and e - s == 3 * 86_400_000


def test_known_anomalies_are_left_out_of_the_reference(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A16")
    plain = stats.contrast(store, a["predicate"])["n_non"]
    # pretend a recorded anomaly covers yesterday night on the same device
    s = pd.Timestamp(a["predicate"]["time"]["start"]) - pd.Timedelta(days=1)
    known = {**a["predicate"], "time": {**a["predicate"]["time"], "start": str(s), "end": str(s + pd.Timedelta(hours=6))}}
    assert stats.contrast(store, a["predicate"], exclude=[known])["n_non"] < plain


def test_earlier_is_the_same_slot_in_the_weeks_before(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A20")  # the bulk import: 25 minutes of orders against the same 25 minutes in earlier weeks
    pred = {"table": "orders", "time": a["predicate"]["time"]}
    res = stats.contrast(store, pred, ref="earlier")
    start = dists._ms(pred["time"]["start"])
    assert res["ref"] == "earlier"
    assert [w[0] for w in res["ref_windows"]] == [start - k * 7 * dists.DAY_MS for k in range(1, dists.EARLIER_WEEKS + 1)]
    assert len(res["ref_counts"]) == len(res["ref_windows"]) and sum(res["ref_counts"]) == res["n_non"]
    assert res["n_sel"] > 100 * float(np.median(res["ref_counts"]))


def test_earlier_falls_back_for_more_than_a_week(store: Store, truth: dict) -> None:
    p = {**_by_id(truth, "A01")["predicate"]}
    p["time"] = {**p["time"], "start": "2026-11-01T00:00:00", "end": "2026-11-15T00:00:00"}
    res = stats.contrast(store, p, ref="earlier")
    assert res["ref"] == "auto" and "longer than a week" in res["ref_note"]


def test_the_day_before_and_a_picked_window(store: Store, truth: dict) -> None:
    a = _by_id(truth, "A20")  # the bulk import, 25 minutes
    pred = {"table": "orders", "time": a["predicate"]["time"]}
    start, end = dists._ms(pred["time"]["start"]), dists._ms(pred["time"]["end"])
    prev = stats.contrast(store, pred, ref="prev")
    assert prev["ref"] == "prev" and prev["ref_windows"] == [[start - dists.DAY_MS, end - dists.DAY_MS]]
    # a picked week: the same 25 minutes on each of its days
    week = (start - 14 * dists.DAY_MS, start - 7 * dists.DAY_MS)
    win = stats.contrast(store, pred, ref="window", ref_win=week)
    assert win["ref"] == "window" and len(win["ref_windows"]) == 7
    assert all(w[1] - w[0] == end - start and week[0] <= w[0] and w[1] <= week[1] for w in win["ref_windows"])
    # a whole day: the picked window as it is
    day = {"table": "orders", "time": {"column": pred["time"]["column"], "start": "2026-11-18T00:00:00", "end": "2026-11-19T00:00:00"}}
    whole = stats.contrast(store, day, ref="window", ref_win=week)
    assert whole["ref_windows"] == [list(week)]
    assert stats.contrast(store, day, ref="prev")["ref_label"] == "the day before"
