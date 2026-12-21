"""Demo silver job: raw → silverhand.apply → silver.

    uv run python examples/etl_job.py                       # every table of the default dataset (warehouse)
    uv run python examples/etl_job.py orders                # one table
    uv run python examples/etl_job.py --dataset atelier     # another dataset
    uv run python examples/etl_job.py --rules ../rules-repo # rule files from a checkout of the rules repo

Reads data/<dataset>/raw/<table>.parquet, applies the countermeasures for the table,
writes data/<dataset>/silver/<table>.parquet (and <table>__quarantine.parquet when
rows were quarantined). The web app reloads the silver tables automatically.

Where the countermeasures come from:
- with --rules (or SILVERHAND_RULES): every enabled rule file of the dataset in that rules
  repo checkout (what is merged is deployed). Rows touched per rule, with the repo's
  commit, are appended to data/<dataset>/apply_log.jsonl.
- otherwise: the *deployed* anomalies in data/<dataset>/control.sqlite, which logs rows touched.
"""

from __future__ import annotations

import json
import os
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

import silverhand as sh

ROOT = Path(os.environ.get("SILVERHAND_DATA", "data"))
DATA = ROOT  # set in main(): the dataset's directory


def run(table: str, ctx: sh.Context | sh.RuleSet, run_id: str) -> None:
    df = pd.read_parquet(DATA / "raw" / f"{table}.parquet")
    clean, report = ctx.apply(df, table=table)
    if isinstance(ctx, sh.RuleSet) and report.entries:
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with open(DATA / "apply_log.jsonl", "a", encoding="utf-8") as f:
            for rec in ctx.log_records(report, run_id=run_id, applied_at=now):
                f.write(json.dumps(rec) + "\n")
    out = DATA / "silver" / f"{table}.parquet"
    tmp = out.with_suffix(".tmp")
    clean.to_parquet(tmp, index=False)
    tmp.replace(out)
    qpath = DATA / "silver" / f"{table}__quarantine.parquet"
    if report.quarantined is not None and len(report.quarantined):
        report.quarantined.to_parquet(qpath, index=False)
    elif qpath.exists():
        qpath.unlink()
    print(report)


def main() -> None:
    global DATA
    args = sys.argv[1:]
    name = os.environ.get("SILVERHAND_DATASET", "warehouse")
    if "--dataset" in args:
        i = args.index("--dataset")
        name = args[i + 1]
        del args[i : i + 2]
    rules = os.environ.get("SILVERHAND_RULES")
    if "--rules" in args:
        i = args.index("--rules")
        rules = args[i + 1]
        del args[i : i + 2]
    # SILVERHAND_DATA is one dataset (it holds meta.json) or a folder of them
    DATA = ROOT if (ROOT / "meta.json").exists() else ROOT / name
    ctx: sh.Context | sh.RuleSet
    if rules:
        ds = "default" if DATA == ROOT else name  # the name the app files proposals under
        ctx = sh.load_rules(rules, dataset=ds)
        print(f"{len(ctx.rules)} rules for {ds} from {rules}" + (f" at {ctx.commit[:10]}" if ctx.commit else "")
              + (f" ({len(ctx.skipped)} disabled)" if ctx.skipped else ""))
    else:
        ctx = sh.connect(DATA / "control.sqlite")
    run_id = "run_" + uuid.uuid4().hex[:10]
    tables = args or sorted(p.stem for p in (DATA / "raw").glob("*.parquet"))
    for t in tables:
        run(t, ctx, run_id)


if __name__ == "__main__":
    main()
