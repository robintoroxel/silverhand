"""Proposals as GitHub issues, countermeasures as rule files in pull requests.

With ``SILVERHAND_RULES_REPO=owner/repo`` set, **Propose…** opens an issue in that repo: what was seen,
where, how many rows it covers, and the rule it proposes. When the proposal has a countermeasure, a draft pull
request adds the rule file at ``<rules folder>/<dataset>/<table>/<id>.yaml`` and closes the issue when merged;
merging it deploys the rule (silver ETL jobs load the folder with ``silverhand.load_rules``).

In a repo that is also used for other work, keep Silver Hand's things apart (defaults in brackets):

- ``SILVERHAND_RULES_PATH``: the rules folder (``rules``), e.g. ``silverhand/rules``;
- ``SILVERHAND_LABEL_PREFIX``: put before every label the app uses (none), e.g. ``sh:`` for ``sh:anomaly``;
- ``SILVERHAND_BRANCH_PREFIX``: the pull requests' branches (``rule/``), e.g. ``silverhand/rule/``.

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
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any

import yaml
from silverhand import describe
from silverhand.predicate import to_sql
from silverhand.rules import SCHEMA_ID, check_rule

API = "https://api.github.com"
NAMES = {"tz": "Time zone", "rows": "Rows", "usual": "Usually", "multiple": "× usual", "day": "Day", "hour": "Hour"}
COLORS = {"anomaly": "d93f0b", "dataset": "5319e7", "table": "0e8a16", "standing": "1d76db", "one-off": "c5def5", "has-fix": "fbca04"}
# the machine-readable part of an issue: where the proposal sits, so the pages can mark it
META = re.compile(r"<!-- silverhand (\{.*?\}) -->", re.S)


class GitHubError(RuntimeError):
    def __init__(self, status: int, message: str):
        self.status = status
        super().__init__(f"GitHub {status}: {message}")


@dataclass(frozen=True)
class Settings:
    rules_path: str = "rules"
    label_prefix: str = ""
    branch_prefix: str = "rule/"

    @classmethod
    def from_env(cls) -> Settings:
        path = os.environ.get("SILVERHAND_RULES_PATH", "rules").strip().strip("/") or "rules"
        return cls(
            rules_path=path,
            label_prefix=os.environ.get("SILVERHAND_LABEL_PREFIX", "").strip(),
            branch_prefix=os.environ.get("SILVERHAND_BRANCH_PREFIX", "rule/").strip() or "rule/",
        )

    def label(self, name: str) -> str:
        return self.label_prefix + name

    def unlabel(self, name: str) -> str | None:
        """A label's own name without the prefix; None for labels that are not the app's."""
        return name[len(self.label_prefix):] if name.startswith(self.label_prefix) else None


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

    def __init__(self, repo: str, settings: Settings | None = None, token: str | None = None):
        self.repo = repo
        self.settings = settings or Settings()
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
    return GitHub(r, Settings.from_env()) if r else None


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


def rule_path(doc: dict[str, Any], settings: Settings) -> str:
    return f"{settings.rules_path}/{doc['dataset']}/{doc['table']}/{doc['id']}.yaml"


def to_yaml(doc: dict[str, Any]) -> str:
    return yaml.safe_dump(doc, sort_keys=False, allow_unicode=True, width=120)


# ------------------------------------------------------------------------------------------ rows it covers
@dataclass
class Impact:
    """What the proposal covers in silver as it is now: what a reviewer weighs a rule by."""

    rows: int  # in the table
    matches: int  # rows the predicate picks
    touched: int | None  # rows the countermeasure would change (None: no countermeasure)
    kind: str | None = None

    def text(self) -> str:
        s = f"{self.matches:,} of {self.rows:,} rows in silver ({self.matches / max(self.rows, 1):.2%})"
        if self.touched is not None and self.touched != self.matches:
            s += f"; {self.kind} would touch {self.touched:,} of them"
        return s


def _q(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def impact(count: Any, table: str, columns: list[str], predicate: dict[str, Any], cm: dict[str, Any] | None) -> Impact:
    """Count in SQL (``count(sql) -> int``) the rows the rule would change.

    Row removals and most value fixes touch every matching row; ``dedupe`` touches the repeats among them, as
    ``silverhand.apply`` reports them. ``impute`` with ``only_null`` changes only the matching rows that are null
    (``apply`` reports every matching row for it, since it marks them all as seen).
    """
    cond = to_sql(predicate)
    t = _q(table)
    rows = count(f"SELECT count(*) FROM {t}")
    matches = count(f"SELECT count(*) FROM {t} WHERE {cond}")
    touched = None
    if cm:
        p = cm.get("params") or {}
        touched = matches
        if cm["kind"] == "dedupe":
            keys = p.get("keys") or [c for c in columns if not c.startswith("_sh_")]
            k = ", ".join(_q(c) for c in keys)
            touched = matches - count(f"SELECT count(*) FROM (SELECT DISTINCT {k} FROM {t} WHERE {cond})")
        elif cm["kind"] == "impute" and p.get("only_null"):
            cols = p.get("columns") or [p.get("column")]
            nulls = " OR ".join(f"{_q(c)} IS NULL" for c in cols if c)
            touched = count(f"SELECT count(*) FROM {t} WHERE ({cond}) AND ({nulls})")
    return Impact(rows=rows, matches=matches, touched=touched, kind=cm["kind"] if cm else None)


# ----------------------------------------------------------------------------------------------- the issue
def _fmt(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:,.2f}" if abs(v) < 1000 else f"{v:,.0f}"
    if isinstance(v, int):
        return f"{v:,}"
    if isinstance(v, (dict, list)):
        return "`" + json.dumps(v, ensure_ascii=False) + "`"
    return str(v)


def meta_comment(*, dataset: str, table: str, predicate: dict[str, Any], scope: str, rule_id: str | None) -> str:
    m = {"v": 1, "dataset": dataset, "table": table, "scope": scope, "predicate": predicate, "rule_id": rule_id}
    # "--" would end the comment early
    return "<!-- silverhand " + json.dumps(m, ensure_ascii=False).replace("--", "\\u002d\\u002d") + " -->"


def issue_body(
    *, description: str, dataset: str, table: str, columns: list[str], predicate: dict[str, Any], scope: str,
    snapshot: dict[str, Any], page_url: str | None, rule: dict[str, Any] | None, settings: Settings,
    impact: Impact | None = None,
) -> str:
    lines = [description.strip() or "_No description._", ""]
    lines += ["| | |", "|---|---|", f"| Dataset | `{dataset}` |", f"| Table | `{table}` |"]
    if columns:
        lines.append(f"| Columns | {', '.join(f'`{c}`' for c in columns)} |")
    lines.append(f"| Where | `{describe(predicate)}` |")
    if impact is not None:
        lines.append(f"| Covers now | {impact.text()} |")
    lines.append(f"| Scope | {scope} |")
    for k, v in snapshot.items():
        if v is not None and k != "source":
            lines.append(f"| {NAMES.get(k, k.replace('_', ' ').capitalize())} | {_fmt(v)} |")
    if snapshot.get("source"):
        page = f"[{snapshot['source']}]({page_url})" if page_url else snapshot["source"]
        lines.append(f"| Proposed from | {page} |")
    lines.append("")
    if rule is not None:
        lines += ["### Proposed rule", "", f"The draft pull request adds it as `{rule_path(rule, settings)}`.", "",
                  "```yaml", to_yaml(rule).rstrip(), "```"]
    else:
        pred = {k: v for k, v in predicate.items() if k != "table"}
        lines += ["### Rows", "", "No countermeasure proposed yet: to fix these rows, open a pull request that adds a "
                  f"rule file under `{settings.rules_path}/{dataset}/{table}/` with this predicate.", "",
                  "```yaml", to_yaml({"predicate": pred}).rstrip(), "```"]
    lines += ["", meta_comment(dataset=dataset, table=table, predicate=predicate, scope=scope,
                               rule_id=rule["id"] if rule else None)]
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
    impact: dict[str, Any] | None = None

    def as_dict(self) -> dict[str, Any]:
        return self.__dict__.copy()


def _labels(s: Settings, dataset: str, table: str, scope: str, has_fix: bool) -> list[str]:
    names = ["anomaly", f"dataset:{dataset}", f"table:{table}", scope] + (["has-fix"] if has_fix else [])
    return [s.label(n) for n in names]


def ensure_labels(gh: GitHub, names: list[str]) -> None:
    have = {lab["name"] for lab in gh.request("GET", "/labels?per_page=100") or []}
    for n in names:
        if n not in have:
            own = gh.settings.unlabel(n) or n
            color = COLORS.get(own.split(":")[0], "ededed")
            try:
                gh.request("POST", "/labels", {"name": n, "color": color})
            except GitHubError as e:
                if e.status != 422:  # 422: someone made it in the meantime
                    raise


def _labels_q(*names: str) -> str:
    return urllib.parse.quote(",".join(names), safe=",:")


def open_issues(gh: GitHub, dataset: str, table: str) -> list[dict[str, Any]]:
    """Open proposals for this table: shown in the dialog, so the same thing is not filed twice."""
    s = gh.settings
    q = _labels_q(s.label("anomaly"), s.label(f"dataset:{dataset}"), s.label(f"table:{table}"))
    try:
        items = gh.request("GET", f"/issues?state=open&per_page=50&labels={q}")
    except GitHubError as e:
        if e.status == 404:
            return []
        raise
    return [
        {"number": i["number"], "title": i["title"], "url": i["html_url"], "created_at": i["created_at"],
         "has_fix": any(lab["name"] == s.label("has-fix") for lab in i.get("labels", []))}
        for i in items or [] if "pull_request" not in i
    ]


def file_proposal(
    gh: GitHub, *, dataset: str, table: str, title: str, description: str, columns: list[str],
    predicate: dict[str, Any], scope: str, snapshot: dict[str, Any], page_url: str | None,
    countermeasure: dict[str, Any] | None, impact: Impact | None = None,
) -> Filed:
    """Open the issue and, with a countermeasure, the pull request that adds its rule.

    The rule is checked against the schema before anything is sent (``ValueError`` lists the problems). Its id
    is ``<table>-<issue number>``: unique in the repo, and known only once the issue exists, so a placeholder
    issue number is used for the check.
    """
    s = gh.settings

    def make(issue: int | None) -> dict[str, Any] | None:
        if not countermeasure:
            return None
        return rule_doc(rule_id=f"{slug(table)}-{issue or 1}", title=title, description=description, issue=issue,
                        dataset=dataset, table=table, scope=scope, predicate=predicate,
                        countermeasure=countermeasure, page_url=page_url)

    def body(rule: dict[str, Any] | None) -> str:
        return issue_body(description=description, dataset=dataset, table=table, columns=columns,
                          predicate=predicate, scope=scope, snapshot=snapshot, page_url=page_url, rule=rule,
                          settings=s, impact=impact)

    draft = make(1)
    if draft is not None:
        problems = check_rule(draft)
        if problems:
            raise ValueError("the rule would not pass the rules repo's check:\n" + "\n".join(problems))

    labels = _labels(s, dataset, table, scope, countermeasure is not None)
    ensure_labels(gh, labels)
    # without a countermeasure the body is final at once; with one, it names the rule once the number is known
    issue = gh.request("POST", "/issues", {"title": title, "body": body(None if draft is None else draft), "labels": labels})
    filed = Filed(issue_number=issue["number"], issue_url=issue["html_url"], labels=labels,
                  impact=impact.__dict__.copy() if impact else None)
    rule = make(issue["number"])
    if rule is None:
        return filed

    gh.request("PATCH", f"/issues/{issue['number']}", {"body": body(rule)})
    filed.rule_id, filed.rule_path = rule["id"], rule_path(rule, s)
    try:
        filed.pull_number, filed.pull_url = open_rule_pull(gh, rule, title=title, issue=issue["number"], impact=impact)
    except GitHubError as e:
        # the issue stands on its own: say so there and in the answer, rather than lose it
        filed.pull_error = str(e)
        gh.request("POST", f"/issues/{issue['number']}/comments",
                   {"body": f"Could not open the pull request with the rule: {e}. Add `{filed.rule_path}` by hand."})
    return filed


def open_rule_pull(gh: GitHub, rule: dict[str, Any], *, title: str, issue: int, impact: Impact | None = None) -> tuple[int, str]:
    s = gh.settings
    info = gh.request("GET", "")
    base = info["default_branch"]
    sha = gh.request("GET", f"/git/ref/heads/{base}")["object"]["sha"]
    branch = f"{s.branch_prefix}{rule['id']}"
    gh.request("POST", "/git/refs", {"ref": f"refs/heads/{branch}", "sha": sha})
    path = rule_path(rule, s)
    gh.request("PUT", f"/contents/{path}", {
        "message": f"Rule {rule['id']}: {title}",
        "content": base64.b64encode(to_yaml(rule).encode()).decode(),
        "branch": branch,
    })
    covers = f"\n\nOn silver as it was when proposed, the rule covers {impact.text()}." if impact else ""
    pr = {"title": f"Rule: {title}", "head": branch, "base": base,
          "body": f"Closes #{issue}.\n\nAdds `{path}`. Merging it deploys the rule: the next silver ETL run applies it.{covers}\n"}
    try:
        p = gh.request("POST", "/pulls", {**pr, "draft": True})
    except GitHubError as e:
        if e.status != 422 or "draft" not in str(e).lower():
            raise
        p = gh.request("POST", "/pulls", pr)  # drafts need a paid plan on private repos
    return p["number"], p["html_url"]
