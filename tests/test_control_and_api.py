from __future__ import annotations

import json
import struct
from pathlib import Path

import pytest

import silverhand as sh


def test_status_workflow(tmp_path: Path) -> None:
    c = sh.Control(tmp_path / "c.sqlite")
    a = c.create_anomaly(table_name="orders", columns=["amount"], predicate={"table": "orders"}, title="t")
    aid = a["anomaly_id"]
    with pytest.raises(sh.TransitionError):
        c.set_status(aid, "deployed")  # must be confirmed first
    c.set_status(aid, "confirmed")
    with pytest.raises(sh.TransitionError):
        c.set_status(aid, "deployed")  # no countermeasure yet
    c.set_countermeasure(aid, "flag", {"flag": "x"})
    c.set_countermeasure(aid, "clip", {"column": "amount", "lo": 0, "hi": 10})
    assert c.get_countermeasure(aid)["version"] == 2
    c.set_status(aid, "deployed")
    with pytest.raises(sh.TransitionError):
        c.set_countermeasure(aid, "drop", {})  # locked while deployed
    assert [cm.kind for cm in c.deployed_countermeasures("orders")] == ["clip"]
    c.set_status(aid, "confirmed", comment="roll back")
    assert c.deployed_countermeasures("orders") == []
    hist = [h["to_status"] for h in c.get_anomaly(aid)["history"]]
    assert hist == ["proposed", "confirmed", "deployed", "confirmed"]
    c.set_status(aid, "rejected")
    with pytest.raises(sh.TransitionError):
        c.set_status(aid, "confirmed")  # a rejected anomaly is reopened as proposed, then reviewed again
    c.set_status(aid, "proposed", comment="reopen")
    assert c.get_anomaly(aid)["status"] == "proposed"


def _unpack(blob: bytes) -> dict:
    (n,) = struct.unpack("<I", blob[:4])
    return json.loads(blob[4 : 4 + n])


def test_api_end_to_end(data_dir: Path, truth: dict) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend.main import app

    client = TestClient(app)
    cat = client.get("/api/catalog").json()
    tables = {t["name"]: t for t in cat["tables"]}
    assert {"orders", "customers", "sensor_readings"} <= set(tables)
    # the catalog tree: several databases, one of them with several schemas
    tree = {(t["database"], t["schema"]) for t in cat["tables"]}
    assert len({d for d, _ in tree}) >= 3
    assert len({s for d, s in tree if d == "shop"}) >= 2
    assert (tables["orders"]["database"], tables["orders"]["schema"]) == ("shop", "sales")

    hdr = _unpack(client.get("/api/tiles/orders", params={"level": 12, "tile": 0}).content)
    assert hdr["bins"] == cat["tile_bins"]
    assert hdr["columns"]["amount"]["fields"] == ["n", "q0", "q1", "q2", "q3", "q4"] + [f"h{k}" for k in range(16)]
    assert hdr["columns"]["status"]["kind"] == "categorical"

    big = _unpack(client.get("/api/raw/sensor_readings", params={"start": 0, "end": 4e12, "limit": 1000}).content)
    assert big["too_many"]

    # example rows of a selection, kept to a segment
    o = tables["orders"]
    span = {"start": o["x_min"], "end": o["x_max"] + 1}
    every = client.get("/api/sample/orders", params=span).json()
    legacy = client.get("/api/sample/orders", params={**span, "limit": 30, "cols": 50,
                                                      "where": json.dumps([{"column": "source_system", "op": "in", "values": ["legacy_pos"]}])}).json()
    assert 0 < legacy["n"] < every["n"] and len(legacy["rows"]) == 30
    i = legacy["columns"].index("source_system")
    assert {r[i] for r in legacy["rows"]} == {"legacy_pos"}
    assert client.get("/api/sample/orders", params={**span, "where": '[{"column": "nope", "op": "is_null"}]'}).status_code == 400

    a = next(x for x in truth["anomalies"] if x["id"] == "A01")
    body = {"table_name": "orders", "columns": a["columns"], "predicate": a["predicate"], "title": "spike",
            "countermeasure": a["countermeasure"]}
    rec = client.post("/api/anomalies", json=body).json()
    aid = rec["anomaly_id"]
    assert rec["status"] == "proposed"
    dry = client.post(f"/api/anomalies/{aid}/dryrun").json()
    assert dry["rows_touched"] == a["rows_affected"]
    assert client.post(f"/api/anomalies/{aid}/status", json={"to": "deployed"}).status_code == 409
    assert client.post(f"/api/anomalies/{aid}/status", json={"to": "confirmed"}).json()["status"] == "confirmed"
    assert client.post(f"/api/anomalies/{aid}/status", json={"to": "deployed"}).json()["status"] == "deployed"
    assert [x["anomaly_id"] for x in client.get("/api/anomalies", params={"status": "deployed"}).json()] == [aid]
