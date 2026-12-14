"""Scan: generic tests find the planted anomalies, rank them on one severity scale, and stay quiet elsewhere."""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from silverhand_backend import scan
from silverhand_backend.store import Store


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


@pytest.fixture(scope="module")
def findings(store: Store) -> list[dict]:
    seen: list[tuple[int, int, str | None]] = []
    fs = scan.run_scan(store, "Europe/Berlin", lambda d, t, cur, new: seen.append((d, t, cur)))
    assert seen[-1][0] == seen[-1][1], "progress ends at done == total"
    assert any(cur and "·" in cur for _, _, cur in seen), "progress names the running test"
    return sorted(fs, key=lambda f: -f["severity"])


def _ms(s: str | None, default: str) -> float:
    return pd.Timestamp(s or default).value / 1e6


def _hits(f: dict, truth: dict) -> set[str]:
    out = set()
    for a in truth["anomalies"] + truth["decoys"]:
        w = (a.get("predicate") or {}).get("time")
        if a["table"] != f["table"] or not w:
            continue
        if f["start"] < _ms(w.get("end"), "2100") + 3_600_000 and f["end"] > _ms(w.get("start"), "2000") - 3_600_000:
            out.add(a["id"])
    return out


@pytest.mark.parametrize(
    ("aid", "test", "column", "entity"),
    [
        ("A20", "rows", None, None),  # 40,000 rows in 25 minutes
        ("A22", "rows", None, None),  # a day without sensor rows
        ("A04", "duplicates", None, None),  # a batch loaded three times
        ("A05", "mix", "source_system", None),  # web goes quiet for three hours
        ("A11", "new values", "country", None),  # free-text countries
        ("A15", "nulls", "humidity", "dev-04"),
        ("A16", "spread", "power", "dev-07"),  # a frozen meter (pile-up on the frozen value, its spread folded in)
        ("A18", "level", "humidity", "dev-02"),  # a drifting sensor, relative to the others
        ("A07", "extremes", "amount", None),  # negative amounts
    ],
)
def test_finds_planted_anomaly(findings: list[dict], truth: dict, aid: str, test: str, column: str | None, entity: str | None) -> None:
    def tests(f: dict) -> set[str]:
        return {f["test"]} | {a["test"] for a in f["also"]}

    def entities(f: dict) -> set[str]:
        return set(f["entities"] or []) | {e for a in f["also"] if a["test"] == test for e in (a.get("entities") or [])}

    match = [
        f for f in findings
        if aid in _hits(f, truth) and test in tests(f) and f["column"] == column and (entity is None or entity in entities(f))
    ]
    assert match, f"{aid}: no {test} finding on {column or 'rows'}"


def test_ranked_on_one_scale(findings: list[dict], truth: dict) -> None:
    sev = [f["severity"] for f in findings]
    assert sev == sorted(sev, reverse=True)
    assert min(sev) >= 1
    # the loudest findings are planted anomalies or decoys, not noise
    top = findings[:12]
    assert sum(bool(_hits(f, truth)) for f in top) >= 10
    found = {a for f in findings for a in _hits(f, truth) if a.startswith("A")}
    assert len(found) >= 18, sorted(found)


def test_quiet_months_stay_quiet(findings: list[dict]) -> None:
    """Nothing was planted before November: what fires there is the data's own wildness, and must be rare."""
    early = [f for f in findings if f["end"] < _ms("2026-10-01", "")]
    assert len(early) <= 10, [(f["table"], f["text"]) for f in early]
    assert len(findings) <= 120


def test_findings_are_selectable(findings: list[dict], store: Store) -> None:
    for f in findings:
        p = f["predicate"]
        t = store.table(f["table"])
        assert p["table"] == t.name and p["time"]["column"] == t.x
        assert f["start"] < f["end"]
        assert _ms(p["time"]["start"], "") == f["start"] and _ms(p["time"]["end"], "") == f["end"]
        if f["entities"]:
            assert p["where"] == [{"column": f["entity_column"], "op": "in", "values": f["entities"]}]
        assert f["text"] and f["id"]
    assert len({f["id"] for f in findings}) == len(findings)


def test_baseline_same_slot() -> None:
    x = np.tile(np.arange(7.0), 10)  # weekly pattern
    x[50] = 100
    b = scan._baseline(x, 7)
    assert b[50] == x[43] and np.allclose(b[30:], np.tile(np.arange(7.0), 10)[30:])
    assert not np.isnan(b[:7]).any(), "the first weeks look ahead"


