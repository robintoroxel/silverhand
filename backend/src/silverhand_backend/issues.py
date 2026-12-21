"""Proposals as GitHub issues, countermeasures as rule files in pull requests.

With ``SILVERHAND_RULES_REPO=owner/repo`` set, **Propose…** opens an issue in that repo: what was seen,
where, and the rule it proposes. When the proposal has a countermeasure, a draft pull request adds the rule
file at ``rules/<dataset>/<table>/<id>.yaml`` and closes the issue when merged; merging it deploys the rule
(silver ETL jobs load the repo with ``silverhand.load_rules``).

The token stays on the server: ``GH_TOKEN``, ``GITHUB_TOKEN``, or else ``gh auth token``. It needs issues,
contents and pull requests (read and write) on the rules repo.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any

import yaml
from silverhand import describe
from silverhand.rules import SCHEMA_ID, check_rule

API = "https://api.github.com"
LABEL = "anomaly"
NAMES = {"tz": "Time zone", "rows": "Rows", "usual": "Usually", "multiple": "× usual", "day": "Day", "hour": "Hour"}
COLORS = {"anomaly": "d93f0b", "dataset": "5319e7", "table": "0e8a16", "standing": "1d76db", "one-off": "c5def5", "has-fix": "fbca04"}


class GitHubError(RuntimeError):
    def __init__(self, status: int, message: str):
        self.status = status
        super().__init__(f"GitHub {status}: {message}")


def repo_name() -> str | None:
    r = os.environ.get("SILVERHAND_RULES_REPO", "").strip()
    return r or None


def _token() -> str:
    for var in ("GH_TOKEN", "GITHUB_TOKEN"):
        if os.environ.get(var):
            return os.environ[var]
    try:
        out = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, timeout=10, check=True)
    except (OSError, subprocess.SubprocessError):
        raise GitHubError(401, "no token: set GH_TOKEN, or log in with gh auth login")
    return out.stdout.strip()


class GitHub:
    """The few REST calls the flow needs, against one repo."""

    def __init__(self, repo: str, token: str | None = None):
        self.repo = repo
        self._tok = token

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if self._tok is None:
            self._tok = _token()
        url = f"{API}/repos/{self.repo}{path}"
        req = urllib.request.Request(
            url,
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {self._tok}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "silverhand",
                **({"Content-Type": "application/json"} if body is not None else {}),
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read()).get("message", "")
            except (ValueError, AttributeError):
                msg = e.reason
            raise GitHubError(e.code, f"{method} {path}: {msg}") from None
        except urllib.error.URLError as e:
            raise GitHubError(503, f"cannot reach GitHub: {e.reason}") from None
        return json.loads(raw) if raw else None


def client() -> GitHub | None:
    r = repo_name()
    return GitHub(r) if r else None


# ------------------------------------------------------------------------------------------------ the rule
def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def default_scope(predicate: dict[str, Any]) -> str:
    """A time window is an incident; without one the rule stands for every load."""
    t = predicate.get("time") or {}
    return "one-off" if t.get("start") or t.get("end") else "standing"


def rule_doc(
    *, rule_id: str, title: str, description: str, issue: int | None, dataset: str, table: str, scope: str,
    predicate: dict[str, Any], countermeasure: dict[str, Any], page_url: str | None = None,
) -> dict[str, Any]:
    pred = {k: v for k, v in predicate.items() if k != "table" and v not in (None, [], {})}
    cm = {"kind": countermeasure["kind"]}
    if countermeasure.get("params"):
        cm["params"] = countermeasure["params"]
    doc: dict[str, Any] = {"schema": SCHEMA_ID, "id": rule_id, "title": title}
    if description:
        doc["description"] = description
    if issue is not None:
        doc["issue"] = issue
    doc |= {"dataset": dataset, "table": table, "scope": scope}
    if page_url:
        doc["proposed_from"] = page_url
    doc |= {"predicate": pred, "countermeasure": cm}
    return doc


def rule_path(doc: dict[str, Any]) -> str:
    return f"rules/{doc['dataset']}/{doc['table']}/{doc['id']}.yaml"


def to_yaml(doc: dict[str, Any]) -> str:
    return yaml.safe_dump(doc, sort_keys=False, allow_unicode=True, width=120)


# ----------------------------------------------------------------------------------------------- the issue
def _fmt(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:,.2f}" if abs(v) < 1000 else f"{v:,.0f}"
    if isinstance(v, int):
        return f"{v:,}"
    if isinstance(v, (dict, list)):
        return "`" + json.dumps(v, ensure_ascii=False) + "`"
    return str(v)


def issue_body(
    *, description: str, dataset: str, table: str, columns: list[str], predicate: dict[str, Any], scope: str,
    snapshot: dict[str, Any], page_url: str | None, rule: dict[str, Any] | None,
) -> str:
    lines = [description.strip() or "_No description._", ""]
    lines += ["| | |", "|---|---|", f"| Dataset | `{dataset}` |", f"| Table | `{table}` |"]
    if columns:
        lines.append(f"| Columns | {', '.join(f'`{c}`' for c in columns)} |")
    lines.append(f"| Where | `{describe(predicate)}` |")
    lines.append(f"| Scope | {scope} |")
    for k, v in snapshot.items():
        if v is not None and k != "source":
            lines.append(f"| {NAMES.get(k, k.replace('_', ' ').capitalize())} | {_fmt(v)} |")
    if snapshot.get("source"):
        page = f"[{snapshot['source']}]({page_url})" if page_url else snapshot["source"]
        lines.append(f"| Proposed from | {page} |")
    lines.append("")
    if rule is not None:
        lines += ["### Proposed rule", "", f"The draft pull request adds it as `{rule_path(rule)}`.", "",
                  "```yaml", to_yaml(rule).rstrip(), "```"]
    else:
        pred = {k: v for k, v in predicate.items() if k != "table"}
        lines += ["### Rows", "", "No countermeasure proposed yet: to fix these rows, open a pull request that adds a "
                  f"rule file under `rules/{dataset}/{table}/` with this predicate.", "",
                  "```yaml", to_yaml({"predicate": pred}).rstrip(), "```"]
    return "\n".join(lines) + "\n"


@dataclass
class Filed:
    issue_number: int
    issue_url: str
    rule_id: str | None = None
    rule_path: str | None = None
    pull_number: int | None = None
    pull_url: str | None = None
    pull_error: str | None = None
    labels: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return self.__dict__.copy()


def _labels(dataset: str, table: str, scope: str, has_fix: bool) -> list[str]:
    return [LABEL, f"dataset:{dataset}", f"table:{table}", scope] + (["has-fix"] if has_fix else [])


def ensure_labels(gh: GitHub, names: list[str]) -> None:
    have = {lab["name"] for lab in gh.request("GET", "/labels?per_page=100") or []}
    for n in names:
        if n not in have:
            color = COLORS.get(n.split(":")[0], "ededed")
            try:
                gh.request("POST", "/labels", {"name": n, "color": color})
            except GitHubError as e:
                if e.status != 422:  # 422: someone made it in the meantime
                    raise


def open_issues(gh: GitHub, dataset: str, table: str) -> list[dict[str, Any]]:
    """Open proposals for this table: shown in the dialog, so the same thing is not filed twice."""
    try:
        items = gh.request("GET", f"/issues?state=open&per_page=50&labels={LABEL},dataset:{dataset},table:{table}")
    except GitHubError as e:
        if e.status == 404:
            return []
        raise
    return [
        {"number": i["number"], "title": i["title"], "url": i["html_url"], "created_at": i["created_at"],
         "has_fix": any(lab["name"] == "has-fix" for lab in i.get("labels", []))}
        for i in items or [] if "pull_request" not in i
    ]


def file_proposal(
    gh: GitHub, *, dataset: str, table: str, title: str, description: str, columns: list[str],
    predicate: dict[str, Any], scope: str, snapshot: dict[str, Any], page_url: str | None,
    countermeasure: dict[str, Any] | None,
) -> Filed:
    """Open the issue and, with a countermeasure, the pull request that adds its rule.

    The rule is checked against the schema before anything is sent (``ValueError`` lists the problems). Its id
    is ``<table>-<issue number>``: unique in the repo, and known only once the issue exists, so a placeholder
    issue number is used for the check.
    """
    def make(issue: int | None) -> dict[str, Any] | None:
        if not countermeasure:
            return None
        return rule_doc(rule_id=f"{slug(table)}-{issue or 1}", title=title, description=description, issue=issue,
                        dataset=dataset, table=table, scope=scope, predicate=predicate,
                        countermeasure=countermeasure, page_url=page_url)

    draft = make(1)
    if draft is not None:
        problems = check_rule(draft)
        if problems:
            raise ValueError("the rule would not pass the rules repo's check:\n" + "\n".join(problems))

    labels = _labels(dataset, table, scope, countermeasure is not None)
    ensure_labels(gh, labels)
    body = issue_body(description=description, dataset=dataset, table=table, columns=columns, predicate=predicate,
                      scope=scope, snapshot=snapshot, page_url=page_url, rule=draft)
    issue = gh.request("POST", "/issues", {"title": title, "body": body, "labels": labels})
    filed = Filed(issue_number=issue["number"], issue_url=issue["html_url"], labels=labels)
    rule = make(issue["number"])
    if rule is None:
        return filed

    # the issue's body names the real rule id now that the number is known
    body = issue_body(description=description, dataset=dataset, table=table, columns=columns, predicate=predicate,
                      scope=scope, snapshot=snapshot, page_url=page_url, rule=rule)
    gh.request("PATCH", f"/issues/{issue['number']}", {"body": body})
    filed.rule_id, filed.rule_path = rule["id"], rule_path(rule)
    try:
        filed.pull_number, filed.pull_url = open_rule_pull(gh, rule, title=title, issue=issue["number"])
    except GitHubError as e:
        # the issue stands on its own: say so there and in the answer, rather than lose it
        filed.pull_error = str(e)
        gh.request("POST", f"/issues/{issue['number']}/comments",
                   {"body": f"Could not open the pull request with the rule: {e}. Add `{filed.rule_path}` by hand."})
    return filed


def open_rule_pull(gh: GitHub, rule: dict[str, Any], *, title: str, issue: int) -> tuple[int, str]:
    info = gh.request("GET", "")
    base = info["default_branch"]
    sha = gh.request("GET", f"/git/ref/heads/{base}")["object"]["sha"]
    branch = f"rule/{rule['id']}"
    gh.request("POST", "/git/refs", {"ref": f"refs/heads/{branch}", "sha": sha})
    path = rule_path(rule)
    gh.request("PUT", f"/contents/{path}", {
        "message": f"Rule {rule['id']}: {title}",
        "content": base64.b64encode(to_yaml(rule).encode()).decode(),
        "branch": branch,
    })
    pr = {"title": f"Rule: {title}", "head": branch, "base": base,
          "body": f"Closes #{issue}.\n\nAdds `{path}`. Merging it deploys the rule: the next silver ETL run applies it.\n"}
    try:
        p = gh.request("POST", "/pulls", {**pr, "draft": True})
    except GitHubError as e:
        if e.status != 422 or "draft" not in str(e).lower():
            raise
        p = gh.request("POST", "/pulls", pr)  # drafts need a paid plan on private repos
    return p["number"], p["html_url"]
