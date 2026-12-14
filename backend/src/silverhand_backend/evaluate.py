"""silverhand-eval: run the scan on a dataset and hold its findings against the planted ground truth.

    uv run silverhand-eval                    # every dataset under data/
    uv run silverhand-eval atelier freight    # some of them
    uv run silverhand-eval --json out.json    # also write the results

Per planted anomaly: found or not, and by which tests (a finding's own test and the tests it folded in). The
tests the generator meant to find it (`detectors` in truth.json) are marked. Then which test families the
findings of the dataset fall into (what dominates it), the decoys that fire, and the findings that match
neither an anomaly nor a decoy. A finding matches an anomaly on the same table whose time window overlaps it
(an hour of slack either side). An anomaly whose detector is "strays" is found when its table has stray rows
outside its span (Daily Counts shows them; the scan works on the span).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any

import pandas as pd

from . import scan as scan_mod
from .store import Store

HOUR_MS = 3_600_000


def _ms(s: str | None, default: str) -> float:
    return pd.Timestamp(s or default).value / 1e6


# truth.json names detectors by test or by label ("format shape" is the shape test)
ALIAS = {label: test for test, label in scan_mod.TEST_LABEL.items()}


def tests_of(f: dict[str, Any]) -> set[str]:
    out = {f["test"]} | {a["test"] for a in f.get("also", [])}
    if f.get("expr") or (f.get("column") or "").find(" − ") >= 0:
        out.add("gap")
    return out


def matches(f: dict[str, Any], item: dict[str, Any]) -> bool:
    w = (item.get("predicate") or {}).get("time")
    if item["table"] != f["table"] or not w:
        return False
    return f["start"] < _ms(w.get("end"), "2200") + HOUR_MS and f["end"] > _ms(w.get("start"), "1800") - HOUR_MS


def evaluate(data_dir: Path, findings: list[dict[str, Any]] | None = None, store: Store | None = None) -> dict[str, Any]:
    truth = json.loads((data_dir / "truth.json").read_text())
    meta = json.loads((data_dir / "meta.json").read_text())
    store = store or Store(data_dir)
    t0 = time.time()
    if findings is None:
        findings = scan_mod.run_scan(store, os.environ.get("SILVERHAND_TZ") or meta.get("reporting_tz", "UTC"))
    secs = time.time() - t0
    rows = []
    for a in truth["anomalies"]:
        hit = [f for f in findings if matches(f, a)]
        by = sorted(set().union(*(tests_of(f) for f in hit))) if hit else []
        found = bool(hit)
        if "strays" in a["detectors"] or a["type"] == "placeholder_timestamp":  # rows outside the span: strays
            found = store.table(a["table"]).strays > 0
            by = by + ["strays"] if found else by
        rows.append({"id": a["id"], "table": a["table"], "type": a["type"], "found": found, "by": by,
                     "expected": a["detectors"], "expected_hit": any(ALIAS.get(d, d) in by for d in a["detectors"]),
                     "top": max((f["severity"] for f in hit), default=None)})
    decoys = [{"id": d["id"], "table": d["table"], "findings": sum(matches(f, d) for f in findings)} for d in truth["decoys"]]
    unmatched = [f for f in findings if not any(matches(f, x) for x in truth["anomalies"] + truth["decoys"])]
    fam = Counter(f["test"] for f in findings)
    true_fam = Counter(f["test"] for f in findings if any(matches(f, a) for a in truth["anomalies"]))
    return {"dataset": data_dir.name, "seconds": round(secs, 1), "findings": len(findings), "anomalies": rows, "decoys": decoys,
            "unmatched": [{"table": f["table"], "test": f["test"], "column": f["column"], "severity": f["severity"], "text": f["text"],
                           "start": pd.Timestamp(f["start"], unit="ms").isoformat()} for f in sorted(unmatched, key=lambda f: -f["severity"])],
            "families": dict(fam.most_common()), "true_families": dict(true_fam.most_common())}


def report(r: dict[str, Any]) -> str:
    a = r["anomalies"]
    out = [f"== {r['dataset']}: {sum(x['found'] for x in a)} of {len(a)} anomalies found, "
           f"{sum(x['expected_hit'] for x in a)} by the intended test · {r['findings']} findings · scan {r['seconds']} s"]
    for x in a:
        mark = "✓" if x["expected_hit"] else ("~" if x["found"] else "✗")
        out.append(f"  {mark} {x['id']:<4} {x['table']:<16} {x['type']:<26} by {', '.join(x['by']) or '–'}"
                   f"   (meant: {', '.join(x['expected'])})")
    out.append("  findings by test: " + ", ".join(f"{k} {v}" for k, v in r["families"].items()))
    out.append("  on anomalies:     " + ", ".join(f"{k} {v}" for k, v in r["true_families"].items()))
    fired = [d for d in r["decoys"] if d["findings"]]
    out.append(f"  decoys firing: {', '.join(f'{d['id']} ({d['findings']})' for d in fired) or 'none'}")
    out.append(f"  unmatched findings: {len(r['unmatched'])}")
    for f in r["unmatched"][:12]:
        out.append(f"    {f['severity']:>8.1f}  {f['table']}.{f['column'] or '(rows)'} {f['test']} @ {f['start'][:16]}: {f['text'][:110]}")
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("datasets", nargs="*")
    ap.add_argument("--data", default=os.environ.get("SILVERHAND_DATA", "data"), type=Path)
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()
    root = args.data
    dirs = [root] if (root / "meta.json").exists() else [p for p in sorted(root.iterdir()) if (p / "truth.json").exists()]
    if args.datasets:
        dirs = [d for d in dirs if d.name in args.datasets]
    if not dirs:
        sys.exit(f"no datasets under {root}")
    results = []
    for d in dirs:
        r = evaluate(d)
        results.append(r)
        print(report(r), flush=True)
    if args.json:
        args.json.write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