def test_runs_and_hysteresis() -> None:
    f = np.zeros(120, bool)
    f[10:40] = True
    f[45:80] = True  # a 5-bin gap between long runs is bridged
    f[110] = True  # 30 bins on: a separate finding
    assert scan._runs(f) == [(10, 80), (110, 111)]
    strong = np.zeros(10, bool)
    strong[4] = True
    weak = np.array([0, 1, 1, 1, 0, 1, 0, 0, 1, 1], bool)
    assert scan._hyst(strong, weak).tolist() == [0, 1, 1, 1, 1, 1, 0, 0, 0, 0]


def test_job_progress_and_dismissals(tmp_path: Path, store: Store, monkeypatch: pytest.MonkeyPatch) -> None:
    fake = [{"id": "f1", "severity": 3.0}, {"id": "f2", "severity": 30.0}]

    def run(st, tz, progress):
        progress(0, 2, "t · rows", [])
        progress(1, 2, None, fake[:1])
        progress(2, 2, None, fake[1:])
        return fake

    monkeypatch.setattr(scan, "run_scan", run)
    path = tmp_path / "scan.json"
    job = scan.Scan(path)
    assert job.snapshot()["state"] == "idle"
    assert job.start(store, "UTC")
    for _ in range(100):
        if job.snapshot()["state"] != "running":
            break
        time.sleep(0.02)
    s = job.snapshot()
    assert s["state"] == "done" and s["done"] == s["total"] == 2
    assert [f["id"] for f in s["findings"]] == ["f2", "f1"]
    job.dismiss("f1", comment="month-end batch", by="ana")
    again = scan.Scan(path)  # persisted
    assert again.snapshot()["state"] == "done"
    fs = {f["id"]: f for f in again.snapshot()["findings"]}
    assert {k: f["dismissed"] for k, f in fs.items()} == {"f1": True, "f2": False}
    rec = fs["f1"]["dismissal"]
    assert rec["by"] == "ana" and rec["comment"] == "month-end batch" and rec["at"] > 0
    assert fs["f2"]["dismissal"] is None
    again.dismiss("f1", False)
    assert scan.Scan(path).snapshot()["findings"][1]["dismissal"] is None


def test_old_dismissal_list_loads(tmp_path: Path) -> None:
    path = tmp_path / "scan.json"
    path.write_text(json.dumps({"findings": [{"id": "f1", "severity": 2.0}], "finished": 1.0, "dismissed": ["f1"]}))
    f = scan.Scan(path).snapshot()["findings"][0]
    assert f["dismissed"] and f["dismissal"]["by"] == "local"


def test_api(data_dir: Path) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend.main import app

    client = TestClient(app)
    s = client.get("/api/scan").json()
    assert s["state"] in ("idle", "done") and "findings" in s
    r = client.post("/api/scan/findings/abc", json={"dismissed": True, "comment": "known"}).json()
    assert r["dismissed"] and r["dismissal"]["comment"] == "known" and r["dismissal"]["by"] == "local"
    assert client.post("/api/scan/findings/abc", json={"dismissed": False}).json()["dismissal"] is None


@pytest.mark.parametrize("test", list(scan.TEST_LABEL))
def test_context_per_test(findings: list[dict], store: Store, test: str) -> None:
    """The detail view's context: series or quantile fan around the finding, earlier weeks, breakdown, examples."""
    from silverhand_backend.context import finding_context

    f = next((f for f in findings if f["test"] == test), None)
    if f is None:
        pytest.skip(f"no {test} finding in the synthetic data")
    c = finding_context(store, f, "Europe/Berlin")
    assert len(c["t"]) == len(c["t_end"]) > 10
    assert c["t"][0] < f["start"] < f["end"] <= c["t_end"][-1]
    if test in ("level", "spread"):
        assert "fan" in c and len(c["fan"]["p50"]) == len(c["t"])
    else:
        s = c["series"]
        assert len(s["value"]) == len(s["usual"]) == len(c["t"])
    wins = c["weeks"]["windows"]
    this = next(w for w in wins if w["k"] == 0)
    assert this["start"] == f["start"] and any(w["k"] < 0 for w in wins)
    if test in ("rows", "duplicates", "nulls", "extremes", "mix", "new values"):
        earlier = [w["value"] for w in wins if w["k"] < 0 and w["value"] is not None]
        med = float(np.median(earlier))
        # the finding's window stands out from the same window in earlier weeks, in the finding's direction
        assert (this["value"] > med) if f["direction"] == "up" else (this["value"] < med)
    hist = c["history"]["windows"]
    # every week of the data, the finding's own week among them
    assert len(hist) >= 4 and any(w["start"] <= f["start"] < w["end"] for w in hist)
    assert all(w["end"] - w["start"] == c["history"]["step_ms"] for w in hist)
    if test == "rows" and f["direction"] == "down" and this["value"] == 0:
        assert c["examples"]["rows"] == []
    else:
        assert c["examples"]["rows"], c["examples"]["note"]
        assert c["examples"]["columns"][0] == store.table(f["table"]).x


