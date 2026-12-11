"""The synthetic ground truth makes the system testable:
(a) does a selection on a planted range rank the right column first, and
(b) does ``apply`` remove the anomaly once its countermeasure is deployed?
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

import silverhand as sh
from silverhand.apply import APPLIED_COL, FLAGS_COL
from silverhand_backend import stats
from silverhand_backend.store import Store


@pytest.fixture(scope="module")
def store(data_dir: Path) -> Store:
    return Store(data_dir)


def test_truth_shape(truth: dict) -> None:
    assert len(truth["anomalies"]) >= 15
    assert len(truth["decoys"]) >= 3
    assert len({a["id"] for a in truth["anomalies"]}) == len(truth["anomalies"])
    for a in truth["anomalies"]:
        assert a["rows_affected"] > 0, a["id"]


def test_contrast_ranks_planted_column_first(store: Store, truth: dict) -> None:
    misses = []
    for a in truth["anomalies"]:
        if not a.get("expect_top"):
            continue
        res = stats.contrast(store, a["predicate"])
        cols = [r["column"] for r in res["rows"] if not r["column"].startswith("(")]
        if cols[0] != a["expect_top"]:
            misses.append((a["id"], a["expect_top"], cols[:3]))
    assert not misses


def test_row_level_anomalies_rank_first(store: Store, truth: dict) -> None:
    by_id = {a["id"]: a for a in truth["anomalies"]}
    top = stats.contrast(store, by_id["A04"]["predicate"])["rows"][0]
    assert top["column"] == "(duplicate keys)"
    top = stats.contrast(store, by_id["A05"]["predicate"])["rows"][0]
    assert top["column"] == "(row rate / h)"


def test_q_catches_correlation_break(store: Store, truth: dict) -> None:
    a = next(x for x in truth["anomalies"] if x["type"] == "correlation_break")
    res = stats.pca(store, a["predicate"])
    w = {x["name"]: x for x in res["windows"]}
    assert w["selected"]["share_q"] > 0.5
    assert w["before"]["share_q"] < 0.1
    assert w["selected"]["share_t2"] < 0.2  # marginals look normal: it's the relationship that broke


def test_heatwave_decoy_is_t2_not_q(store: Store, truth: dict) -> None:
    d = next(x for x in truth["decoys"] if x["id"] == "D03")
    # devices without the A13 recalibration (+5 °C on dev-01..06 from Nov 19, inside the reference)
    clean = [f"dev-{i:02d}" for i in range(7, 13)]
    res = stats.pca(store, {**d["predicate"], "where": [{"column": "device_id", "op": "in", "values": clean}]})
    w = {x["name"]: x for x in res["windows"]}
    # off the usual operating point (T²) but on the usual correlation structure (Q stays low)
    assert w["selected"]["share_t2"] > 0.2
    assert w["selected"]["share_t2"] > 2 * w["selected"]["share_q"]
    assert w["selected"]["share_q"] < 0.1


# --------------------------------------------------------------------- apply
@pytest.fixture(scope="module")
def deployed(data_dir: Path, truth: dict, tmp_path_factory: pytest.TempPathFactory) -> sh.Context:
    ctrl = sh.Control(tmp_path_factory.mktemp("ctl") / "control.sqlite")
    for a in truth["anomalies"]:
        if not a["countermeasure"]:
            continue
        rec = ctrl.create_anomaly(
            table_name=a["table"], columns=a["columns"], predicate=a["predicate"], title=a["id"],
            countermeasure=a["countermeasure"],
        )
        ctrl.set_status(rec["anomaly_id"], "confirmed")
        ctrl.set_status(rec["anomaly_id"], "deployed")
    return sh.Context(ctrl)


def _key(table: str) -> list[str]:
    return {"orders": ["order_id"], "customers": ["customer_id"], "sensor_readings": ["device_id", "ts"]}[table]


@pytest.mark.parametrize("table", ["orders", "customers", "sensor_readings"])
def test_apply_removes_planted_anomalies(data_dir: Path, truth: dict, deployed: sh.Context, table: str) -> None:
    raw = pd.read_parquet(data_dir / "raw" / f"{table}.parquet")
    clean = pd.read_parquet(data_dir / "clean" / f"{table}.parquet")
    out, report = deployed.apply(raw, table=table, log=False)
    key = _key(table)

    for a in (x for x in truth["anomalies"] if x["table"] == table and x["countermeasure"]):
        kind = a["countermeasure"]["kind"]
        params = a["countermeasure"]["params"]
        hit = raw.loc[sh.mask(raw, a["predicate"])]
        assert len(hit), a["id"]
        if kind in ("quarantine", "drop"):
            assert sh.mask(out, a["predicate"]).sum() == 0, a["id"]
            continue
        if kind == "dedupe":
            assert not out.duplicated(subset=params["keys"]).any(), a["id"]
            # whatever survives that clean doesn't have must be a row kept on purpose and flagged (e.g. A20)
            extra = out.merge(clean[key], on=key, how="left", indicator=True).query("_merge == 'left_only'")
            assert (extra[FLAGS_COL].fillna("") != "").all(), a["id"]
            continue
        got = out.merge(hit[key], on=key, how="inner").drop_duplicates(subset=key)
        if kind == "flag":
            assert got[FLAGS_COL].str.contains(params["flag"], regex=False).all(), a["id"]
            continue
        if kind == "set_null":
            for c in params["columns"]:
                assert got[c].isna().all(), (a["id"], c)
            continue
        cols = params.get("columns") or [params["column"]]
        ref = clean.merge(got[key], on=key, how="inner").set_index(key).sort_index()
        g = got.set_index(key).sort_index().loc[ref.index]
        for c in cols:
            if kind == "impute":  # a reference median, not the lost value: close is good enough
                assert g[c].notna().all(), a["id"]
                assert (g[c].astype(float) - ref[c].astype(float)).abs().median() < 5, a["id"]
            elif kind == "map_values":
                assert (g[c] == ref[c]).all(), (a["id"], c, g[c][g[c] != ref[c]].unique()[:5])
            else:
                np.testing.assert_allclose(g[c].astype(float), ref[c].astype(float), rtol=1e-6, atol=1e-6,
                                           err_msg=f"{a['id']} {c}")

    assert report.rows_out == len(out)


@pytest.mark.parametrize("table", ["orders", "customers", "sensor_readings"])
def test_apply_is_idempotent(data_dir: Path, deployed: sh.Context, table: str) -> None:
    raw = pd.read_parquet(data_dir / "raw" / f"{table}.parquet")
    once, _ = deployed.apply(raw, table=table, log=False)
    twice, report = deployed.apply(once, table=table, log=False)
    assert report.total_touched() == 0
    pd.testing.assert_frame_equal(once, twice)


def test_untouched_rows_are_unchanged(data_dir: Path, deployed: sh.Context) -> None:
    raw = pd.read_parquet(data_dir / "raw" / "sensor_readings.parquet")
    out, _ = deployed.apply(raw, table="sensor_readings", log=False)
    untouched = out[out[APPLIED_COL] == ""].drop(columns=[APPLIED_COL, FLAGS_COL])
    merged = untouched.merge(raw, on=["device_id", "ts"], suffixes=("", "_raw"))
    for c in ("temperature", "pressure", "humidity", "power"):
        pd.testing.assert_series_equal(merged[c], merged[f"{c}_raw"], check_names=False)
