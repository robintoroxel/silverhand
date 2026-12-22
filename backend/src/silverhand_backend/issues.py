"""Findings as GitHub issues, countermeasures as rule files in pull requests.

With ``SILVERHAND_RULES_REPO=owner/repo`` set, **Flag for review** opens an issue in that repo: what looks
different, where, and how many rows it covers. Whoever flags it need not know the cause or a fix: the issue starts
as ``needs-triage``, and someone who knows the data replaces that label with their verdict (``TRIAGE``). When the
proposal has a countermeasure, a draft pull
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
import threading
import time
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
COLORS = {"anomaly": "d93f0b", "dataset": "5319e7", "table": "0e8a16", "standing": "1d76db", "one-off": "c5def5", "has-fix": "fbca04",
          "needs-triage": "e4e669", "confirmed": "b60205", "expected": "c2e0c6", "duplicate": "cfd3d7", "unclear": "d4c5f9"}
# What a finding looks like, in words that need no knowledge of the data (the dialog lists them in this order).
SYMPTOMS = {
    "rows-missing": "rows missing, or fewer than usual",
    "rows-extra": "more rows than usual, or repeated rows",
    "values-off": "values unusually high, low or constant",
    "values-empty": "empty or placeholder values",
    "values-new": "new or differently written values",
    "dates-odd": "strange dates or times",
    "columns-disagree": "columns that don't fit together",
    "other": "something else",
}
# The triage labels, one per issue. When several are set the first here counts, so a verdict wins over a
# ``needs-triage`` nobody removed, and "a real problem" over "nothing wrong".
TRIAGE = {
    "confirmed": "a real problem: it needs a fix, in the source or as a rule",
    "duplicate": "the same as another finding: link it",
    "expected": "real but unusual (a sale, a holiday, a clock change): nothing to fix",
    "unclear": "can't tell yet: say what is missing",
    "needs-triage": "nobody has judged it yet",
}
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


def impact(count: Any, table: str, columns: list[str], predicate: dict[str, Any], cm: dict[str, Any] | None,
           parts: list[dict[str, Any]] | None = None) -> Impact:
    """Count in SQL (``count(sql) -> int``) the rows the rule would change.

    Row removals and most value fixes touch every matching row; ``dedupe`` touches the repeats among them, as
    ``silverhand.apply`` reports them. ``impute`` with ``only_null`` changes only the matching rows that are null
    (``apply`` reports every matching row for it, since it marks them all as seen). With ``parts`` (one rule each),
    the rows any of their predicates picks.
    """
    cond = " OR ".join(f"({to_sql(x['predicate'])})" for x in parts) if parts else to_sql(predicate)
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


def meta_comment(*, dataset: str, table: str, columns: list[str], predicate: dict[str, Any], scope: str,
                 rule_id: str | None, symptom: str | None = None) -> str:
    m = {"v": 1, "dataset": dataset, "table": table, "columns": columns, "scope": scope, "predicate": predicate,
         "rule_id": rule_id}
    if symptom:
        m["symptom"] = symptom
    # "--" would end the comment early
    return "<!-- silverhand " + json.dumps(m, ensure_ascii=False).replace("--", "\\u002d\\u002d") + " -->"


def issue_body(
    *, description: str, dataset: str, table: str, columns: list[str], predicate: dict[str, Any], scope: str,
    snapshot: dict[str, Any], page_url: str | None, rule: dict[str, Any] | None, settings: Settings,
    impact: Impact | None = None, rules: list[dict[str, Any]] | None = None, rule_id: str | None = None,
    symptom: str | None = None, possible_cause: str = "",
) -> str:
    """With ``rules``, several rules proposed together (one file each, in one pull request); ``rule_id`` names them
    all, as the pull request's branch does."""
    lines = [description.strip() or "_No description._", ""]
    if possible_cause.strip():
        lines += ["**Possible cause** (a guess, not confirmed): " + possible_cause.strip(), ""]
    lines += ["| | |", "|---|---|", f"| Dataset | `{dataset}` |", f"| Table | `{table}` |"]
    if symptom:
        lines.append(f"| Looks like | {SYMPTOMS[symptom]} |")
    if columns:
        lines.append(f"| Columns | {', '.join(f'`{c}`' for c in columns)} |")
    if rules:
        for r in rules:
            lines.append(f"| Where ({r['id'].rsplit('-', 1)[-1]}) | `{describe(r['predicate'])}` |")
    else:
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
    if rules:
        lines += [f"### Proposed rules ({len(rules)})", "", "The draft pull request adds one file per rule: drop a file from it "
                  "to leave that rule out.", ""]
        for r in rules:
            lines += [f"`{rule_path(r, settings)}`: {r['title']}", "", "```yaml", to_yaml(r).rstrip(), "```", ""]
        lines.pop()
    elif rule is not None:
        lines += ["### Proposed rule", "", f"The draft pull request adds it as `{rule_path(rule, settings)}`.", "",
                  "```yaml", to_yaml(rule).rstrip(), "```"]
    else:
        pred = {k: v for k, v in predicate.items() if k != "table"}
        lines += ["### Rows", "", "No fix proposed yet. Once the finding is confirmed, a pull request can add a "
                  f"rule file under `{settings.rules_path}/{dataset}/{table}/` with this predicate.", "",
                  "```yaml", to_yaml({"predicate": pred}).rstrip(), "```"]
    lines += ["", "### Triage", "", f"For someone who knows this data: replace the label `{settings.label('needs-triage')}` with one of", ""]
    lines += [f"- `{settings.label(k)}`: {v}" for k, v in TRIAGE.items() if k != "needs-triage"]
    lines += ["", meta_comment(dataset=dataset, table=table, columns=columns, predicate=predicate, scope=scope,
                               rule_id=rule_id or (rule["id"] if rule else None), symptom=symptom)]
    return "\n".join(lines) + "\n"


