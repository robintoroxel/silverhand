"""Relations: the rules found between two columns, the rows that break them, and what sets those apart."""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from silverhand_backend import relations as rel
from silverhand_backend.store import Store

TZ = "UTC"
N = 6000


@pytest.fixture(scope="module")
def frame() -> pd.DataFrame:
    """Sixty days of a hundred orders. Days 30 and 31: the web orders of shop "b" were paid before they were made, by 2 h.
    Days 40 to 42: depot 7 stands in another city."""
    ts = pd.date_range("2026-01-01", periods=N, freq="864s")
    d = pd.DataFrame({"id": range(N), "made_at": ts, "paid_at": ts + pd.to_timedelta([5 + i % 50 for i in range(N)], unit="min"),
                      "sent_at": ts + pd.Timedelta(days=1), "due": (ts + pd.Timedelta(hours=1)).normalize(), "depot": [i % 12 for i in range(N)],
                      "shop": ["abc"[i // 12 % 3] for i in range(N)], "amount": [float(i % 97) for i in range(N)]})
    d["city"] = "city " + (d["depot"] // 2).astype(str)
    day = (d["made_at"] - ts[0]).dt.days
    early = day.isin([30, 31]) & (d["shop"] == "b")
    d.loc[early, "paid_at"] = d.loc[early, "made_at"] - pd.Timedelta(hours=2)
    d.loc[day.between(40, 42) & (d["depot"] == 7), "city"] = "elsewhere"
    d.loc[5, "paid_at"] = pd.NaT
    return d


def make(d: pd.DataFrame, at: Path) -> Store:
    (at / "silver").mkdir()
    d.to_parquet(at / "silver" / "t.parquet")
    (at / "meta.json").write_text(json.dumps({"reporting_tz": "UTC", "tables": {"t": {"x": "made_at", "key": ["id"], "ids": ["id"], "log": []}}}))
    return Store(at)


@pytest.fixture(scope="module")
def store(frame: pd.DataFrame, tmp_path_factory: pytest.TempPathFactory) -> Store:
    return make(frame, tmp_path_factory.mktemp("rel"))


@pytest.fixture(scope="module")
def found(store: Store) -> dict[tuple[str, str, str], dict]:
    return {(m["kind"], m["a"], m["b"]): m for m in rel.profile(store, TZ)["relations"]}


def test_only_the_rules_that_say_something_are_found(found: dict) -> None:
    # not made_at ≤ sent_at (it follows from the two through paid_at), nothing by the key, the shop or an amount
    assert set(found) == {("order", "made_at", "paid_at"), ("order", "paid_at", "sent_at"), ("order", "paid_at", "due"), ("order", "due", "sent_at"),
                          ("lookup", "depot", "city")}
    # `due` holds days: it lies before the hours of its own day, and that breaks nothing
    m = found["order", "paid_at", "due"]
    assert m["by_day"] and not m["broken"]


def test_an_order_that_breaks(found: dict, frame: pd.DataFrame) -> None:
    m = found["order", "made_at", "paid_at"]
    n = int((frame["made_at"] > frame["paid_at"]).sum())
    assert (m["rows"], m["broken"]) == (N - 1, n) and n > 50
    assert {b: k for b, k in zip(m["buckets"], m["breaks"]) if k}.keys() == {"2026-01-31", "2026-02-01"}
    assert (m["window"], m["last"]) == ({"from": "2026-01-31", "to": "2026-02-01", "share": 1.0}, "2026-02-01")
    assert m["off"] == {"median": 7_200_000.0, "max": 7_200_000.0, "always": [7_200_000.0]}
    # against the other rows of those two days, where nobody is of shop b
    assert m["fields"][0] == {"column": "shop", "op": "in", "value": "b", "bad": 1.0, "others": 0.0}
    s = m["scope"]
    assert s["where"] == [{"column": "shop", "op": "in", "values": ["b"]}] and s["rows"] == s["broken"] == n


def test_a_lookup_that_breaks(found: dict) -> None:
    m = found["lookup", "depot", "city"]
    assert m["broken"] == sum(m["breaks"]) and m["window"] and m["window"]["from"] == "2026-02-10"
    assert m["off"] == {"kinds": 1, "top": {"a": "7", "b": "elsewhere", "usual": "city 3", "share": 1.0}}
    assert (m["fields"][0]["column"], m["fields"][0]["value"], m["fields"][0]["bad"]) == ("depot", 7, 1.0)


def test_rules_that_hold_come_last(store: Store) -> None:
    broken = [m["broken"] > 0 for m in rel.profile(store, TZ)["relations"]]
    assert broken == sorted(broken, reverse=True)


def test_a_rule_too_many_rows_break_is_none(frame: pd.DataFrame, tmp_path: Path) -> None:
    d = frame.copy()
    d.loc[d.index % 10 == 0, "city"] = "elsewhere"
    s = make(d, tmp_path)
    assert not [m for m in rel.profile(s, TZ)["relations"] if m["kind"] == "lookup"]


def test_example_rows_show_both_sides(store: Store) -> None:
    t = store.table("t")
    r = rel.rows(store, t, "order", "made_at", "paid_at", False, TZ, "2026-01-31")
    a, b = r["columns"].index("made_at"), r["columns"].index("paid_at")
    assert len(r["rows"]) == rel.MANY and sum(x["bad"] for x in r["rows"]) == rel.BROKEN
    assert all((x["cells"][a] > x["cells"][b]) == x["bad"] for x in r["rows"])
    assert [x["cells"][a] for x in r["rows"]] == sorted(x["cells"][a] for x in r["rows"])
    r = rel.rows(store, t, "lookup", "depot", "city", False, TZ, "2026-02-10")
    assert {x["usual"] for x in r["rows"] if x["bad"]} == {"city 3"}
    r = rel.rows(store, t, "order", "made_at", "paid_at", False, TZ, "2026-01-05")  # a day nothing breaks: only others
    assert len(r["rows"]) == rel.MANY and not any(x["bad"] for x in r["rows"])


def test_the_shortest_time_that_holds_most() -> None:
    import numpy as np

    assert rel._window(np.array([0, 1, 0, 0, 0, 40, 50, 0, 0, 1])) == (5, 7)
    assert rel._window(np.array([5] * 10)) is None  # spread over the whole time
    assert rel._window(np.array([0, 3, 0, 0])) is None  # too few


def test_api(data_dir: Path) -> None:
    from silverhand_backend import main

    c = TestClient(main.app)
    r = c.get("/api/relations").json()
    assert ("invoices", "lookup", "country", "currency") in {(m["table"], m["kind"], m["a"], m["b"]) for m in r["relations"]}
    m = next(m for m in r["relations"] if m["table"] == "invoices")
    x = c.get("/api/relations/invoices/rows", params={"kind": m["kind"], "a": m["a"], "b": m["b"], "on": m["buckets"][len(m["buckets"]) // 2]})
    assert x.status_code == 200 and x.json()["columns"]
    bad = {"kind": "order", "a": "country", "b": "currency", "on": "2026-10-01"}
    assert c.get("/api/relations/invoices/rows", params=bad).status_code == 400
    assert c.get("/api/relations/nope/rows", params=bad).status_code == 404
