"""Rule files: the schema, path checks, and applying a rules repo to the planted data."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest
import yaml

import silverhand as sh
from silverhand.rules import check, main

EPOCH_RULE = {
    "schema": "silverhand.rule/v1",
    "id": "orders-epoch-order-ts",
    "title": "order_ts at 1970-01-01 is a placeholder, not a time",
    "issue": 1,
    "dataset": "warehouse",
    "table": "orders",
    "scope": "standing",
    "predicate": {"where": [{"column": "order_ts", "op": "eq", "value": "1970-01-01T00:00:00"}]},
    "countermeasure": {"kind": "set_null", "params": {"columns": ["order_ts"]}},
}


def write(root: Path, rule: dict, path: str | None = None) -> Path:
    p = root / "rules" / (path or f"{rule['dataset']}/{rule['table']}/{rule['id']}.yaml")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(yaml.safe_dump(rule, sort_keys=False))
    return p


def test_epoch_rule_nulls_the_placeholder_order_times(data_dir: Path, tmp_path: Path) -> None:
    write(tmp_path, EPOCH_RULE)
    rules = sh.load_rules(tmp_path, dataset="warehouse")
    raw = pd.read_parquet(data_dir / "raw" / "orders.parquet")
    epoch = (raw["order_ts"] == pd.Timestamp("1970-01-01")).sum()
    assert epoch == 140  # planted by the generator

    out, report = rules.apply(raw, table="orders")
    assert report.total_touched() == 140
    assert (out["order_ts"] == pd.Timestamp("1970-01-01")).sum() == 0
    assert out["order_ts"].isna().sum() == raw["order_ts"].isna().sum() + 140
    assert len(out) == len(raw)

    again, report2 = rules.apply(out, table="orders")
    assert report2.total_touched() == 0  # rows already fixed by this rule are skipped
    pd.testing.assert_frame_equal(again, out)

    other, report3 = rules.apply(raw, table="customers")
    assert report3.entries == []

    log = rules.log_records(report, run_id="r1", applied_at="2026-12-21T00:00:00")
    assert log == [
        {
            "run_id": "r1",
            "applied_at": "2026-12-21T00:00:00",
            "dataset": "warehouse",
            "table": "orders",
            "rule_id": "orders-epoch-order-ts",
            "kind": "set_null",
            "rows_touched": 140,
            "rules_commit": None,  # not a git checkout
        }
    ]


def test_disabled_rules_and_other_datasets_are_left_out(tmp_path: Path) -> None:
    write(tmp_path, {**EPOCH_RULE, "enabled": False})
    write(tmp_path, {**EPOCH_RULE, "dataset": "atelier"})
    rules = sh.load_rules(tmp_path, dataset="warehouse")
    assert rules.rules == []
    assert [r.id for r in rules.skipped] == ["orders-epoch-order-ts"]
    assert [r.dataset for r in sh.load_rules(tmp_path).rules] == ["atelier"]


@pytest.mark.parametrize(
    ("change", "says"),
    [
        ({"schema": "silverhand.rule/v2"}, "schema"),
        ({"scope": "forever"}, "scope"),
        ({"countermeasure": {"kind": "set_null"}}, "countermeasure"),  # no columns
        ({"countermeasure": {"kind": "explode", "params": {}}}, "countermeasure"),
        ({"countermeasure": {"kind": "scale", "params": {"columns": ["amount"]}}}, "countermeasure"),  # no factor/offset
        ({"predicate": {"where": [{"column": "x", "op": "eq"}]}}, "predicate/where/0"),  # eq without value
        ({"id": "Orders Epoch"}, "id"),
        ({"surprise": 1}, "surprise"),
    ],
)
def test_schema_rejects(tmp_path: Path, change: dict, says: str) -> None:
    rule = {**EPOCH_RULE, **change}
    p = tmp_path / "rule.yaml"
    p.write_text(yaml.safe_dump(rule))
    problems = check(p)
    assert problems and says in " ".join(problems), problems


def test_every_countermeasure_kind_has_a_valid_example(tmp_path: Path) -> None:
    examples = {
        "quarantine": None,
        "drop": {},
        "dedupe": {"keys": ["order_id"]},
        "set_null": {"columns": ["amount"]},
        "clip": {"columns": ["amount"], "lo": 0},
        "impute": {"columns": ["amount"], "value": 0, "only_null": True},
        "scale": {"columns": ["amount"], "factor": 0.001},
        "map_values": {"column": "country", "mapping": {"Germany": "DE"}},
        "flag": {"flag": "bulk-import"},
    }
    assert set(examples) == set(sh.KINDS)
    for kind, params in examples.items():
        cm = {"kind": kind} if params is None else {"kind": kind, "params": params}
        write(tmp_path, {**EPOCH_RULE, "id": f"k-{kind.replace('_', '-')}", "countermeasure": cm})
    assert check(tmp_path) == []


def test_path_and_ids_must_agree(tmp_path: Path) -> None:
    write(tmp_path, EPOCH_RULE, path="warehouse/customers/orders-epoch-order-ts.yaml")
    write(tmp_path, {**EPOCH_RULE, "title": "again"}, path="warehouse/orders/orders-epoch-order-ts.yaml")
    write(tmp_path, {**EPOCH_RULE, "id": "copy"}, path="warehouse/orders/copy.yml")
    problems = check(tmp_path)
    assert any("should be at rules/warehouse/orders/orders-epoch-order-ts.yaml" in p for p in problems)
    assert any("already used" in p for p in problems)
    assert any("use .yaml" in p for p in problems)
    with pytest.raises(sh.RuleError):
        sh.load_rules(tmp_path, dataset="warehouse")


def test_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    write(tmp_path, EPOCH_RULE)
    assert main(["check", str(tmp_path)]) == 0
    write(tmp_path, {**EPOCH_RULE, "id": "bad", "scope": "?"})
    assert main(["check", str(tmp_path)]) == 1
    assert "bad.yaml" in capsys.readouterr().out
    assert main([]) == 2
