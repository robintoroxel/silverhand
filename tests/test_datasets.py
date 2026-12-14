"""The alternative datasets: each one generates, its planted anomalies are found by the tests meant for them,
its findings are dominated by the families it was built for, and the UI can switch between datasets."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from silverhand_backend import context, scan
from silverhand_backend.datasets import Registry
from silverhand_backend.evaluate import ALIAS, evaluate, matches
from silverhand_backend.store import Store
from silverhand_synth import atelier, freight, stream

NEW_FAMILIES = {"key reuse", "column order", "rules", "references", "sequence", "column swap", "time precision", "digits", "pile-up",
                "distinct values", "clock shift", "relation"}


@pytest.fixture(scope="module")
def root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    r = tmp_path_factory.mktemp("datasets")
    atelier.generate(r / "atelier")
    freight.generate(r / "freight")
    return r


@pytest.fixture(scope="module")
def scanned(root: Path) -> dict[str, tuple[Store, list[dict], str]]:
    out = {}
    for name in ("atelier", "freight"):
        d = root / name
        tz = json.loads((d / "meta.json").read_text()).get("reporting_tz", "UTC")
        store = Store(d)
        out[name] = (store, scan.run_scan(store, tz), tz)
    return out


@pytest.mark.parametrize("name", ["atelier", "freight"])
def test_planted_found_by_intended_test(root: Path, scanned: dict, name: str) -> None:
    store, findings, _ = scanned[name]
    r = evaluate(root / name, findings=findings, store=store)
    missed = [a["id"] for a in r["anomalies"] if not a["expected_hit"]]
    assert not missed, f"{name}: not found by the intended test: {missed}"
    assert len(r["unmatched"]) <= 3, r["unmatched"]
    # decoys are real changes (a closure, a price increase): they may show, but must not flood the list
    truth = json.loads((root / name / "truth.json").read_text())
    decoy_only = [f for f in findings if any(matches(f, d) for d in truth["decoys"]) and not any(matches(f, a) for a in truth["anomalies"])]
    assert len(decoy_only) <= 6, [f["text"] for f in decoy_only]


@pytest.mark.parametrize("name", ["atelier", "freight"])
def test_new_families_dominate(root: Path, scanned: dict, name: str) -> None:
    """The new datasets are about what the warehouse does not stress: most of their planted anomalies are
    caught by tests learned from the data (rules, orders, references, precision, relations)."""
    store, findings, _ = scanned[name]
    r = evaluate(root / name, findings=findings, store=store)
    new = NEW_FAMILIES
    by_new = [a["id"] for a in r["anomalies"] if set(a["by"]) & new and any(ALIAS.get(d, d) in new for d in a["expected"])]
    assert len(by_new) >= len(r["anomalies"]) / 2, by_new


@pytest.mark.parametrize("name", ["atelier", "freight"])
def test_every_finding_has_a_detail_view(scanned: dict, name: str) -> None:
    store, findings, tz = scanned[name]
    for f in findings:
        c = context.finding_context(store, f, tz)
        assert c["examples"]["columns"], f["text"]
        context.finding_relations(store, f, findings, tz)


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
