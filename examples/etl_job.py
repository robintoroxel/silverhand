"""Demo silver job: raw → silverhand.apply → silver.

    uv run python examples/etl_job.py                       # every table of the default dataset (warehouse)
    uv run python examples/etl_job.py orders                # one table
    uv run python examples/etl_job.py --dataset atelier     # another dataset

Reads data/<dataset>/raw/<table>.parquet, applies every *deployed* countermeasure for the
table, writes data/silver/<table>.parquet (and <table>__quarantine.parquet when
rows were quarantined) and logs rows touched to the control schema. The web
app reloads the silver tables automatically.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pandas as pd

import silverhand as sh

ROOT = Path(os.environ.get("SILVERHAND_DATA", "data"))
DATA = ROOT  # set in main(): the dataset's directory


def run(table: str, ctx: sh.Context) -> None:
    df = pd.read_parquet(DATA / "raw" / f"{table}.parquet")
    clean, report = ctx.apply(df, table=table)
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
    # SILVERHAND_DATA is one dataset (it holds meta.json) or a folder of them
    DATA = ROOT if (ROOT / "meta.json").exists() else ROOT / name
    ctx = sh.connect(DATA / "control.sqlite")
    tables = args or sorted(p.stem for p in (DATA / "raw").glob("*.parquet"))
    for t in tables:
        run(t, ctx)


if __name__ == "__main__":
    main()
