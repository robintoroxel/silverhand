"""The alternative datasets: the big one generates at a sliver of its size, and the UI can switch between datasets."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from silverhand_backend.datasets import Registry
from silverhand_backend.store import Store
from silverhand_synth import atelier, freight, stream


@pytest.fixture(scope="module")
def root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    r = tmp_path_factory.mktemp("datasets")
    atelier.generate(r / "atelier")
    freight.generate(r / "freight")
    return r


def test_stream_small_generates(tmp_path: Path) -> None:
    """At a sliver of its size: the big dataset streams month by month and writes its truth."""
    d = tmp_path / "stream"
    stream.generate(d, scale=0.01)
    truth = json.loads((d / "truth.json").read_text())
    assert {a["id"] for a in truth["anomalies"]} >= {"B01", "B03", "B08", "B09"}
    store = Store(d)
    assert store.table("events").rows > 50_000


def test_registry_and_switch(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend import main

    reg = Registry(root, None)
    assert sorted(d.name for d in reg.all()) == ["atelier", "freight"]
    monkeypatch.setattr(main, "registry", reg)
    client = TestClient(main.app)
    ds = client.get("/api/datasets").json()
    assert {d["name"] for d in ds["datasets"]} == {"atelier", "freight"}
    a = client.get("/api/catalog", headers={"X-Silverhand-Dataset": "atelier"}).json()
    f = client.get("/api/catalog?ds=freight").json()
    assert a["dataset"] == "atelier" and f["dataset"] == "freight"
    assert client.get("/api/catalog", headers={"X-Silverhand-Dataset": "nope"}).status_code == 404
