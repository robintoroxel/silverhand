"""The datasets that are not about events: snapshots and history tables (inventory), readings on a fixed grid
(meters), hand-kept Excel uploads (registry), and very unequal tenants with two times per event (tenants).

Each one generates at a reduced scale, every page loads, and the deployed countermeasures do what they say."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

import silverhand as sh
from silverhand.apply import FLAGS_COL
from silverhand_backend import counts
from silverhand_backend.datasets import Registry
from silverhand_backend.store import Store
from silverhand_synth import inventory, meters, registry, tenants

SCALES = {"inventory": (inventory, 0.5), "meters": (meters, 0.4), "registry": (registry, 1.0), "tenants": (tenants, 0.3)}
NAMES = list(SCALES)


@pytest.fixture(scope="module")
def root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    r = tmp_path_factory.mktemp("new-datasets")
    for name, (mod, scale) in SCALES.items():
        mod.generate(r / name, scale=scale)
    return r


@pytest.mark.parametrize("name", NAMES)
def test_generates(root: Path, name: str) -> None:
    d = root / name
    truth = json.loads((d / "truth.json").read_text())
    info = json.loads((d / "dataset.json").read_text())
    ids = [a["id"] for a in truth["anomalies"]]
    assert len(ids) == len(set(ids)) >= 8
    assert truth["decoys"]
    for a in truth["anomalies"]:
        assert a["rows_affected"] > 0, a["id"]
        assert a["predicate"]["time"]["start"] < a["predicate"]["time"]["end"], a["id"]
    assert info["rows"] == sum(len(pd.read_parquet(p)) for p in (d / "raw").glob("*.parquet"))
    for p in (d / "raw").glob("*.parquet"):  # silver starts as raw
        assert (d / "silver" / p.name).read_bytes() == p.read_bytes()


def test_rows_outside_time(root: Path) -> None:
    """The rows Daily Counts cannot place: tenants' events dated a year ahead are strays, registry's upload without
    a time is in the table but in no time range."""
    t = Store(root / "tenants").table("events")
    assert t.strays > 0
    c = Store(root / "registry")
    raw = pd.read_parquet(root / "registry" / "raw" / "contracts.parquet")
    assert raw["uploaded_at"].isna().sum() > 0
    assert c.table("contracts").rows == len(raw)
    n = int(raw["uploaded_at"].isna().sum())
    assert c.table("contracts").undated == n and c.table("contracts").strays == 0
    assert counts.plan(c, "Europe/Berlin")["undated"] == [{"table": "contracts", "n": n}]
    assert counts.count_cells(c, c.table("contracts"), "day", "Europe/Berlin")["undated"] == n


def test_pages_load(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend import main

    monkeypatch.setattr(main, "registry", Registry(root, None))
    client = TestClient(main.app)
    for name in NAMES:
        h = {"X-Silverhand-Dataset": name}
        tables = [t["name"] for t in client.get("/api/catalog", headers=h).json()["tables"]]
        plan = client.get("/api/calendar", headers=h)
        assert plan.status_code == 200, (name, plan.text[:300])
        for t in tables:
            for g in ("day", "hour"):
                r = client.get(f"/api/counts/{t}?grain={g}", headers=h)
                assert r.status_code == 200, (name, t, g, r.text[:300])
            for step in plan.json()["tables"][t]["steps"][:1]:
                r = client.get(f"/api/counts/{t}/grain?step={step}", headers=h)
                assert r.status_code == 200, (name, t, step, r.text[:300])
        for p in ("/api/loom", "/api/shapes"):
            assert client.get(p, headers=h).status_code == 200, (name, p)


@pytest.mark.parametrize("name", NAMES)
def test_countermeasures(root: Path, name: str, tmp_path: Path) -> None:
    d = root / name
    truth = json.loads((d / "truth.json").read_text())
    meta = json.loads((d / "meta.json").read_text())["tables"]
    ctrl = sh.Control(tmp_path / "control.sqlite")
    for a in truth["anomalies"]:
        if a["countermeasure"]:
            rec = ctrl.create_anomaly(table_name=a["table"], columns=a["columns"], predicate=a["predicate"], title=a["id"],
                                      countermeasure=a["countermeasure"])
            ctrl.set_status(rec["anomaly_id"], "confirmed")
            ctrl.set_status(rec["anomaly_id"], "deployed")
    ctx = sh.Context(ctrl)
    for table in {a["table"] for a in truth["anomalies"] if a["countermeasure"]}:
        raw = pd.read_parquet(d / "raw" / f"{table}.parquet")
        clean = pd.read_parquet(d / "clean" / f"{table}.parquet")
        out, _ = ctx.apply(raw, table=table, log=False)
        key = meta[table]["key"]
        for a in (x for x in truth["anomalies"] if x["table"] == table and x["countermeasure"]):
            kind, params = a["countermeasure"]["kind"], a["countermeasure"]["params"]
            hit = raw.loc[sh.mask(raw, a["predicate"])]
            assert len(hit), a["id"]
            if kind == "quarantine":
                assert sh.mask(out, a["predicate"]).sum() == 0, a["id"]
            elif kind == "dedupe":
                assert not out[sh.mask(out, a["predicate"])].duplicated(subset=params["keys"]).any(), a["id"]
            else:
                got = out.merge(hit[key], on=key, how="inner").drop_duplicates(subset=key)
                assert len(got), a["id"]
                if kind == "flag":
                    assert got[FLAGS_COL].str.contains(params["flag"], regex=False).all(), a["id"]
                elif kind == "set_null":
                    assert all(got[c].isna().all() for c in params["columns"]), a["id"]
                elif kind == "map_values":
                    assert got[params["column"]].isin(set(clean[params["column"]])).all(), a["id"]
                elif kind == "scale":
                    ref = clean.merge(got[key], on=key, how="inner").set_index(key).sort_index()
                    g = got.set_index(key).sort_index().loc[ref.index]
                    for c in params["columns"]:
                        np.testing.assert_allclose(g[c].astype(float), ref[c].astype(float), rtol=1e-4, atol=0.01, err_msg=a["id"])
