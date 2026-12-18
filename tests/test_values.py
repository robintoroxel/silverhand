"""What Value Shapes shows besides shapes: bands of numbers, profiles of timestamps, nulls and distinct values.
The planted faults they are meant for must stand out in them, without the scan."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from silverhand_backend import shapes, values
from silverhand_backend.store import Store
from silverhand_synth import atelier, inventory, registry

TZ = "Europe/Berlin"


def make(tmp_path: Path, d: pd.DataFrame, **meta) -> Store:
    (tmp_path / "silver").mkdir()
    d.to_parquet(tmp_path / "silver" / "t.parquet")
    (tmp_path / "meta.json").write_text(json.dumps({"tables": {"t": {"x": "ts", **meta}}}))
    return Store(tmp_path)


def columns(p: dict, table: str = "t") -> dict[str, dict]:
    return {c["column"]: c for c in p["columns"] if c["table"] == table}


def index(p: dict, start: str, end: str) -> slice:
    """The periods (days) from start to end, both included."""
    return slice(p["labels"].index(start), p["labels"].index(end) + 1)


@pytest.fixture(scope="module")
def profiles(tmp_path_factory: pytest.TempPathFactory) -> dict[str, dict]:
    r = tmp_path_factory.mktemp("values")
    atelier.generate(r / "atelier")
    registry.generate(r / "registry", scale=1.0)
    inventory.generate(r / "inventory", scale=0.3)
    return {n: shapes.profile(Store(r / n), TZ) for n in ("atelier", "registry", "inventory")}


def test_every_column_and_every_value(profiles: dict[str, dict]) -> None:
    for p in profiles.values():
        n = len(p["labels"])
        for c in p["columns"]:
            what = (c["table"], c["column"])
            assert len(c["rows"]) == len(c["nonnull"]) == len(c["distinct"]) == n, what
            assert all(d <= k <= r for d, k, r in zip(c["distinct"], c["nonnull"], c["rows"])), what
            if c["shapes"]:  # splitting extreme values off their shape loses and repeats none
                got = np.zeros(n, dtype=int)
                for s in c["shapes"]:
                    for i, k, _ in s["cells"]:
                        got[i] += k
                assert got.tolist() == c["nonnull"], what
            if c["times"]:
                assert len(c["times"]["precision"]) == len(p["precisions"])
            assert (c["bands"] is not None) == (c["kind"] == "numeric" and c["role"] == "value"), what


def test_bands_and_extremes(tmp_path: Path) -> None:
    rng = np.random.default_rng(1)
    n = 24 * 60
    v = rng.normal(100, 5, n)
    v[500] = 10_000.0
    tail = np.where(np.arange(n) % 24 == 0, 400.0, v)  # far out once every day: usual for this column
    p = shapes.profile(make(tmp_path, pd.DataFrame({"ts": pd.date_range("2026-01-01", periods=n, freq="h"), "v": v, "tail": tail})), "UTC")
    c = columns(p)
    b = c["v"]["bands"]
    assert [x[:2] for x in b["above"]] == [[500 // 24, 1]] and not b["below"]
    assert b["axis"][1] < 200, "one wild value does not stretch the scale"
    q = np.array(b["q"], dtype=float)
    assert (np.diff(q, axis=0) >= 0).all() and abs(b["median"] - 100) < 2
    assert 10_000 in [float(s["example"]) for s in c["v"]["shapes"] if not s["usual"]]
    assert not [x for x in c["tail"]["bands"]["above"] if x[2] == 400.0]


def test_time_profiles(tmp_path: Path) -> None:
    ts = pd.date_range("2026-06-01", periods=240, freq="h")  # UTC, Berlin is two hours ahead
    d = pd.DataFrame({"ts": ts, "done": ts + pd.Timedelta(minutes=30), "until": pd.Timestamp("9999-12-31"),
                      "day": ts.strftime("%Y-%m-%d"), "word": ["epoch"] * 240})
    d["until"] = d["until"].astype("datetime64[us]")
    c = columns(shapes.profile(make(tmp_path, d), TZ))
    done = c["done"]["times"]
    assert not done["day_only"] and [sum(x) for x in done["precision"]] == [0, 240, 0, 0, 0]
    assert sum(done["hours"][2]) == 10 and done["hours"][2][0] == 1  # 00:30 UTC is 02:30 in Berlin
    lag = done["lags"][0]
    assert lag["to"] == "ts" and {v for v in lag["q"][2] if v is not None} == {1800.0}
    assert c["ts"]["times"]["lags"] == [] and c["ts"]["times"]["days"] is None
    assert c["until"]["times"]["lags"] == [], "an open end is no lag"
    assert c["day"]["times"]["day_only"] and c["day"]["times"]["hours"] is None
    assert c["word"]["times"] is None


def test_dates_as_text_in_another_format(tmp_path: Path) -> None:
    ts = pd.date_range("2026-01-01", periods=60, freq="D")
    s = make(tmp_path, pd.DataFrame({"ts": ts, "d": ts.strftime("%d.%m.%Y")}))
    t = s.table("t")
    e = values.time_expr(s, t, t.col("d"))
    assert e and s.df(f"SELECT {e} v FROM t ORDER BY ts")["v"].tolist() == ts.tolist()


# ------------------------------------------------------------------ planted faults
def test_month_only_dates_pile_up_on_the_first(profiles: dict[str, dict]) -> None:
    """R05: j.berg's uploads of two weeks have signed_on on the 1st only."""
    p = profiles["registry"]
    first = np.array(columns(p, "contracts")["signed_on"]["times"]["precision"])
    share = first[4] / np.maximum(first.sum(axis=0), 1)
    at = index(p, "2026-09-08", "2026-09-17")
    assert share[at].max() > 0.5 > 5 * first[4].sum() / first.sum()


def test_swapped_day_and_month_move_the_lag(profiles: dict[str, dict]) -> None:
    """R01: start_date lands months away from the upload."""
    p = profiles["registry"]
    lag = next(x for x in columns(p, "contracts")["start_date"]["times"]["lags"] if x["to"] == "uploaded_at")
    at = index(p, "2026-03-05", "2026-03-27")
    odd = [i for i, *_ in lag["above"] + lag["below"]]
    assert odd and all(at.start <= i < at.stop for i in odd)


def test_cents_and_backdating(profiles: dict[str, dict]) -> None:
    """N05: unit_cost in cents; N08: versions that start months before they were recorded."""
    p = profiles["inventory"]
    cost = columns(p, "stock_snapshot")["unit_cost"]["bands"]
    at = index(p, "2026-10-05", "2026-10-18")
    assert {i for i, *_ in cost["above"]} == set(range(at.start, at.stop))
    lag = next(x for x in columns(p, "price_history")["valid_from"]["times"]["lags"] if x["to"] == "recorded_at")
    at = index(p, "2026-11-09", "2026-11-11")
    assert {i for i, *_ in lag["below"]} & set(range(at.start, at.stop))


def test_a_load_written_twice_repeats_its_ids(profiles: dict[str, dict]) -> None:
    """S08: the payments of 9 November are imported twice."""
    p = profiles["atelier"]
    c = columns(p, "payments")["payment_id"]
    i = p["labels"].index("2026-11-09")
    assert c["distinct"][i] * 2 == c["nonnull"][i] > 0
    assert sum(c["distinct"]) > 0.95 * sum(c["nonnull"])