@dataclass
class Filed:
    issue_number: int
    issue_url: str
    rule_id: str | None = None
    rule_path: str | None = None
    rule_paths: list[str] = field(default_factory=list)
    pull_number: int | None = None
    pull_url: str | None = None
    pull_error: str | None = None
    labels: list[str] = field(default_factory=list)
    impact: dict[str, Any] | None = None

    def as_dict(self) -> dict[str, Any]:
        return self.__dict__.copy()


def _labels(s: Settings, dataset: str, table: str, scope: str, has_fix: bool) -> list[str]:
    names = ["anomaly", f"dataset:{dataset}", f"table:{table}", scope, "needs-triage"] + (["has-fix"] if has_fix else [])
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
    countermeasure: dict[str, Any] | None, impact: Impact | None = None, parts: list[dict[str, Any]] | None = None,
    symptom: str | None = None, possible_cause: str = "",
) -> Filed:
    """Open the issue and, with a countermeasure, the pull request that adds its rule.

    The rule is checked against the schema before anything is sent (``ValueError`` lists the problems). Its id
    is ``<table>-<issue number>``: unique in the repo, and known only once the issue exists, so a placeholder
    issue number is used for the check.

    ``parts`` (``{"title", "predicate"}`` each, with a countermeasure) propose several rules together: one issue,
    one pull request with a file per part, ids ``<table>-<issue number>-<n>``. ``predicate`` is then what they share
    (their time window, say), for the marks on the pages.
    """
    s = gh.settings
    if symptom is not None and symptom not in SYMPTOMS:
        raise ValueError(f"symptom must be one of {', '.join(SYMPTOMS)}, not {symptom!r}")
    if parts and not countermeasure:
        raise ValueError("rules proposed together need a countermeasure")

    def make_all(issue: int | None) -> list[dict[str, Any]]:
        return [rule_doc(rule_id=f"{slug(table)}-{issue or 1}-{k + 1}", title=x["title"], description=description,
                         issue=issue, dataset=dataset, table=table, scope=scope, predicate=x["predicate"],
                         countermeasure=countermeasure, page_url=page_url)  # type: ignore[arg-type]
                for k, x in enumerate(parts or [])]

    def make(issue: int | None) -> dict[str, Any] | None:
        if not countermeasure or parts:
            return None
        return rule_doc(rule_id=f"{slug(table)}-{issue or 1}", title=title, description=description, issue=issue,
                        dataset=dataset, table=table, scope=scope, predicate=predicate,
                        countermeasure=countermeasure, page_url=page_url)

    def body(rule: dict[str, Any] | None, issue: int | None = None) -> str:
        rules = make_all(issue) if parts else None
        return issue_body(description=description, dataset=dataset, table=table, columns=columns,
                          predicate=predicate, scope=scope, snapshot=snapshot, page_url=page_url, rule=rule,
                          settings=s, impact=impact, rules=rules,
                          rule_id=f"{slug(table)}-{issue}" if parts and issue else None,
                          symptom=symptom, possible_cause=possible_cause)

    draft = make(1)
    for d in ([draft] if draft is not None else []) + make_all(1):
        problems = check_rule(d)
        if problems:
            raise ValueError("the rule would not pass the rules repo's check:\n" + "\n".join(problems))

    labels = _labels(s, dataset, table, scope, countermeasure is not None)
    ensure_labels(gh, labels + [s.label(n) for n in TRIAGE if s.label(n) not in labels])  # the verdicts, ready to pick
    # without a countermeasure the body is final at once; with one, it names the rule once the number is known
    issue = gh.request("POST", "/issues", {"title": title, "body": body(None if draft is None else draft), "labels": labels})
    filed = Filed(issue_number=issue["number"], issue_url=issue["html_url"], labels=labels,
                  impact=impact.__dict__.copy() if impact else None)
    if parts:
        rules = make_all(issue["number"])
        gh.request("PATCH", f"/issues/{issue['number']}", {"body": body(None, issue["number"])})
        filed.rule_id = f"{slug(table)}-{issue['number']}"
        filed.rule_paths = [rule_path(r, s) for r in rules]
        try:
            filed.pull_number, filed.pull_url = open_rule_pull(gh, rules, title=title, issue=issue["number"],
                                                               impact=impact, branch_id=filed.rule_id)
        except GitHubError as e:
            filed.pull_error = str(e)
            gh.request("POST", f"/issues/{issue['number']}/comments",
                       {"body": f"Could not open the pull request with the rules: {e}. Add "
                                f"{', '.join(f'`{x}`' for x in filed.rule_paths)} by hand."})
        return filed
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


