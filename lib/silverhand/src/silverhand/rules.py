"""Rule files: countermeasures kept as YAML in a git repo, one rule per file.

    import silverhand as sh

    rules = sh.load_rules("path/to/rules-repo", dataset="warehouse")
    df_clean, report = rules.apply(df, table="orders")

A rules repo holds ``rules/<dataset>/<table>/<id>.yaml``; each file follows
``schema/rule.v1.json`` (shipped with this package). Reviewing a rule is
reviewing its pull request, and merging it deploys it: whatever the ETL job
loads is applied, except rules with ``enabled: false``.

Check a repo (or a single file) from the command line:

    python -m silverhand check path/to/rules-repo
"""

from __future__ import annotations

import json
import subprocess
import sys
from dataclasses import dataclass, field
from functools import cache
from importlib import resources
from pathlib import Path
from typing import Any

import pandas as pd
import yaml
from jsonschema import Draft202012Validator

from .apply import Countermeasure, Report, apply_countermeasures

SCHEMA_ID = "silverhand.rule/v1"


class RuleError(ValueError):
    """One or more rule files are invalid; ``problems`` lists them, one line each."""

    def __init__(self, problems: list[str]):
        self.problems = problems
        super().__init__("invalid rule files:\n  " + "\n  ".join(problems))


@cache
def schema() -> dict[str, Any]:
    """The JSON Schema every rule file must follow."""
    return json.loads(resources.files("silverhand").joinpath("schema/rule.v1.json").read_text())


@cache
def _validator() -> Draft202012Validator:
    return Draft202012Validator(schema())


@dataclass(frozen=True)
class Rule:
    id: str
    title: str
    dataset: str
    table: str
    scope: str
    predicate: dict[str, Any]
    kind: str
    params: dict[str, Any]
    enabled: bool = True
    issue: int | None = None
    description: str = ""
    path: Path | None = None

    def countermeasure(self) -> Countermeasure:
        # the rule id doubles as the countermeasure id: it is what _sh_applied remembers, so rows already
        # fixed by this rule are skipped on a second pass
        return Countermeasure(
            countermeasure_id=self.id,
            anomaly_id=self.id,
            kind=self.kind,
            params=self.params,
            predicate=self.predicate,
            version=1,
            sort_key=self.id,
        )


def check_rule(doc: Any) -> list[str]:
    """Schema problems of one rule given as data (before it is a file); empty when it is valid."""
    return [
        f"{'/'.join(map(str, err.absolute_path)) or '(top)'}: {err.message}"
        for err in sorted(_validator().iter_errors(doc), key=lambda e: list(map(str, e.absolute_path)))
    ]


def _parse(path: Path, root: Path | None) -> tuple[Rule | None, list[str]]:
    where = str(path.relative_to(root)) if root else str(path)
    try:
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as e:
        return None, [f"{where}: not valid YAML: {e}"]
    problems = [f"{where}: {p}" for p in check_rule(doc)]
    if problems:
        return None, problems
    if root is not None:
        # rules/<dataset>/<table>/<id>.yaml: the path and the file must agree
        parts = path.relative_to(root).parts
        want = (doc["dataset"], doc["table"], doc["id"] + ".yaml")
        if parts[-3:] != want:
            problems.append(f"{where}: should be at rules/{'/'.join(want)} (its dataset, table and id)")
    cm = doc["countermeasure"]
    rule = Rule(
        id=doc["id"],
        title=doc["title"],
        dataset=doc["dataset"],
        table=doc["table"],
        scope=doc["scope"],
        predicate=doc["predicate"],
        kind=cm["kind"],
        params=cm.get("params") or {},
        enabled=doc.get("enabled", True),
        issue=doc.get("issue"),
        description=doc.get("description", ""),
        path=path,
    )
    return rule, problems


def _rules_dir(root: Path) -> Path:
    return root / "rules" if (root / "rules").is_dir() else root


def check(path: str | Path) -> list[str]:
    """Every problem in a rules repo, its rules/ folder, or one rule file; empty when all is well."""
    p = Path(path)
    if p.is_file():
        return _parse(p, None)[1]
    _, problems = _load(_rules_dir(p))
    return problems


def _load(rules_dir: Path) -> tuple[list[Rule], list[str]]:
    rules: list[Rule] = []
    problems: list[str] = []
    files = sorted(rules_dir.rglob("*.yaml")) + sorted(rules_dir.rglob("*.yml"))
    for f in files:
        if f.suffix == ".yml":
            problems.append(f"{f.relative_to(rules_dir)}: use .yaml")
            continue
        rule, probs = _parse(f, rules_dir)
        problems += probs
        if rule is not None:  # valid, perhaps in the wrong place: it still claims its id
            rules.append(rule)
    seen: dict[tuple[str, str], Path] = {}
    for r in rules:
        key = (r.dataset, r.id)
        if key in seen:
            problems.append(f"{r.path}: id {r.id!r} is already used in {r.dataset} by {seen[key]}")
        seen[key] = r.path  # type: ignore[assignment]
    return rules, problems


def _git_commit(path: Path) -> str | None:
    try:
        out = subprocess.run(
            ["git", "-C", str(path), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=10, check=True
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() or None


@dataclass
class RuleSet:
    """The rules an ETL job loaded, and where from."""

    rules: list[Rule]
    source: Path
    commit: str | None = None
    dataset: str | None = None
    skipped: list[Rule] = field(default_factory=list)  # enabled: false

    def for_table(self, table: str) -> list[Rule]:
        return [r for r in self.rules if r.table == table]

    def apply(self, df: pd.DataFrame, table: str) -> tuple[pd.DataFrame, Report]:
        return apply_countermeasures(df, table, [r.countermeasure() for r in self.for_table(table)])

    def log_records(self, report: Report, *, run_id: str, applied_at: str) -> list[dict[str, Any]]:
        """One record per rule applied: what an ETL job keeps to show which rule touched how many rows."""
        return [
            {
                "run_id": run_id,
                "applied_at": applied_at,
                "dataset": self.dataset,
                "table": report.table,
                "rule_id": e.countermeasure_id,
                "kind": e.kind,
                "rows_touched": e.rows_touched,
                "rules_commit": self.commit,
            }
            for e in report.entries
        ]


def load_rules(path: str | Path, dataset: str | None = None) -> RuleSet:
    """Load and check every rule under ``path`` (a rules repo or its rules/ folder).

    With ``dataset``, only that dataset's rules. Raises ``RuleError`` when any file is invalid, also files of
    other datasets: a broken repo stops the job rather than quietly applying part of it.
    """
    root = Path(path)
    rules_dir = _rules_dir(root)
    if not rules_dir.is_dir():
        raise FileNotFoundError(f"no rules folder at {root}")
    rules, problems = _load(rules_dir)
    if problems:
        raise RuleError(problems)
    if dataset is not None:
        rules = [r for r in rules if r.dataset == dataset]
    return RuleSet(
        rules=[r for r in rules if r.enabled],
        skipped=[r for r in rules if not r.enabled],
        source=root,
        commit=_git_commit(root),
        dataset=dataset,
    )


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) < 2 or args[0] != "check":
        print("usage: python -m silverhand check <rules repo | rules folder | rule file> ...", file=sys.stderr)
        return 2
    problems = [p for target in args[1:] for p in check(target)]
    for p in problems:
        print(p)
    if not problems:
        print("all rule files are valid")
    return 1 if problems else 0

