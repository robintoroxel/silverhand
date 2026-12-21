"""Segments: a table's rows that match a few clauses, as a table of their own, and what a table can be split by."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from silverhand_backend import loom, segments, shapes
from silverhand_backend.counts import count_cells
from silverhand_backend.store import Store

TZ = "Europe/Berlin"


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def test_splits_are_categories_not_keys_measures_or_ids_of_their_own(store: Store) -> None:
    by = {s["column"]: s for s in segments.splits(store, store.table("orders"))}
    assert "source_system" in by and "status" in by
    t = store.table("orders")
    assert not set(by) & ({t.x, *t.key})
    assert "amount" not in by  # a measure, not a segment
    src = by["source_system"]
    assert src["distinct"] == len(src["values"]) and sum(v["n"] for v in src["values"]) + src["nulls"] == t.rows
    assert [v["n"] for v in src["values"]] == sorted((v["n"] for v in src["values"]), reverse=True)


def test_a_segment_counts_its_own_rows_on_its_tables_grid(store: Store) -> None:
    t = store.table("orders")
    split = next(s for s in segments.splits(store, t) if s["column"] == "source_system")
    whole = count_cells(store, t, "day", TZ)
    parts = []
    for v in split["values"]:
        seg = segments.view(store, t, [{"column": "source_system", "op": "in", "values": [v["value"]]}])
        assert seg.rows == v["n"] and (seg.x_min, seg.x_max) == (t.x_min, t.x_max)
        c = count_cells(store, seg, "day", TZ)
        assert c["starts"] == whole["starts"]
        parts.append(c["tracks"]["__rows"]["n"])
    # the parts add up to the table, day by day (no source_system is empty in the synthetic data)
    assert [sum(x) for x in zip(*parts)] == whole["tracks"]["__rows"]["n"]
    # the same condition is the same view
    w = [{"column": "source_system", "op": "in", "values": [split["values"][0]["value"]]}]
    assert segments.view(store, t, w).name == segments.view(store, t, w).name


def test_the_rest_of_a_split_and_the_pages_on_a_segment(store: Store) -> None:
    t = store.table("orders")
    top = [v["value"] for v in next(s for s in segments.splits(store, t) if s["column"] == "status")["values"][:2]]
    rest = segments.view(store, t, [{"column": "status", "op": "not_in", "values": top}])
    assert 0 < rest.rows < t.rows
    g = loom.loom(store, TZ, [rest])
    full = loom.loom(store, TZ)
    assert len(g["tables"]) == 1 and (g["monday"], g["weeks"]) == (full["monday"], full["weeks"])
    assert sum(g["tables"][0]["n"]) <= sum(next(x for x in full["tables"] if x["name"] == "orders")["n"])
    p = shapes.profile(store, TZ, [rest])
    assert p["labels"] == shapes.profile(store, TZ, [store.table("customers")])["labels"]
    assert {c["column"] for c in p["columns"]} == {c.name for c in t.columns}


def test_api_segments(data_dir: Path) -> None:
    from silverhand_backend.main import app

    c = TestClient(app)
    cols = c.get("/api/segments/orders").json()["columns"]
    v = next(s for s in cols if s["column"] == "source_system")["values"][0]
    where = json.dumps([{"column": "source_system", "op": "in", "values": [v["value"]]}])
    day = c.get("/api/counts/orders", params={"grain": "day", "where": where}).json()
    assert day["table"] == "orders" and sum(day["tracks"]["__rows"]["n"]) <= v["n"]
    assert c.get("/api/loom/orders", params={"where": where}).json()["tables"][0]["name"] == "orders"
    assert all(x["table"] == "orders" for x in c.get("/api/shapes/orders", params={"where": where}).json()["columns"])
    assert c.get("/api/counts/orders/grain", params={"step": 60, "where": where}).status_code == 200
    bad = json.dumps([{"column": "no_such_column", "op": "in", "values": [1]}])
    assert c.get("/api/counts/orders", params={"where": bad}).status_code == 400