def open_rule_pull(gh: GitHub, rule: dict[str, Any] | list[dict[str, Any]], *, title: str, issue: int,
                   impact: Impact | None = None, branch_id: str | None = None) -> tuple[int, str]:
    """A draft pull request that adds the rule file, or several (a branch named after ``branch_id`` then)."""
    s = gh.settings
    rules = rule if isinstance(rule, list) else [rule]
    info = gh.request("GET", "")
    base = info["default_branch"]
    sha = gh.request("GET", f"/git/ref/heads/{base}")["object"]["sha"]
    branch = f"{s.branch_prefix}{branch_id or rules[0]['id']}"
    gh.request("POST", "/git/refs", {"ref": f"refs/heads/{branch}", "sha": sha})
    paths = []
    for r in rules:
        path = rule_path(r, s)
        paths.append(path)
        gh.request("PUT", f"/contents/{path}", {
            "message": f"Rule {r['id']}: {r['title'] if len(rules) > 1 else title}",
            "content": base64.b64encode(to_yaml(r).encode()).decode(),
            "branch": branch,
        })
    one = len(rules) == 1
    covers = f"\n\nOn silver as it was when proposed, the rule{'' if one else 's'} cover{'s' if one else ''} {impact.text()}." if impact else ""
    adds = f"`{paths[0]}`" if one else ", ".join(f"`{x}`" for x in paths) + " (drop a file to leave that rule out)"
    pr = {"title": f"Rule{'' if one else 's'}: {title}", "head": branch, "base": base,
          "body": f"Closes #{issue}.\n\nAdds {adds}. Merging it deploys the rule{'' if one else 's'}: the next silver ETL run "
                  f"applies {'it' if one else 'them'}.{covers}\n"}
    try:
        p = gh.request("POST", "/pulls", {**pr, "draft": True})
    except GitHubError as e:
        if e.status != 422 or "draft" not in str(e).lower():
            raise
        p = gh.request("POST", "/pulls", pr)  # drafts need a paid plan on private repos
    return p["number"], p["html_url"]