def test_relations_are_measured(findings: list[dict], store: Store) -> None:
    """Shared rows and 'without the other's rows' numbers between overlapping findings of one table."""
    from silverhand_backend.context import finding_relations

    burst = max((f for f in findings if f["test"] == "rows" and f["direction"] == "up"), key=lambda f: f["severity"])
    rels = finding_relations(store, burst, findings, "Europe/Berlin")
    assert rels, "the biggest row burst overlaps other findings on its table"
    by = {f["id"]: f for f in findings}
    for r in rels:
        o = by[r["id"]]
        assert o["table"] == burst["table"] and o["start"] < burst["end"] and o["end"] > burst["start"]
        if "rows" in r:
            assert 0 <= r["rows"]["shared"] <= min(r["rows"]["this"], r["rows"]["other"])
        for key in ("other_without_this", "this_without_other"):
            if key in r:
                w = r[key]
                assert w["n_without"] is not None and (w["lo"] is None or w["lo"] <= w["hi"])
    # leaving the burst's own rows out of the burst leaves nothing
    from silverhand_backend.context import Ctx, _row_set, _without

    c = Ctx(store, store.table(burst["table"]), burst, "Europe/Berlin")
    assert _without(c, _row_set(c))["n_without"] == 0


def test_links_persist(tmp_path: Path) -> None:
    s = scan.Scan(tmp_path / "scan.json")
    s.state["findings"] = [{"id": "a", "severity": 2.0}, {"id": "b", "severity": 1.0}]
    s.link(["a", "b"], "an_1")
    s.link(["b"], None)
    again = scan.Scan(tmp_path / "scan.json")
    got = {f["id"]: f["anomaly_id"] for f in again.snapshot()["findings"]}
    assert got == {"a": "an_1", "b": None}


def test_solo_persists(tmp_path: Path) -> None:
    s = scan.Scan(tmp_path / "scan.json")
    s.state["findings"] = [{"id": "a", "severity": 2.0}, {"id": "b", "severity": 1.0}]
    s.set_solo("a", True)
    got = {f["id"]: f["solo"] for f in scan.Scan(tmp_path / "scan.json").snapshot()["findings"]}
    assert got == {"a": True, "b": False}


def test_usual_share_quotes_earlier_weeks_not_the_floor() -> None:
    """A value never seen in the earlier weeks is said to be absent there, not 'usual' at the test's floor
    (a quarter of the all-time share, which can come from later weeks)."""
    n = np.full(24 * 7 * 8, 50.0)
    k = np.zeros_like(n)
    k[-24 * 7 * 2 + 3] = 30.0  # first appearance, two weeks before the end
    k[-24 * 7:] = 25.0  # then common
    h = scan._rate_test("mix", k, n, 24 * 7, floor_frac=0.25, floor_abs=1e-4, column="c", up=True, down=True, n=n, value="v", valid=n > 0)
    i = len(n) - 24 * 7 * 2 + 3
    text = scan._describe(h, i, i + 1, 1)
    assert "none in the same slot of earlier weeks" in text and "30 of 50" in text
    assert h.exp[i] > 0  # the test itself still uses the floor


def test_window_sample(findings: list[dict], store: Store) -> None:
    from silverhand_backend.context import window_sample

    name = findings[0]["table"]
    tab = store.table(name)
    r = window_sample(store, name, tab.x_min, tab.x_min + 7 * 86_400_000, [])
    assert r["columns"][0] == tab.x and 0 < len(r["rows"]) <= 10 and r["n"] >= len(r["rows"])
