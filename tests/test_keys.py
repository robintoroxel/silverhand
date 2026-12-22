"""Keys over time: which columns are keys and references, the ranges they are cut into, and how their numbering changes."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from silverhand_backend import keys, main
from silverhand_backend.datasets import Registry
from silverhand_backend.store import Store
from silverhand_synth import atelier, freight, inventory, registry, tenants

SCALES = {"atelier": (atelier, 1.0), "freight": (freight, 0.3), "inventory": (inventory, 0.5), "registry": (registry, 1.0), "tenants": (tenants, 0.3)}


def profile(root: Path) -> dict:
    return keys.profile(Store(root), json.loads((root / "meta.json").read_text()).get("reporting_tz", "Europe/Berlin"))


@pytest.fixture(scope="module")
def made(tmp_path_factory: pytest.TempPathFactory, data_dir: Path) -> dict[str, tuple[dict, dict]]:
    r = tmp_path_factory.mktemp("keys")
    out = {"warehouse": data_dir}
    for name, (mod, scale) in SCALES.items():
        mod.generate(r / name, scale=scale)
        out[name] = r / name
    return {n: (profile(p), {a["id"]: a for a in json.loads((p / "truth.json").read_text())["anomalies"]}) for n, p in out.items()}


def col(p: dict, name: str) -> dict:
    return next(c for c in p["columns"] if f"{c['table']}.{c['column']}" == name)


def cells(c: dict) -> np.ndarray:
    return np.array(c["cells"]).reshape(-1, 4)


def ms(t: str) -> float:
    return pd.Timestamp(t, tz="UTC").timestamp() * 1000


@pytest.mark.parametrize("ds,name,aid", [
    ("atelier", "bookings.booking_id", "S01"), ("atelier", "payments.booking_id", "S07"), ("atelier", "payments.payment_id", "S08"),
    ("warehouse", "orders.customer_id", "A09"), ("warehouse", "orders.order_id", "A04"),
    ("tenants", "events.event_id", "T02"), ("registry", "contracts.contract_id", "R07"),
])
def test_planted_anomalies_are_red_where_they_are(made: dict, ds: str, name: str, aid: str) -> None:
    p, truth = made[ds]
    c, a = col(p, name), truth[aid]
    assert c["red"] == a["rows_affected"]
    t = a["predicate"]["time"]
    for i in {i for i, _, _, k in cells(c).tolist() if k}:
        assert p["ends"][i] > ms(t["start"]) and (t["end"] is None or p["starts"][i] < ms(t["end"])), p["labels"][i]


def test_changes_without_red_rows(made: dict) -> None:
    p, truth = made["freight"]
    c = col(p, "shipment_events.event_id")
    assert c["red"] == 0
    [f] = c["findings"]  # F06: a range of its own
    assert (f["what"], f["lo"], f["rows"], p["labels"][f["i"]]) == ("range", 90_000_000, truth["F06"]["rows_affected"], "2026-09-14")
    p, _ = made["atelier"]
    for name in ("bookings.booking_id", "payments.booking_id"):  # S01, and S10: the same restart seen from the payments
        [f] = [f for f in col(p, name)["findings"] if f["what"] == "restart"]
        assert p["labels"][f["i"]] == "2026-10-12" and f["value"] < 100 < 3500 < f["from"], name


def test_nothing_else_is_found(made: dict) -> None:
    got = {(ds, f"{c['table']}.{c['column']}", f["what"]) for ds, (p, _) in made.items() for c in p["columns"] for f in c["findings"]}
    assert got == {
        ("atelier", "bookings.booking_id", "restart"), ("atelier", "payments.booking_id", "restart"), ("atelier", "payments.booking_id", "range"),
        ("freight", "shipment_events.event_id", "range"), ("tenants", "events.event_id", "range"),
        ("warehouse", "orders.order_id", "range"), ("warehouse", "orders.customer_id", "range"),
    }


def test_references(made: dict) -> None:
    got = {(ds, f"{c['table']}.{c['column']}", f"{c['ref']['table']}.{c['ref']['column']}") for ds, (p, _) in made.items() for c in p["columns"] if c["ref"]}
    assert got == {
        ("atelier", "bookings.member_id", "members.member_id"), ("atelier", "payments.booking_id", "bookings.booking_id"),
        ("freight", "shipment_events.shipment_id", "shipments.shipment_id"), ("registry", "contracts.supplier_id", "suppliers.supplier_id"),
        ("warehouse", "orders.customer_id", "customers.customer_id"), ("warehouse", "returns.order_id", "orders.order_id"),
        ("warehouse", "price_changes.product_id", "products.product_id"), ("warehouse", "invoices.customer_id", "customers.customer_id"),
        ("warehouse", "payments.invoice_id", "invoices.invoice_id"),
    }


def test_a_far_range_leaves_the_normal_one_readable(made: dict) -> None:
    for ds, name in (("atelier", "payments.booking_id"), ("warehouse", "orders.customer_id"), ("warehouse", "orders.order_id")):
        c = col(made[ds][0], name)
        low, far = c["bands"]
        assert low["rows"] >= 40 and far["rows"] >= keys.MIN_ROWS and low["hi"] < far["lo"], name
        assert cells(c)[:, 1].max() < low["rows"] + far["rows"]
        assert cells(c)[:, 2].sum() == c["count"] == low["count"] + far["count"]


def test_shapes(made: dict) -> None:
    kind = lambda ds, name: col(made[ds][0], name)["kind"]  # noqa: E731
    assert kind("atelier", "payments.payment_id") == "counter"
    assert kind("atelier", "bookings.member_id") == "spread"
    assert kind("inventory", "stock_snapshot.sku") == "block"
    assert kind("tenants", "events.user_id") == "stripes"


def _store(root: Path, tables: dict[str, tuple[pd.DataFrame, dict]]) -> Store:
    (root / "silver").mkdir(parents=True)
    for n, (df, _) in tables.items():
        df.to_parquet(root / "silver" / f"{n}.parquet", index=False)
    (root / "meta.json").write_text(json.dumps({"tables": {n: m for n, (_, m) in tables.items()}}))
    return Store(root)


def test_two_ranges_throughout_and_another_kind(tmp_path: Path) -> None:
    n = 6000
    t = pd.date_range("2026-01-01", periods=n, freq="30min")
    i = np.arange(n)
    rng = np.random.default_rng(1)
    s = _store(tmp_path / "d", {"a": (pd.DataFrame({
        "ts": t, "two": np.where(i % 2, i, 10_000_000 + i), "changed": np.where(i < n // 2, i, rng.integers(0, n, n)),
        "text": [f"k{x}" for x in i], "part": i + 0.5, "empty": pd.array([None] * n, dtype="Int64"),
    }), {"x": "ts", "key": ["two"], "ids": ["two", "changed", "text", "part", "empty"]})})
    p = keys.profile(s, "UTC")
    assert [c["column"] for c in p["columns"]] == ["two", "changed"]
    two, changed = p["columns"]
    assert two["kind"] == "ranges" and all(b["steady"] for b in two["bands"]) and not two["findings"]
    assert [x["kind"] for x in changed["phases"]] == ["counter", "block"]
    [f] = changed["findings"]
    assert abs(f["i"] - n // 2 // 48) <= 2


def test_small_numbers_are_no_reference(tmp_path: Path) -> None:
    rng = np.random.default_rng(2)
    t = pd.date_range("2026-01-01", periods=5000, freq="h")
    s = _store(tmp_path / "d", {
        "items": (pd.DataFrame({"ts": t, "item": np.arange(1, 5001)}), {"x": "ts", "key": ["item"]}),
        "sparse": (pd.DataFrame({"ts": t, "code": np.arange(1, 5001) * 7919}), {"x": "ts", "key": ["code"]}),
        "sales": (pd.DataFrame({"ts": t, "amount": rng.integers(1, 3000, 5000), "code": rng.integers(1, 5001, 5000) * 7919}), {"x": "ts", "key": []}),
    })
    got = {c["column"]: c["ref"] for c in keys.profile(s, "UTC")["columns"] if c["table"] == "sales"}
    assert set(got) == {"code"} and got["code"]["table"] == "sparse"


def test_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    atelier.generate(tmp_path / "data" / "atelier")
    monkeypatch.setattr(main, "registry", Registry(tmp_path / "data", None))
    c = TestClient(main.app)
    body = c.get("/api/keys").content
    assert col(json.loads(body), "bookings.booking_id")["red"] == 1056
    v = {"subject": "payments.booking_id", "target": "bookings.booking_id", "verdict": "rejected"}
    assert c.get("/api/keys/verdicts").json() == []
    assert c.post("/api/keys/verdicts", json=v).json() == [v]
    assert c.post("/api/keys/verdicts", json={**v, "verdict": "confirmed"}).json() == [{**v, "verdict": "confirmed"}]
    assert c.get("/api/keys").content == body
    assert c.post("/api/keys/verdicts", json={**v, "verdict": None}).json() == []
    assert c.post("/api/keys/verdicts", json={**v, "verdict": "maybe"}).status_code == 422
