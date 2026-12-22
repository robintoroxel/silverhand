"""Duplicates: which rows share a key, what differs among them, and that the planted ones are told apart."""

from __future__ import annotations

from pathlib import Path

import json

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from silverhand_backend import duplicates as dup
from silverhand_backend.store import Store

TZ = "UTC"


@pytest.fixture(scope="module")
def store(tmp_path_factory: pytest.TempPathFactory) -> Store:
    """Ten readings a day for ten days, plus: 3 exact copies on day 2, 2 loaded again later on day 4, one other value
    under a used key on day 6, and two rows without an id."""
    d: Path = tmp_path_factory.mktemp("dup")
    (d / "silver").mkdir()
    base = [{"id": i, "ts": pd.Timestamp("2026-01-01") + pd.Timedelta(hours=2.4 * i), "sensor": f"s{i % 5}", "v": float(i), "note": None,
             "loaded_at": pd.Timestamp("2026-02-01")} for i in range(100)]
    copies = [dict(base[i]) for i in (20, 21, 22)]
    again = [{**base[i], "loaded_at": pd.Timestamp("2026-02-09")} for i in (40, 41)]
    clash = [{**base[60], "v": -1.0}]
    no_id = [{**base[80], "id": None}, {**base[80], "id": None}]
    df = pd.DataFrame(base + copies + again + clash + no_id)
    df["id"] = df["id"].astype("Int64")
    df["note"] = df["note"].astype("string")
    df.to_parquet(d / "silver" / "t.parquet")
    (d / "meta.json").write_text(json.dumps({"reporting_tz": "UTC", "tables": {"t": {"x": "ts", "key": ["id"], "ids": ["id"], "log": []}}}))
    return Store(d)


def look(store: Store, key: list[str], **kw):
    return dup.look(store, store.table("t"), key, TZ, **kw)


def test_duplicates_are_sorted_by_what_differs(store: Store) -> None:
    r = look(store, ["id"])
    assert (r["groups"], r["extra"], r["empty"], r["broad"]) == (6, 6, 2, False)
    assert {tuple(p["columns"]): p["extra"] for p in r["patterns"]} == {(): 3, ("loaded_at",): 2, ("v",): 1}
    assert sum(r["counts"]) == r["rows"] == 108
    assert {b: n for b, n in zip(r["buckets"], r["dupes"]) if n} == {"2026-01-03": 3, "2026-01-05": 2, "2026-01-07": 1}
    assert r["shown"]["differs"] == {"ts": 0, "sensor": 0, "v": 1, "note": 0, "loaded_at": 2}
    # each group with its rows next to each other
    i = r["columns"].index("id")
    assert all(g["n"] == 2 == len(g["rows"]) and g["rows"][0][i] == g["rows"][1][i] for g in r["sample"])


def test_a_pattern_or_a_day_keeps_to_its_groups(store: Store) -> None:
    p = next(p["id"] for p in look(store, ["id"])["patterns"] if p["columns"] == ["v"])
    r = look(store, ["id"], pattern=p)
    assert r["extra"] == 6 and r["shown"]["extra"] == 1 and sum(r["dupes"]) == 1
    assert [g["differs"] for g in r["sample"]] == [["v"]]
    r = look(store, ["id"], on="2026-01-05")
    assert r["shown"]["extra"] == 2 and sum(r["dupes"]) == 6  # the chart keeps every day
    assert look(store, ["id"], limit=2)["shown"]["groups"] == 6 and len(look(store, ["id"], limit=2)["sample"]) == 2


def test_the_time_between_the_rows_of_a_group(store: Store) -> None:
    by = {tuple(g["differs"]): g for g in look(store, ["id"])["sample"]}
    g = by[("loaded_at",)]  # loaded again eight days later; both such groups have the same gap
    assert (g["by"], g["gaps"], g["median"]) == ("loaded_at", [8 * 86_400_000.0], 8 * 86_400_000.0)
    assert (by[("v",)]["by"], by[("v",)]["gaps"], by[("v",)]["median"]) == ("ts", [0.0], 0.0)  # no time differs
    p = {tuple(p["columns"]): p for p in look(store, ["id"])["patterns"]}
    assert (p[("loaded_at",)]["by"], p[("loaded_at",)]["median"]) == ("loaded_at", 8 * 86_400_000.0)
    s = look(store, ["sensor", "note", "loaded_at"])["sample"]
    assert all(g["gaps"] == [] and g["median"] is None for g in s)  # broad: not measured
    # the gap is by the table's own time where that differs, and the median is over all groups of the pattern
    s = look(store, ["v", "loaded_at"])["sample"]
    assert {g["by"] for g in s} == {"ts"} and all(len(g["gaps"]) == len(g["rows"]) - 1 for g in s)


