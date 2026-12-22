"""Proposals as GitHub issues and rule pull requests, against a fake GitHub (nothing leaves the machine)."""

from __future__ import annotations

import base64
import json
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
VERDICTS = ["confirmed", "duplicate", "expected", "unclear"]
W0 = pd.Timestamp("2026-11-18T03:00:00").value / 1e6  # WINDOW, as ms
W1 = W0 + 3_600_000
WINDOW = {"table": "orders", "time": {"column": "order_ts", "start": "2026-11-18T03:00:00", "end": "2026-11-18T04:00:00"}}


@pytest.fixture(autouse=True)
def _fresh_listing() -> None:
    """Every test starts with nothing remembered from GitHub."""
    issues._cache.clear()
    issues._recent.clear()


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
    assert f.labels == ["anomaly", "dataset:warehouse", "table:orders", "standing", "needs-triage", "has-fix"]
    assert gh.labels == ["bug", *f.labels, *VERDICTS]  # missing labels are made once, the verdicts too
    assert gh.paths() == [
        "GET /labels?per_page=100", *["POST /labels"] * 10, "POST /issues", "PATCH /issues/7",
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
    gh = FakeGitHub(labels=("anomaly", "dataset:warehouse", "table:orders", "one-off", *issues.TRIAGE))
    f = propose(gh, WINDOW, None)
    assert f.pull_number is None and f.rule_id is None
    assert f.labels == ["anomaly", "dataset:warehouse", "table:orders", "one-off", "needs-triage"]
    assert gh.paths() == ["GET /labels?per_page=100", "POST /issues"]
    assert "No fix proposed yet" in gh.issue_body and "start: '2026-11-18T03:00:00'" in gh.issue_body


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
    assert f.labels == ["sh:anomaly", "sh:dataset:warehouse", "sh:table:orders", "sh:standing", "sh:needs-triage", "sh:has-fix"]
    assert gh.labels == ["anomaly", "bug", *f.labels, *(f"sh:{v}" for v in VERDICTS)]
    assert "`sh:needs-triage`" in gh.issue_body and "- `sh:confirmed`:" in gh.issue_body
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


# ------------------------------------------------------------------------------------- what became of them
def _issue(n: int, state: str = "open", reason: str | None = None, body: str = "", labels: tuple[str, ...] = ()) -> dict:
    return {"number": n, "title": f"issue {n}", "html_url": f"https://github.com/someone/rules/issues/{n}", "state": state,
            "state_reason": reason, "created_at": "2026-12-01T00:00:00Z", "closed_at": None, "body": body,
            "labels": [{"name": x} for x in ("anomaly", "dataset:warehouse", *labels)]}


def _pull(n: int, rule: str, state: str = "open", merged: bool = False, prefix: str = "rule/") -> dict:
    return {"number": n, "html_url": f"https://github.com/someone/rules/pull/{n}", "state": state, "draft": state == "open",
            "merged_at": "2026-12-02T00:00:00Z" if merged else None, "head": {"ref": prefix + rule}}


def _body(rule_id: str | None, predicate: dict, columns: list[str] | None = None) -> str:
    return issues.issue_body(description="d", dataset="warehouse", table="orders", columns=columns or [], predicate=predicate,
                             scope=issues.default_scope(predicate), snapshot={}, page_url=None, settings=issues.Settings(),
                             rule=None if rule_id is None else {"id": rule_id, "dataset": "warehouse", "table": "orders"})


class ListingGitHub(FakeGitHub):
    def __init__(self, issue_list: list[dict], pull_list: list[dict], **kw: Any):
        super().__init__(**kw)
        self.issue_list, self.pull_list = issue_list, pull_list

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if method == "GET" and (path.startswith("/issues?state=all") or path.startswith("/pulls?state=all")):
            self.calls.append((method, path, body))
            items = self.issue_list if path.startswith("/issues") else self.pull_list
            page = int(path.rsplit("page=", 1)[1])
            return items[(page - 1) * 100 : page * 100]
        return super().request(method, path, body)


def test_status_of() -> None:
    assert issues.status_of(_issue(1), None) == "proposed"
    assert issues.status_of(_issue(1), _pull(2, "x")) == "in-review"
    assert issues.status_of(_issue(1), _pull(2, "x", state="closed")) == "proposed"  # its pull request was turned down
    assert issues.status_of(_issue(1, "closed", "completed"), _pull(2, "x", "closed", merged=True)) == "deployed"
    assert issues.status_of(_issue(1), _pull(2, "x", "closed", merged=True)) == "deployed"  # merged, issue left open
    assert issues.status_of(_issue(1, "closed", "not_planned"), None) == "dismissed"
    assert issues.status_of(_issue(1, "closed", "completed"), None) == "closed"


def test_meta_of_reads_old_and_new_issues() -> None:
    s = issues.Settings()
    new = issues.meta_of(_body("orders-3", WINDOW, ["order_ts"]), [], s)
    assert (new["table"], new["rule_id"], new["columns"], new["scope"]) == ("orders", "orders-3", ["order_ts"], "one-off")
    assert new["predicate"] == WINDOW
    # issue 1 of the test repo was filed before the hidden comment: its YAML block, Columns row and labels
    old = ("text\n\n| | |\n|---|---|\n| Columns | `order_ts` |\n\n```yaml\nschema: silverhand.rule/v1\nid: orders-1\ntable: orders\n"
           "predicate:\n  time:\n    column: order_ts\n    start: '1970-01-01T00:00:00'\n    end: '1970-01-02T00:00:00'\n```\n")
    m = issues.meta_of(old, ["anomaly", "dataset:warehouse", "table:orders", "standing"], s)
    assert (m["table"], m["rule_id"], m["columns"], m["scope"]) == ("orders", "orders-1", ["order_ts"], "standing")
    assert m["predicate"]["time"]["start"] == "1970-01-01T00:00:00"
    bare = issues.meta_of("no block", ["sh:anomaly", "sh:table:customers"], issues.Settings(label_prefix="sh:"))
    assert bare["table"] == "customers" and bare["predicate"] == {}


def test_window() -> None:
    day = 86_400_000
    assert issues.window(WINDOW, "order_ts") == (W0, W1)
    assert issues.window(EPOCH, "order_ts") == (0.0, 1000.0)  # a placeholder date: its second
    assert issues.window(EPOCH, "other") == (None, None)
    assert issues.window({"time": {"column": "x", "start": "1970-01-02", "end": None}}, "x") == (day, None)
    assert issues.window({}, "x") == (None, None)


def test_proposals_listing() -> None:
    issues._cache.clear()
    gh = ListingGitHub(
        [_issue(5, body=_body("orders-5", WINDOW)), _issue(4, "closed", "not_planned", body=_body(None, EPOCH)),
         _issue(3, "closed", "completed", body=_body("orders-3", EPOCH)), _issue(2, body=_body(None, WINDOW)),
         {**_issue(9), "pull_request": {}}],
        [_pull(6, "orders-5"), _pull(7, "orders-3", "closed", merged=True), _pull(8, "orders-3", "closed"),
         _pull(1, "orders-5", prefix="feature/")],
    )
    ps = issues.proposals(gh, "warehouse")
    assert [(p["number"], p["status"]) for p in ps] == [(5, "in-review"), (4, "dismissed"), (3, "closed"), (2, "proposed")]
    # orders-3: its newest pull request (8, closed unmerged) counts, not the merged 7
    assert ps[2]["pull"]["number"] == 8 and ps[0]["pull"] == {"number": 6, "url": "https://github.com/someone/rules/pull/6",
                                                               "state": "open", "draft": True, "merged": False}
    n = len(gh.calls)
    assert issues.proposals(gh, "warehouse") is ps and len(gh.calls) == n  # reused for TTL seconds
    issues.proposals(gh, "warehouse", fresh=True)
    assert len(gh.calls) == n + 2
    assert issues.known_statuses(gh.repo, "warehouse", gh.settings) == {5: "in-review", 4: "dismissed", 3: "closed", 2: "proposed"}
    issues.forget(gh)
    assert issues.known_statuses(gh.repo, "warehouse", gh.settings) == {}


def test_proposals_pages_through() -> None:
    issues._cache.clear()
    gh = ListingGitHub([_issue(n, body=_body(None, WINDOW)) for n in range(250, 0, -1)], [])
    assert len(issues.proposals(gh, "warehouse")) == 250
    assert [p for m, p, _ in gh.calls if p.startswith("/issues")][-1].endswith("page=3")


def test_proposals_api_and_the_reference(data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend import main

    client = TestClient(main.app)
    monkeypatch.setattr(issues, "client", lambda: None)
    assert client.get("/api/proposals").json() == {"repo": None, "proposals": []}

    issues._cache.clear()
    gh = ListingGitHub([_issue(4, "closed", "not_planned", body=_body(None, EPOCH)), _issue(2, body=_body(None, WINDOW))], [])
    monkeypatch.setattr(issues, "client", lambda: gh)
    ps = client.get("/api/proposals").json()["proposals"]
    assert [(p["number"], p["status"], p["start"], p["end"]) for p in ps] == [
        (4, "dismissed", 0.0, 1000.0), (2, "proposed", W0, W1)]

    # a recorded anomaly filed as issue 4, now judged ordinary: its rows are part of the reference again
    c = main.control()
    pred = {"table": "orders", "time": {"column": "order_ts", "start": "2026-11-01T00:00:00", "end": "2026-11-02T00:00:00"}}
    a = c.create_anomaly(table_name="orders", columns=[], predicate=pred, title="t",
                         stats_snapshot={"github": {"repo": gh.repo, "issue_number": 4}})
    other = {"table": "orders"}
    assert pred not in main._known(other)
    issues._cache.clear()  # nothing known from GitHub: it stays out of the reference, as any recorded anomaly
    assert pred in main._known(other)
    c.delete_anomaly(a["anomaly_id"])

    gh.fail["GET /labels?per_page=100"] = GitHubError(500, "x")  # not used by the listing
    issues._cache.clear()
    broken = ListingGitHub([], [])
    broken.request = lambda *a, **k: (_ for _ in ()).throw(GitHubError(401, "Bad credentials"))  # type: ignore[method-assign]
    monkeypatch.setattr(issues, "client", lambda: broken)
    r = client.get("/api/proposals").json()
    assert r["proposals"] == [] and "Bad credentials" in r["error"]


def test_a_new_issue_is_listed_before_github_lists_it() -> None:
    issues._cache.clear()
    issues._recent.clear()
    gh = ListingGitHub([_issue(2, body=_body(None, WINDOW))], [])
    issues.proposals(gh, "warehouse")
    gh.issue_list = gh.issue_list  # GitHub's listing has not caught up with issue 7 yet
    issues.forget(gh, "warehouse", 7)
    real = gh.request

    def with_seven(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if (method, path) == ("GET", "/issues/7"):
            gh.calls.append((method, path, body))
            return _issue(7, body=_body(None, EPOCH))
        return real(method, path, body)

    gh.request = with_seven  # type: ignore[method-assign]
    assert [p["number"] for p in issues.proposals(gh, "warehouse")] == [7, 2]
    gh.issue_list = [_issue(7, body=_body(None, EPOCH)), *gh.issue_list]  # now it has
    assert [p["number"] for p in issues.proposals(gh, "warehouse", fresh=True)] == [7, 2]
    assert gh.calls.count(("GET", "/issues/7", None)) == 1 and issues._recent[(gh.repo, "warehouse")] == set()


def test_rules_proposed_together_share_one_issue_and_pull_request() -> None:
    gh = FakeGitHub()
    t = {"column": "order_ts", "start": "2026-11-18T00:00:00", "end": "2026-11-19T00:00:00"}
    parts = [
        {"title": "amount ≤ -2.49", "predicate": {"table": "orders", "time": t, "value": {"column": "amount", "hi": -2.49}}},
        {"title": "amount = 5518", "predicate": {"table": "orders", "time": t, "where": [{"column": "amount", "op": "eq", "value": 5518}]}},
    ]
    f = propose(gh, {"table": "orders", "time": t}, {"kind": "set_null", "params": {"columns": ["amount"]}}, parts=parts,
                scope="one-off")
    assert (f.issue_number, f.pull_number, f.rule_id) == (7, 8, "orders-7")
    assert f.rule_paths == ["rules/warehouse/orders/orders-7-1.yaml", "rules/warehouse/orders/orders-7-2.yaml"]
    assert sorted(gh.files) == f.rule_paths
    for path, part in zip(f.rule_paths, parts):
        doc = yaml.safe_load(gh.files[path])
        assert check_rule(doc) == [] and doc["issue"] == 7 and doc["title"] == part["title"]
        assert doc["predicate"] == {k: v for k, v in part["predicate"].items() if k != "table"}
    refs = [b for m, p, b in gh.calls if p == "/git/refs"]
    assert refs == [{"ref": "refs/heads/rule/orders-7", "sha": "abc"}]
    assert "### Proposed rules (2)" in gh.issue_body and "| Where (1) |" in gh.issue_body and "| Where (2) |" in gh.issue_body
    # the pages find the pull request by the branch: the issue's rule id names it
    m = issues.META.search(gh.issue_body)
    assert m and json.loads(m.group(1))["rule_id"] == "orders-7"


def test_rules_proposed_together_need_a_countermeasure() -> None:
    with pytest.raises(ValueError):
        propose(FakeGitHub(), EPOCH, None, parts=[{"title": "a", "predicate": EPOCH}, {"title": "b", "predicate": EPOCH}])


def test_impact_of_rules_together_counts_each_row_once() -> None:
    import duckdb

    con = duckdb.connect()
    con.execute("CREATE TABLE t AS SELECT range AS v FROM range(10)")
    count = lambda sql: con.execute(sql).fetchone()[0]  # noqa: E731
    parts = [{"predicate": {"table": "t", "value": {"column": "v", "hi": 4}}},
             {"predicate": {"table": "t", "value": {"column": "v", "lo": 3, "hi": 6}}}]
    i = issues.impact(count, "t", ["v"], {"table": "t"}, {"kind": "set_null"}, parts)
    assert (i.matches, i.touched) == (7, 7)


# ------------------------------------------------------------------------------------------ flag, then triage
def test_a_finding_needs_no_cause_or_fix() -> None:
    gh = FakeGitHub()
    f = propose(gh, WINDOW, None, symptom="rows-extra", possible_cause="a retry | or\nan import")
    assert f.pull_number is None and "needs-triage" in f.labels and "has-fix" not in f.labels
    assert "| Looks like | more rows than usual, or repeated rows |" in gh.issue_body
    assert "**Possible cause** (a guess, not confirmed): a retry | or\nan import\n\n| | |" in gh.issue_body  # outside the table
    assert issues.meta_of(gh.issue_body, [], gh.settings)["symptom"] == "rows-extra"
    propose(gh, WINDOW, None)
    assert "Looks like" not in gh.issue_body and "Possible cause" not in gh.issue_body and "### Triage" in gh.issue_body


def test_an_unknown_symptom_sends_nothing() -> None:
    gh = FakeGitHub()
    with pytest.raises(ValueError, match="symptom"):
        propose(gh, WINDOW, None, symptom="bad")
    assert gh.calls == []


def test_triage_of() -> None:
    s = issues.Settings()
    assert issues.triage_of(["anomaly", "standing"], s) is None  # filed before there was triage
    assert issues.triage_of(["needs-triage"], s) == "needs-triage"
    assert issues.triage_of(["needs-triage", "unclear"], s) == "unclear"  # nobody removed needs-triage
    assert issues.triage_of(["expected", "confirmed"], s) == "confirmed"
    assert issues.triage_of(["duplicate"], issues.Settings(label_prefix="sh:")) is None  # the repo's own label
    assert issues.triage_of(["sh:duplicate"], issues.Settings(label_prefix="sh:")) == "duplicate"


def test_expected_is_ordinary_while_the_issue_is_open() -> None:
    gh = ListingGitHub([_issue(5, body=_body("orders-5", WINDOW), labels=("needs-triage", "expected")),
                        _issue(4, body=_body("orders-4", WINDOW), labels=("expected",)),
                        _issue(3, body=_body(None, WINDOW), labels=("confirmed",)),
                        _issue(2, body=_body(None, WINDOW), labels=("duplicate",)), _issue(1, body=_body(None, WINDOW))],
                       [_pull(6, "orders-5"), _pull(7, "orders-4", "closed", merged=True)])
    ps = issues.proposals(gh, "warehouse")
    assert [(p["number"], p["status"], p["triage"]) for p in ps] == [
        (5, "dismissed", "expected"), (4, "deployed", "expected"), (3, "proposed", "confirmed"),
        (2, "proposed", "duplicate"), (1, "proposed", None)]


def test_flag_api(data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from silverhand_backend import main

    client = TestClient(main.app)
    assert client.get("/api/symptoms").json() == issues.SYMPTOMS
    body = {"table_name": "orders", "columns": [], "predicate": WINDOW, "title": "many orders", "symptom": "rows-extra",
            "possible_cause": " an import "}
    monkeypatch.setattr(issues, "client", lambda: None)  # recorded locally too
    r = client.post("/api/anomalies", json=body).json()
    assert r["stats_snapshot"] == {"symptom": "rows-extra", "possible_cause": "an import"} and r["countermeasure"] is None
    main.control().delete_anomaly(r["anomaly_id"])
    assert client.post("/api/anomalies", json=body | {"symptom": "bad"}).status_code == 400
    gh = FakeGitHub()
    monkeypatch.setattr(issues, "client", lambda: gh)
    r = client.post("/api/anomalies", json=body).json()
    assert "needs-triage" in r["github"]["labels"] and "| Looks like |" in gh.issue_body
    main.control().delete_anomaly(r["anomaly_id"])
