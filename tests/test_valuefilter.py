"""The value filter on Value Shapes: a number column's histogram on its axis, and what bands of conditions match."""

from __future__ import annotations

from pathlib import Path

import pytest

from silverhand.rules import check_rule
from silverhand_backend import issues, valuefilter as vf
from silverhand_backend.store import Store

TZ = "Europe/Berlin"


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def count(s: Store, sql: str) -> int:
    return int(s.df(f"SELECT count(*) n FROM orders WHERE {sql}")["n"].iloc[0])


def test_histogram_keeps_the_extremes_in_view(store: Store) -> None:
    t = store.table("orders")
    h = vf.histogram(store, t, "amount", TZ)
    ax = h["axis"]
    assert sum(h["hist"]) == h["values"] == count(store, "isfinite(amount)")
    assert h["nulls"] == h["rows"] - h["values"]
    # the -999999 placeholders lie far below the usual range: a tail of their own, at the left edge
    assert ax["min"] == -999999 and ax["tl"] > 0 and ax["lo"] > -1000
    assert h["hist"][0] == count(store, "amount = -999999")
    # most values in the middle part of the axis
    a, b = int(ax["tl"] * vf.BINS), int((1 - ax["tr"]) * vf.BINS)
    assert sum(h["hist"][a:b]) > 0.99 * h["values"]
    assert h["top"] and all(n >= m for (_, n), (_, m) in zip(h["top"], h["top"][1:]))


def test_axis_without_tails(store: Store) -> None:
    t = store.table("orders")
    ax = vf.axis(store, t, next(c for c in t.columns if c.name == "discount_pct"), TZ)
    assert ax is not None and ax.tl == ax.tr == 0  # no value beyond the usual range: the middle is all of it
    assert "CASE" not in ax.sql("v")


def test_only_number_columns(store: Store) -> None:
    t = store.table("orders")
    with pytest.raises(ValueError):
        vf.histogram(store, t, "status", TZ)
    with pytest.raises(KeyError):
        vf.histogram(store, t, "nope", TZ)


def test_bands_match_what_their_predicates_say(store: Store) -> None:
    t = store.table("orders")
    bands = [
        {"kind": "notch", "value": -999999},
        {"kind": "high", "value": 5000, "start": "2026-11-01T00:00:00", "end": "2026-12-01T00:00:00"},
        {"kind": "band", "lo": 2000, "hi": 1000, "where": [{"column": "source_system", "op": "in", "values": ["legacy_pos"]}]},
        {"kind": "low", "value": -999999, "on": False},  # the same rows as the notch, switched off
    ]
    p = vf.preview(store, t, "amount", bands, 1, TZ)
    notch, high, band, low = p["predicates"]
    assert notch == {"table": "orders", "where": [{"column": "amount", "op": "eq", "value": -999999}]}
    assert high["time"] == {"column": "order_ts", "start": "2026-11-01T00:00:00", "end": "2026-12-01T00:00:00"}
    assert high["value"] == {"column": "amount", "lo": 5000, "hi": None}
    assert band["value"] == {"column": "amount", "lo": 1000, "hi": 2000}  # edges in order
    assert p["matches"][0] == count(store, "amount = -999999") > 0
    assert p["matches"][1] == count(store, "amount >= 5000 AND order_ts >= TIMESTAMP '2026-11-01' AND order_ts < TIMESTAMP '2026-12-01'") > 0
    assert p["matches"][2] == count(store, "amount BETWEEN 1000 AND 2000 AND source_system = 'legacy_pos'")
    assert p["matches"][3] == p["matches"][0]  # counted even while off, but it sets nothing to NULL
    assert [sum(x) for x in p["periods"]] == p["matches"]
    # what each band judges among: every value for the notch, the window's for the high cut, the segment's for the band
    # (in the page's periods: the orders dated 1970-01-01, a placeholder, are in none)
    assert sum(p["among"][0]) == count(store, "isfinite(amount) AND order_ts > TIMESTAMP '2000-01-01'")
    assert sum(p["among"][1]) == count(store, "isfinite(amount) AND order_ts >= TIMESTAMP '2026-11-01' AND order_ts < TIMESTAMP '2026-12-01'")
    assert sum(p["among"][2]) == count(store, "isfinite(amount) AND source_system = 'legacy_pos' AND order_ts > TIMESTAMP '2000-01-01'")
    assert all(m <= a for x, y in zip(p["periods"], p["among"]) for m, a in zip(x, y))

    # each row once on the axis, with the first band that takes it; the band switched off takes none
    on = p["matches"][0] + p["matches"][1] + p["matches"][2] - count(
        store, "amount BETWEEN 1000 AND 2000 AND source_system = 'legacy_pos' AND amount >= 5000")
    assert sum(n for _, _, n in p["hist"]) == on
    assert {k for _, k, _ in p["hist"]} <= {0, 1, 2}
    st = p["stats"]
    assert st["after"]["values"] == st["before"]["values"] - on
    assert st["before"]["min"] == -999999 and st["after"]["min"] > -999999