def test_unique_empty_and_broad_keys(store: Store) -> None:
    r = look(store, ["id", "v", "loaded_at", "ts", "sensor", "note"])
    assert r["extra"] == 3  # every column: the exact copies, and not the two rows without an id
    assert look(store, ["ts", "v", "loaded_at"])["extra"] == 5  # without the id: the two rows that have none as well
    r = look(store, [])
    assert r["groups"] == 0 and len(r["example"]) == len(r["columns"])
    assert look(store, ["note"])["groups"] == 0  # always empty: nothing to compare
    r = look(store, ["sensor"])
    assert r["broad"] and r["groups"] == 5 and r["extra"] == 103 and r["shown"] is None and not r["patterns"]
    assert sum(g["n"] for g in r["sample"]) == 108 and all(len(g["rows"]) == dup.ROWS for g in r["sample"])


def test_how_unique_each_column_is_by_itself(store: Store) -> None:
    got = dup.columns(store, store.table("t"))
    # sensor and loaded_at mostly repeat, note is always empty: nothing to say about them
    assert got == {"id": {"repeats": 6, "empty": 2}, "ts": {"repeats": 8, "empty": 0}, "v": {"repeats": 7, "empty": 0}}
    for c, n in got.items():  # what the page finds when that column is the only one chosen
        assert look(store, [c])["extra"] == n["repeats"]


def test_a_unique_column_with_empty_rows(tmp_path: Path) -> None:
    (tmp_path / "silver").mkdir()
    n = 1000
    half = [i // 2 for i in range(n)]  # every value twice: as many repeats as distinct values, the most that is shown
    third = [i // 3 for i in range(n)]
    pd.DataFrame({"ts": pd.date_range("2026-01-01", periods=n, freq="h"), "ref": [None if i < 16 else f"r{i}" for i in range(n)],
                  "once": [f"o{max(i, 1)}" for i in range(n)], "half": half, "third": third, "one": ["x"] + [None] * (n - 1)}).to_parquet(tmp_path / "silver" / "t.parquet")
    (tmp_path / "meta.json").write_text(json.dumps({"reporting_tz": "UTC", "tables": {"t": {"x": "ts", "key": ["ref"], "ids": ["ref"], "log": []}}}))
    s = Store(tmp_path)
    assert dup.columns(s, s.table("t")) == {"ts": {"repeats": 0, "empty": 0}, "ref": {"repeats": 0, "empty": 16},
                                            "once": {"repeats": 1, "empty": 0}, "half": {"repeats": 500, "empty": 0}}


def test_api_finds_the_planted_triple_load(data_dir: Path, truth: dict) -> None:
    from silverhand_backend import main

    a = next(a for a in truth["anomalies"] if a["id"] == "A04")
    c = TestClient(main.app)
    r = c.get("/api/duplicates/orders").json()  # the recorded key
    assert r["key"] == ["order_id"] and r["extra"] == a["rows_affected"]
    assert [p["columns"] for p in r["patterns"]] == [[]] and all(g["n"] == 3 for g in r["sample"])
    w = a["predicate"]["time"]
    assert pd.Timestamp(w["start"]) <= pd.Timestamp(r["shown"]["from"], unit="ms") and pd.Timestamp(r["shown"]["to"], unit="ms") < pd.Timestamp(w["end"])
    seg = json.dumps([{"column": "source_system", "op": "in", "values": [r["sample"][0]["rows"][0][r["columns"].index("source_system")]]}])
    s = c.get("/api/duplicates/orders", params={"where": seg}).json()
    assert s["table"] == "orders" and 0 < s["extra"] <= r["extra"] and s["rows"] < r["rows"]
    assert c.get("/api/duplicates/orders", params={"key": '["nope"]'}).status_code == 400
    assert c.get("/api/duplicates/orders", params={"key": "x"}).status_code == 400
    assert c.get("/api/duplicates/nope").status_code == 404
    # how unique the columns are by themselves, of the table and of the segment
    u = c.get("/api/duplicates/orders/columns").json()
    assert u["table"] == "orders" and u["columns"]["order_id"] == {"repeats": r["extra"], "empty": 0} and "source_system" not in u["columns"]
    assert c.get("/api/duplicates/orders/columns", params={"where": seg}).json()["columns"]["order_id"]["repeats"] == s["extra"]
    assert c.get("/api/duplicates/nope/columns").status_code == 404
