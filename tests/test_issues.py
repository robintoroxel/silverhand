"""Proposals as GitHub issues and rule pull requests, against a fake GitHub (nothing leaves the machine)."""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any

import pandas as pd
import pytest
import yaml

import silverhand as sh
from silverhand.rules import check_rule
from silverhand_backend import issues
from silverhand_backend.issues import GitHubError, file_proposal

EPOCH = {"table": "orders", "where": [{"column": "order_ts", "op": "eq", "value": "1970-01-01T00:00:00"}]}
WINDOW = {"table": "orders", "time": {"column": "order_ts", "start": "2026-11-18T03:00:00", "end": "2026-11-18T04:00:00"}}


class FakeGitHub:
    def __init__(self, labels: tuple[str, ...] = ("bug",), fail: dict[str, GitHubError] | None = None,
                 settings: issues.Settings | None = None):
        self.repo = "someone/rules"
        self.settings = settings or issues.Settings()
        self.calls: list[tuple[str, str, Any]] = []
        self.labels = list(labels)
        self.files: dict[str, str] = {}
        self.fail = dict(fail or {})
        self.issue_body = ""

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        self.calls.append((method, path, body))
        key = f"{method} {path}"
        if key in self.fail:
            raise self.fail.pop(key)
        if key == "GET /labels?per_page=100":
            return [{"name": n} for n in self.labels]
        if key == "POST /labels":
            self.labels.append(body["name"])
            return {}
        if key == "POST /issues":
            self.issue_body = body["body"]
            return {"number": 7, "html_url": "https://github.com/someone/rules/issues/7"}
        if key == "PATCH /issues/7":
            self.issue_body = body["body"]
            return {}
        if key == "GET ":
            return {"default_branch": "main"}
        if key == "GET /git/ref/heads/main":
            return {"object": {"sha": "abc"}}
        if key == "POST /git/refs":
            return {}
        if method == "PUT" and path.startswith("/contents/"):
            self.files[path.removeprefix("/contents/")] = base64.b64decode(body["content"]).decode()
            return {}
        if key == "POST /pulls":
            return {"number": 8, "html_url": "https://github.com/someone/rules/pull/8"}
        if key == "POST /issues/7/comments":
            return {}
        if method == "GET" and path.startswith("/issues?"):
            return [
                {"number": 3, "title": "orders spike", "html_url": "u3", "created_at": "t", "labels": [{"name": "has-fix"}]},
                {"number": 4, "title": "a pull request", "html_url": "u4", "created_at": "t", "labels": [], "pull_request": {}},
            ]
        raise AssertionError(f"unexpected call {key}")

    def paths(self) -> list[str]:
        return [f"{m} {p}" for m, p, _ in self.calls]


def propose(gh: FakeGitHub, predicate: dict, countermeasure: dict | None, **kw: Any) -> issues.Filed:
    args = dict(
        dataset="warehouse", table="orders", title="order_ts at 1970-01-01", description="A placeholder.",
        columns=["order_ts"], predicate=predicate, scope=issues.default_scope(predicate),
        snapshot={"source": "daily-counts", "day": "1970-01-01", "rows": 140, "usual": None},
        page_url="http://localhost:8123/#/counts?day=1970-01-01", countermeasure=countermeasure,
    )
    return file_proposal(gh, **(args | kw))  # type: ignore[arg-type]


def test_issue_and_pull_request_with_the_rule(tmp_path: Path) -> None:
    gh = FakeGitHub()
    f = propose(gh, EPOCH, {"kind": "set_null", "params": {"columns": ["order_ts"]}})
    assert (f.issue_number, f.pull_number, f.rule_id) == (7, 8, "orders-7")
    assert f.rule_path == "rules/warehouse/orders/orders-7.yaml"
    assert f.labels == ["anomaly", "dataset:warehouse", "table:orders", "standing", "has-fix"]
    assert gh.labels == ["bug", *f.labels]  # missing labels are made once
    assert gh.paths() == [
        "GET /labels?per_page=100", *["POST /labels"] * 5, "POST /issues", "PATCH /issues/7",
        "GET ", "GET /git/ref/heads/main", "POST /git/refs", "PUT /contents/rules/warehouse/orders/orders-7.yaml", "POST /pulls",
    ]
    pr = gh.calls[-1][2]
    assert pr["draft"] is True and pr["head"] == "rule/orders-7" and "Closes #7" in pr["body"]

    rule = yaml.safe_load(gh.files[f.rule_path])
    assert check_rule(rule) == []
    assert rule["issue"] == 7 and rule["scope"] == "standing" and "table" not in rule["predicate"]
    assert "id: orders-7" in gh.issue_body and "```yaml" in gh.issue_body and "| Rows | 140 |" in gh.issue_body and "| Where | `order_ts eq 1970-01-01T00:00:00`" in gh.issue_body
    assert "[daily-counts](http://localhost:8123/#/counts?day=1970-01-01)" in gh.issue_body