def test_edges_are_the_rows_next_to_them(store: Store) -> None:
    t = store.table("orders")
    p = vf.preview(store, t, "amount", [{"kind": "high", "value": 5000}], 0, TZ)
    inside, outside = p["near"]
    assert inside["inside"] and not outside["inside"]
    assert inside["rows"] and all(v >= 5000 for v, _ in inside["rows"])
    assert outside["rows"] and all(v < 5000 for v, _ in outside["rows"])
    assert [v for v, _ in inside["rows"]] == sorted(v for v, _ in inside["rows"])  # nearest first
    assert [v for v, _ in outside["rows"]] == sorted((v for v, _ in outside["rows"]), reverse=True)

    p = vf.preview(store, t, "amount", [{"kind": "notch", "value": -999999}], 0, TZ)
    exact, around = p["near"]
    assert exact["rows"] and all(v == -999999 for v, _ in exact["rows"])
    assert around["counts"] and around["rows"] and all(v != -999999 for v, _ in around["rows"])


def test_band_predicates_make_valid_rule_files(store: Store) -> None:
    t = store.table("orders")
    bands = [{"kind": "notch", "value": -999999}, {"kind": "high", "value": 5000, "start": "2026-11-01T00:00:00", "end": None},
             {"kind": "band", "lo": 1, "hi": 2, "where": [{"column": "source_system", "op": "in", "values": ["web"]}]}]
    for k, b in enumerate(bands):
        doc = issues.rule_doc(rule_id=f"orders-amount-{k}", title="t", description="", issue=None, dataset="warehouse", table="orders",
                              scope="standing", predicate=vf.predicate(t, "amount", b), countermeasure={"kind": "set_null", "params": {"columns": ["amount"]}})
        assert check_rule(doc) == [], doc


@pytest.mark.parametrize("band", [{"kind": "wat"}, {"kind": "high"}, {"kind": "band", "lo": 1}, {"kind": "notch", "value": 1, "where": [{"column": "nope", "op": "in", "values": [1]}]}])
def test_bad_bands(store: Store, band: dict) -> None:
    with pytest.raises(ValueError):
        vf.preview(store, store.table("orders"), "amount", [band], None, TZ)


def test_api(data_dir: Path) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend.main import app

    c = TestClient(app)
    h = c.get("/api/values/orders/amount").json()
    assert h["axis"]["tl"] > 0 and len(h["hist"]) == h["bins"]
    assert c.get("/api/values/orders/status").status_code == 400
    assert c.get("/api/values/orders/nope").status_code == 404
    r = c.post("/api/values/preview", json={"table": "orders", "column": "amount", "bands": [{"kind": "notch", "value": -999999}], "focus": 0})
    assert r.status_code == 200 and r.json()["matches"][0] == h["hist"][0]
    assert c.post("/api/values/preview", json={"table": "orders", "column": "amount", "bands": [{"kind": "x"}]}).status_code == 400
    assert c.post("/api/values/preview", json={"table": "orders", "column": "amount", "bands": [{"kind": "high", "value": 1}] * 9}).status_code == 400


def test_nearest_lands_on_a_value(store: Store) -> None:
    t = store.table("orders")
    v = vf.nearest(store, t, "amount", 1234.567)
    assert v is not None and count(store, f"amount = {v}") > 0
    d = abs(v - 1234.567)
    assert count(store, f"abs(CAST(amount AS DOUBLE) - 1234.567) < {d} - 1e-9") == 0
    assert vf.nearest(store, t, "amount", -5e6) == -999999
    with pytest.raises(ValueError):
        vf.nearest(store, t, "amount", float("nan"))