# ------------------------------------------------------------------------------------- what became of them
# Where each proposal stands, from its issue and the pull request with its rule:
#   proposed   the issue is open, no rule (or its pull request was closed unmerged)
#   in-review  the issue is open, the rule's pull request too
#   deployed   the rule's pull request is merged
#   dismissed  labelled expected, or closed as not planned: not an anomaly
#   closed     the issue was closed otherwise, without a merged rule
STATUSES = ("proposed", "in-review", "deployed", "dismissed", "closed")
TTL = 30.0  # seconds a listing is reused: the pages ask every minute, and after each proposal

_cache: dict[tuple[str, str, Settings], tuple[float, list[dict[str, Any]]]] = {}
_cache_lock = threading.Lock()
# issues filed from here that GitHub's (label-filtered) listing may not show yet: it lags a moment behind
_recent: dict[tuple[str, str], set[int]] = {}


def _pages(gh: GitHub, path: str, most: int = 10) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for page in range(1, most + 1):
        got = gh.request("GET", f"{path}&per_page=100&page={page}") or []
        out += got
        if len(got) < 100:
            break
    return out


_YAML_BLOCK = re.compile(r"```yaml\n(.*?)```", re.S)
_COLUMNS_ROW = re.compile(r"^\| Columns \| (.*) \|$", re.M)


def meta_of(body: str | None, labels: list[str], settings: Settings) -> dict[str, Any]:
    """Where an issue's proposal sits: from its hidden comment, else (issues filed before it) from its YAML block,
    its Columns row and its labels."""
    body = body or ""
    m = META.search(body)
    if m:
        try:
            return json.loads(m.group(1))
        except ValueError:
            pass
    own = [x for x in (settings.unlabel(n) for n in labels) if x]
    meta: dict[str, Any] = {
        "table": next((x.split(":", 1)[1] for x in own if x.startswith("table:")), None),
        "dataset": next((x.split(":", 1)[1] for x in own if x.startswith("dataset:")), None),
        "scope": "standing" if "standing" in own else "one-off" if "one-off" in own else None,
        "columns": [], "predicate": {}, "rule_id": None,
    }
    b = _YAML_BLOCK.search(body)
    if b:
        try:
            doc = yaml.safe_load(b.group(1)) or {}
        except yaml.YAMLError:
            doc = {}
        if isinstance(doc, dict):
            meta["predicate"] = doc.get("predicate") or {}
            meta["rule_id"] = doc.get("id")
            meta["table"] = doc.get("table") or meta["table"]
    c = _COLUMNS_ROW.search(body)
    if c:
        meta["columns"] = re.findall(r"`([^`]+)`", c.group(1))
    return meta


def triage_of(labels: list[str], settings: Settings) -> str | None:
    """The verdict on an issue, from its labels; None for issues filed before there was triage."""
    own = {settings.unlabel(n) for n in labels}
    return next((t for t in TRIAGE if t in own), None)


def status_of(issue: dict[str, Any], pull: dict[str, Any] | None, triage: str | None = None) -> str:
    if pull and pull.get("merged_at"):
        return "deployed"
    if triage == "expected":
        return "dismissed"
    if issue["state"] == "open":
        return "in-review" if pull and pull["state"] == "open" else "proposed"
    return "dismissed" if issue.get("state_reason") == "not_planned" else "closed"


def _ms(v: Any) -> float | None:
    if v in (None, ""):
        return None
    try:
        from silverhand.predicate import to_ts

        return to_ts(v).value / 1e6
    except (ValueError, TypeError):
        return None