def test_the_pull_requests_rule_fixes_the_rows(data_dir: Path, tmp_path: Path) -> None:
    """From the dialog to the ETL: the file the pull request adds, loaded as a rules repo, fixes the 140 orders."""
    gh = FakeGitHub()
    f = propose(gh, EPOCH, {"kind": "set_null", "params": {"columns": ["order_ts"]}})
    p = tmp_path / f.rule_path  # type: ignore[operator]
    p.parent.mkdir(parents=True)
    p.write_text(gh.files[f.rule_path])  # type: ignore[index]
    raw = pd.read_parquet(data_dir / "raw" / "orders.parquet")
    out, report = sh.load_rules(tmp_path, dataset="warehouse").apply(raw, table="orders")
    assert report.total_touched() == 140
    assert not (out["order_ts"] == pd.Timestamp("1970-01-01")).any()


def test_without_a_countermeasure_only_the_issue() -> None:
    gh = FakeGitHub(labels=("anomaly", "dataset:warehouse", "table:orders", "one-off"))
    f = propose(gh, WINDOW, None)
    assert f.pull_number is None and f.rule_id is None
    assert f.labels == ["anomaly", "dataset:warehouse", "table:orders", "one-off"]
    assert gh.paths() == ["GET /labels?per_page=100", "POST /issues"]
    assert "No countermeasure proposed yet" in gh.issue_body and "start: '2026-11-18T03:00:00'" in gh.issue_body


def test_an_invalid_rule_sends_nothing() -> None:
    gh = FakeGitHub()
    with pytest.raises(ValueError, match="countermeasure"):
        propose(gh, EPOCH, {"kind": "clip", "params": {"column": "amount", "hi": 10}})  # columns, not column
    assert gh.calls == []


def test_drafts_not_supported() -> None:
    gh = FakeGitHub(fail={"POST /pulls": GitHubError(422, "POST /pulls: Draft pull requests are not supported in this repository.")})
    f = propose(gh, EPOCH, {"kind": "drop"})
    assert f.pull_number == 8
    assert "draft" not in gh.calls[-1][2]


def test_a_failed_pull_request_keeps_the_issue() -> None:
    gh = FakeGitHub(fail={"POST /git/refs": GitHubError(403, "POST /git/refs: Resource not accessible")})
    f = propose(gh, EPOCH, {"kind": "drop"})
    assert f.issue_number == 7 and f.pull_number is None
    assert "Resource not accessible" in (f.pull_error or "")
    assert gh.paths()[-1] == "POST /issues/7/comments"


def test_api(data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend.main import app

    client = TestClient(app)
    body = {"table_name": "orders", "columns": ["order_ts"], "predicate": EPOCH, "title": "epoch orders",
            "stats_snapshot": {"source": "daily-counts"}, "countermeasure": {"kind": "set_null", "params": {"columns": ["order_ts"]}}}

    monkeypatch.setattr(issues, "client", lambda: None)  # no rules repo: recorded locally, as before
    assert client.get("/api/issues", params={"table": "orders"}).json() == {"repo": None, "open": []}
    r = client.post("/api/anomalies", json=body).json()
    assert r["github"] is None and r["status"] == "proposed"

    gh = FakeGitHub()
    monkeypatch.setattr(issues, "client", lambda: gh)
    listed = client.get("/api/issues", params={"table": "orders"}).json()
    assert listed["repo"] == "someone/rules"
    assert [i["number"] for i in listed["open"]] == [3] and listed["open"][0]["has_fix"]
    r = client.post("/api/anomalies", json=body | {"page_url": "http://x/#/counts"}).json()
    assert r["github"]["issue_url"].endswith("/issues/7") and r["github"]["pull_number"] == 8
    assert r["github"]["impact"]["matches"] == 140 and r["github"]["impact"]["touched"] == 140
    assert "| Covers now | 140 of " in gh.issue_body
    assert r["stats_snapshot"]["github"]["repo"] == "someone/rules"

    bad = client.post("/api/anomalies", json=body | {"countermeasure": {"kind": "scale", "params": {"columns": ["amount"]}}})
    assert bad.status_code == 400 and "rules repo" in bad.json()["detail"]
    assert client.post("/api/anomalies", json=body | {"scope": "sometimes"}).status_code == 400
    nope = client.post("/api/anomalies", json=body | {"predicate": {"table": "orders", "where": [{"column": "no_such", "op": "is_null"}]}})
    assert nope.status_code == 400 and "does not fit orders" in nope.json()["detail"]

    gh.fail["GET /labels?per_page=100"] = GitHubError(401, "Bad credentials")
    down = client.post("/api/anomalies", json=body)
    assert down.status_code == 502 and "Bad credentials" in down.json()["detail"]


def test_a_shared_repo_keeps_its_own_names(tmp_path: Path) -> None:
    """Labels, folder and branches of their own, so nothing mixes with the repo's other work."""
    s = issues.Settings(rules_path="silverhand/rules", label_prefix="sh:", branch_prefix="silverhand/rule/")
    gh = FakeGitHub(labels=("anomaly", "bug"), settings=s)  # the repo's own "anomaly" is not ours
    f = propose(gh, EPOCH, {"kind": "set_null", "params": {"columns": ["order_ts"]}})
    assert f.labels == ["sh:anomaly", "sh:dataset:warehouse", "sh:table:orders", "sh:standing", "sh:has-fix"]
    assert gh.labels == ["anomaly", "bug", *f.labels]
    assert f.rule_path == "silverhand/rules/warehouse/orders/orders-7.yaml"
    assert gh.calls[-1][2]["head"] == "silverhand/rule/orders-7"
    assert "`silverhand/rules/warehouse/orders/orders-7.yaml`" in gh.issue_body
    made = [b for m, p, b in gh.calls if (m, p) == ("POST", "/labels")]
    assert {b["name"]: b["color"] for b in made}["sh:dataset:warehouse"] == issues.COLORS["dataset"]

    p = tmp_path / f.rule_path  # type: ignore[operator]
    p.parent.mkdir(parents=True)
    p.write_text(gh.files[f.rule_path])  # type: ignore[index]
    assert [r.id for r in sh.load_rules(tmp_path / "silverhand" / "rules", dataset="warehouse").rules] == ["orders-7"]

    listed = issues.open_issues(gh, "warehouse", "orders")
    assert listed[0]["has_fix"] is False  # its label is "has-fix", not "sh:has-fix"
    assert gh.calls[-1][1] == "/issues?state=open&per_page=50&labels=sh:anomaly,sh:dataset:warehouse,sh:table:orders"


def test_settings_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    assert issues.Settings.from_env() == issues.Settings()
    monkeypatch.setenv("SILVERHAND_RULES_PATH", "/silverhand/rules/")
    monkeypatch.setenv("SILVERHAND_LABEL_PREFIX", "sh:")
    monkeypatch.setenv("SILVERHAND_BRANCH_PREFIX", "silverhand/")
    assert issues.Settings.from_env() == issues.Settings("silverhand/rules", "sh:", "silverhand/")


def test_impact_counts_like_apply() -> None:
    import duckdb

    con = duckdb.connect()
    con.execute("CREATE TABLE t AS SELECT * FROM (VALUES (1, 'a', NULL), (1, 'a', NULL), (1, 'a', 3.0), (2, 'b', 4.0), (3, 'c', NULL)) v(k, s, x)")
    count = lambda sql: con.execute(sql).fetchone()[0]  # noqa: E731
    cols = ["k", "s", "x"]
    pred = {"where": [{"column": "k", "op": "le", "value": 2}]}
    i = issues.impact(count, "t", cols, pred, None)
    assert (i.rows, i.matches, i.touched) == (5, 4, None)
    assert i.text() == "4 of 5 rows in silver (80.00%)"
    assert issues.impact(count, "t", cols, pred, {"kind": "drop"}).touched == 4
    assert issues.impact(count, "t", cols, pred, {"kind": "dedupe"}).touched == 1  # the second (1, a, NULL)
    assert issues.impact(count, "t", cols, pred, {"kind": "dedupe", "params": {"keys": ["k"]}}).touched == 2
    only_null = {"kind": "impute", "params": {"columns": ["x"], "value": 0, "only_null": True}}
    i = issues.impact(count, "t", cols, pred, only_null)
    assert i.touched == 2 and i.text() == "4 of 5 rows in silver (80.00%); impute would touch 2 of them"

    # the same numbers as silverhand.apply on the same rows (impute only_null aside: apply reports every
    # matching row there, the impact the ones it changes)
    df = con.execute("SELECT * FROM t").df()
    for cm in ({"kind": "dedupe"}, {"kind": "dedupe", "params": {"keys": ["k"]}}, {"kind": "drop"}):
        _, report = sh.apply_countermeasures(df, "t", [sh.Countermeasure("c", "a", cm["kind"], cm.get("params", {}), pred)])
        assert report.total_touched() == issues.impact(count, "t", cols, pred, cm).touched, cm


def test_the_issue_says_where_it_sits() -> None:
    import json
    gh = FakeGitHub()
    f = propose(gh, {**WINDOW, "where": [{"column": "note", "op": "eq", "value": "a--b"}]}, {"kind": "drop"})
    m = issues.META.search(gh.issue_body)
    assert m and "--" not in m.group(1)  # nothing that would close the HTML comment early
    meta = json.loads(m.group(1))
    assert meta["rule_id"] == f.rule_id == "orders-7" and meta["table"] == "orders" and meta["scope"] == "one-off"
    assert meta["predicate"]["where"][0]["value"] == "a--b"