def window(predicate: dict[str, Any], x: str | None) -> tuple[float | None, float | None]:
    """The time a predicate covers, ms (naive UTC): its time window, or an equality on the table's time column
    (a placeholder date), as one second."""
    t = predicate.get("time") or {}
    if t.get("start") is not None or t.get("end") is not None:
        return _ms(t.get("start")), _ms(t.get("end"))
    for w in predicate.get("where") or []:
        if x and w.get("column") == x and w.get("op") == "eq":
            a = _ms(w.get("value"))
            if a is not None:
                return a, a + 1000
    return None, None


def proposals(gh: GitHub, dataset: str, *, fresh: bool = False) -> list[dict[str, Any]]:
    """Every proposal of the dataset in the rules repo, newest first, with its status and its pull request."""
    key = (gh.repo, dataset, gh.settings)
    with _cache_lock:
        hit = _cache.get(key)
    if hit and not fresh and time.monotonic() - hit[0] < TTL:
        return hit[1]
    s = gh.settings
    q = _labels_q(s.label("anomaly"), s.label(f"dataset:{dataset}"))
    issues = [i for i in _pages(gh, f"/issues?state=all&labels={q}") if "pull_request" not in i]
    listed = {i["number"] for i in issues}
    with _cache_lock:
        missing = sorted(_recent.get((gh.repo, dataset), set()) - listed)
        _recent.get((gh.repo, dataset), set()).difference_update(listed)
    for n in missing:
        try:
            i = gh.request("GET", f"/issues/{n}")
        except GitHubError:
            continue
        if i and "pull_request" not in i:
            issues.append(i)
    pulls: dict[str, dict[str, Any]] = {}
    if issues:
        for p in _pages(gh, "/pulls?state=all"):
            ref = (p.get("head") or {}).get("ref", "")
            if ref.startswith(s.branch_prefix):
                rid = ref[len(s.branch_prefix):]
                # a rule's newest pull request counts (a closed one may have been replaced)
                if rid not in pulls or p["number"] > pulls[rid]["number"]:
                    pulls[rid] = p
    out = []
    for i in issues:
        labels = [lab["name"] for lab in i.get("labels", [])]
        meta = meta_of(i.get("body"), labels, s)
        pull = pulls.get(meta.get("rule_id") or "")
        triage = triage_of(labels, s)
        out.append({
            "number": i["number"],
            "title": i["title"],
            "url": i["html_url"],
            "status": status_of(i, pull, triage),
            "triage": triage,
            "symptom": SYMPTOMS.get(meta.get("symptom") or ""),
            "created_at": i["created_at"],
            "closed_at": i.get("closed_at"),
            "table": meta.get("table"),
            "columns": meta.get("columns") or [],
            "scope": meta.get("scope"),
            "predicate": meta.get("predicate") or {},
            "rule_id": meta.get("rule_id"),
            "pull": None if pull is None else {
                "number": pull["number"], "url": pull["html_url"], "state": pull["state"],
                "draft": bool(pull.get("draft")), "merged": bool(pull.get("merged_at")),
            },
        })
    out.sort(key=lambda p: -p["number"])
    with _cache_lock:
        _cache[key] = (time.monotonic(), out)
    return out


def forget(gh: GitHub, dataset: str | None = None, issue: int | None = None) -> None:
    """After filing one: the next listing asks GitHub again, and includes the new issue even before GitHub's
    listing does."""
    with _cache_lock:
        for k in [k for k in _cache if k[0] == gh.repo]:
            del _cache[k]
        if dataset is not None and issue is not None:
            _recent.setdefault((gh.repo, dataset), set()).add(issue)


def known_statuses(repo: str, dataset: str, settings: Settings) -> dict[int, str]:
    """The statuses last fetched, by issue number, without asking GitHub (for callers that must stay fast)."""
    with _cache_lock:
        hit = _cache.get((repo, dataset, settings))
    return {p["number"]: p["status"] for p in hit[1]} if hit else {}
