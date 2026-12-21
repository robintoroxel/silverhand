"""Build the four beyond-rows pages from the app's own data.

The value-check pages draw one row per column and one slot per day. These four keep the data, the dark zoomable
canvas and the links into the app, but each picks the layout its question needs:

  week-loom.html          every table as weeks × weekdays × hours, so the scan's baseline (the same slot in
                          earlier weeks) sits side by side; counts or the ratio to that baseline
  join-web.html           tables as nodes, keys between them as threads; orphans fray the thread, day by day
  rule-lattice.html       rules that should hold between columns, one scatter each; rows that break a rule glow
  day-constellation.html  every day as a star placed by its whole profile; odd days fly off the cloud

Joins and rules are not scan tests yet: these pages are where they could become one.

Usage, from the repository root (needs the Python workspace and generated data):

    uv run python experiments/beyond-rows/build.py              # all four
    uv run python experiments/beyond-rows/build.py join-web     # one
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from silverhand_backend import shapes as shapes_mod
from silverhand_backend.loom import MIN_HISTORY, WEEKS
from silverhand_backend.store import q

HERE = Path(__file__).resolve().parent
VC_DIR = HERE.parent / "value-checks"
SHARED = HERE.parent / "visualizations" / "src"
_spec = importlib.util.spec_from_file_location("vc_build", VC_DIR / "build.py")
vcb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vcb)
r4 = vcb.r4
ALL_TESTS = {"rows", "duplicates", "nulls", "extremes", "level", "spread", "mix", "new values", "shape"}
SAMPLE = 2500  # points per rule: up to this many rows that hold and as many that break


class Ctx(vcb.Ctx):
    def __init__(self) -> None:
        super().__init__()
        self.monday = self.days[0] - pd.Timedelta(days=self.days[0].day_of_week)
        self.weeks = int(np.ceil(((self.days[-1] - self.monday).days + 1) / 7))

    def local(self, ms: float) -> pd.Timestamp:
        return pd.Timestamp(ms, unit="ms", tz="UTC").tz_convert(self.tz).tz_localize(None)

    def slot(self, ms: float) -> int:
        """Hour index in the week grid (local time, from the Monday before the first day)."""
        return int((self.local(ms) - self.monday) / pd.Timedelta(hours=1))

    def all_finds(self) -> list[dict]:
        out = self.finds(ALL_TESTS)
        raw = {f["id"]: f for f in self.findings}
        for f in out:
            f["h0"], f["h1"] = self.slot(raw[f["id"]]["start"]), self.slot(raw[f["id"]]["end"] - 1)
        return out

    def lift(self, table: str, where: str, frm: str | None = None, limit: int = 3) -> list[dict]:
        """Categorical values over-represented among the rows matching `where`: what the broken rows share."""
        t = self.store.tables[table]
        frm = frm or f"{q(table)} t"
        out = []
        for col in t.columns:
            if col.role != "value" or col.kind not in ("categorical", "boolean"):
                continue
            c = q(col.name)
            df = self.store.df(f"SELECT CAST(t.{c} AS VARCHAR) v, count(*) n, count(*) FILTER (WHERE {where}) k FROM {frm} GROUP BY 1")
            K, N = df["k"].sum(), df["n"].sum()
            if not K:
                return []
            df["a"], df["b"] = df["k"] / K, df["n"] / N
            r = df.sort_values("a", ascending=False).iloc[0]
            if r["a"] - r["b"] > 0.1:
                out.append({"col": col.name, "v": r["v"], "share": r4(r["a"]), "base": r4(r["b"])})
        return sorted(out, key=lambda x: x["base"] - x["share"])[:limit]


# ------------------------------------------------------------------ week loom
def loom(c: Ctx) -> dict:
    nh = c.weeks * 7 * 24
    tables = []
    for t in c.tables:
        h = c.store.df(f"SELECT {c.hour_sql} h, count(*) n FROM {q(t.name)} GROUP BY 1")
        ix = ((pd.DatetimeIndex(h["h"]) - c.monday) / pd.Timedelta(hours=1)).to_numpy().astype(int)
        a = np.zeros(nh, dtype=int)
        ok = (ix >= 0) & (ix < nh)
        np.add.at(a, ix[ok], h["n"].to_numpy()[ok])
        tables.append({"name": t.name, "n": a.tolist()})
    first = int((c.days[0] - c.monday).days)
    h_lo = c.slot(min(t.x_min for t in c.tables))
    h_hi = c.slot(max(t.x_max for t in c.tables))
    return {**c.base(), "monday": c.monday.strftime("%Y-%m-%d"), "weeks": c.weeks, "first": first, "last": first + len(c.days) - 1, "h_lo": h_lo, "h_hi": h_hi,
            "baseline_weeks": WEEKS, "min_history": MIN_HISTORY, "loom": tables, "findings": c.all_finds()}


# ------------------------------------------------------------------ join web
EDGES = [
    # child, column, parent, column, time-ordered (the parent's time must come first)
    ("orders", "customer_id", "customers", "customer_id", False),
    ("invoices", "customer_id", "customers", "customer_id", False),
    ("returns", "order_id", "orders", "order_id", True),
    ("payments", "invoice_id", "invoices", "invoice_id", True),
    ("price_changes", "product_id", "products", "product_id", False),
    ("machine_events", "device_id", "sensor_readings", "device_id", False),
    ("work_orders", "device_id", "sensor_readings", "device_id", False),
]


def joins(c: Ctx) -> dict:
    edges = []
    for ch, cc, pa, pc, ordered in EDGES:
        if ch not in c.store.tables or pa not in c.store.tables:
            continue
        P = f"(SELECT {q(pc)} k, min(_x) px FROM {q(pa)} GROUP BY 1)"
        frm = f"{q(ch)} t LEFT JOIN {P} p ON t.{q(cc)} = p.k"
        miss = f"p.k IS NULL AND t.{q(cc)} IS NOT NULL"
        early = f"p.px > t._x" if ordered else "false"
        day = c.day_sql.replace("_x", "t._x")
        d = c.store.df(f"SELECT {day} d, count(*) n, count(*) FILTER (WHERE {miss}) o, count(*) FILTER (WHERE {early}) e, "
                       f"count(*) FILTER (WHERE t.{q(cc)} IS NULL) z FROM {frm} GROUP BY 1")
        s = c.store.df(f"SELECT count(DISTINCT t.{q(cc)}) FILTER (WHERE {miss}) ko, CAST(min(t.{q(cc)}) FILTER (WHERE {miss}) AS VARCHAR) lo, "
                       f"CAST(max(t.{q(cc)}) FILTER (WHERE {miss}) AS VARCHAR) hi, (SELECT CAST(min({q(pc)}) AS VARCHAR) || ' – ' || CAST(max({q(pc)}) AS VARCHAR) FROM {q(pa)}) prange, "
                       f"(SELECT count(DISTINCT {q(pc)}) FROM {q(pa)}) pk FROM {frm}").iloc[0]
        ex = c.store.df(f"SELECT CAST(t.{q(cc)} AS VARCHAR) k, count(*) n FROM {frm} WHERE {miss} GROUP BY 1 ORDER BY 2 DESC LIMIT 6")
        tc = c.store.tables[ch]
        ek = c.store.df(f"SELECT {', '.join('CAST(t.' + q(k) + ' AS VARCHAR) ' + q(k) for k in tc.key)}, CAST(t.{q(cc)} AS VARCHAR) ref, "
                        f"(t._x - p.px) / 3600000.0 lag_h FROM {frm} WHERE {early} ORDER BY lag_h LIMIT 6") if ordered else None
        edges.append({
            "child": ch, "col": cc, "parent": pa, "pcol": pc, "ordered": ordered,
            "n": [int(x) for x in c.dense(d, "n")], "o": [int(x) for x in c.dense(d, "o")], "e": [int(x) for x in c.dense(d, "e")],
            "nulls": int(d["z"].sum()), "orphan_keys": int(s["ko"] or 0), "orphan_lo": s["lo"], "orphan_hi": s["hi"],
            "parent_range": s["prange"], "parent_keys": int(s["pk"]),
            "examples": ex.to_dict("records"), "early_examples": ek.to_dict("records") if ek is not None and not ek.empty else [],
            "lift": c.lift(ch, miss, frm) if d["o"].sum() else [],
            "lift_early": c.lift(ch, early, frm) if ordered and d["e"].sum() else [],
        })
    return {**c.base(), "edges": edges, "findings": c.all_finds()}


# ------------------------------------------------------------------ rule lattice
RULES = [
    {"id": "order-total", "title": "Order total", "table": "orders", "kind": "eq", "ref": "diag", "unit": "money",
     "text": "amount = quantity × unit_price × (1 − discount_pct / 100)", "x": "quantity × unit price × (1 − discount)", "y": "amount",
     "cols": ["amount", "quantity", "unit_price", "discount_pct"],
     "from": "orders t", "key": "t.order_id", "xe": "t.quantity * t.unit_price * (1 - t.discount_pct / 100)", "ye": "t.amount",
     "tol": "0.011 + 0.001 * abs(t.amount)"},
    {"id": "price-change", "title": "Price change", "table": "price_changes", "kind": "eq", "ref": "diag", "unit": "money",
     "text": "new_price = old_price × (1 + change_pct / 100)", "x": "old price × (1 + change)", "y": "new price",
     "cols": ["new_price", "old_price", "change_pct"],
     "from": "price_changes t", "key": "t.change_id", "xe": "t.old_price * (1 + t.change_pct / 100)", "ye": "t.new_price", "tol": "0.011"},
    {"id": "payment-amount", "title": "Payment amount", "table": "payments", "kind": "eq", "ref": "diag", "unit": "money",
     "text": "payments.amount = invoice net_amount × (1 + vat_rate)", "x": "invoice net × (1 + VAT)", "y": "amount paid",
     "cols": ["amount"],
     "from": "payments t JOIN invoices i USING (invoice_id)", "key": "t.payment_id", "xe": "i.net_amount * (1 + i.vat_rate)", "ye": "t.amount", "tol": "0.011"},
    {"id": "days-late", "title": "Days late", "table": "payments", "kind": "eq", "ref": "diag", "unit": "days",
     "text": "payments.days_late = max(0, days from invoice to payment − due_days)", "x": "days after due date", "y": "days_late",
     "cols": ["days_late"],
     "from": "payments t JOIN invoices i USING (invoice_id)", "key": "t.payment_id",
     "xe": "greatest(0, epoch(t.paid_at - i.issued_at) / 86400 - i.due_days)", "ye": "t.days_late", "tol": "0.11"},
    {"id": "refund", "title": "Refund", "table": "returns", "kind": "le", "ref": "diag", "unit": "money",
     "text": "returns.refund_amount ≤ |order amount|", "x": "order amount", "y": "refund",
     "cols": ["refund_amount"],
     "from": "returns t JOIN (SELECT order_id, any_value(amount) amount FROM orders GROUP BY 1) o USING (order_id)", "key": "t.return_id",
     "xe": "abs(o.amount)", "ye": "t.refund_amount", "tol": "0.011"},
    {"id": "paid-after-issue", "title": "Paid after invoiced", "table": "payments", "kind": "ge", "ref": "zero", "unit": "lag",
     "text": "payments.paid_at ≥ invoices.issued_at", "x": "invoice issued", "y": "days from invoice to payment",
     "cols": [],
     "from": "payments t JOIN invoices i USING (invoice_id)", "key": "t.payment_id",
     "xe": "i._x", "ye": "epoch(t.paid_at - i.issued_at) / 86400", "tol": "0"},
    {"id": "returned-after-order", "title": "Returned after ordered", "table": "returns", "kind": "ge", "ref": "zero", "unit": "lag",
     "text": "returns.returned_at ≥ orders.order_ts", "x": "ordered", "y": "days from order to return",
     "cols": [],
     "from": "returns t JOIN (SELECT order_id, min(order_ts) order_ts, min(_x) ox FROM orders GROUP BY 1) o USING (order_id)", "key": "t.return_id",
     "xe": "o.ox", "ye": "epoch(t.returned_at - o.order_ts) / 86400", "tol": "0"},
]


def rules(c: Ctx) -> dict:
    out = []
    for r in RULES:
        if r["table"] not in c.store.tables:
            continue
        cmp = {"eq": "abs(({y}) - ({x})) > {tol}", "le": "({y}) > ({x}) + {tol}", "ge": "({y}) < 0 - {tol}"}[r["kind"]]
        bad = "(" + cmp.format(x=r["xe"], y=r["ye"], tol=r["tol"]) + ")"
        day = c.day_sql.replace("_x", "t._x")
        base = f"SELECT {day} d, {r['key']} k, t._x tx, ({r['xe']}) x, ({r['ye']}) y, {bad} b FROM {r['from']} WHERE ({r['xe']}) IS NOT NULL AND ({r['ye']}) IS NOT NULL"
        daily = c.store.df(f"SELECT d, count(*) n, count(*) FILTER (WHERE b) v FROM ({base}) GROUP BY 1")
        pts = c.store.df(f"(SELECT * FROM ({base}) WHERE b ORDER BY hash(k) LIMIT {SAMPLE}) UNION ALL (SELECT * FROM ({base}) WHERE NOT b ORDER BY hash(k) LIMIT {SAMPLE})")
        worst = c.store.df(f"SELECT CAST(k AS VARCHAR) k, d, x, y FROM ({base}) WHERE b ORDER BY abs(y - x) DESC LIMIT 8") if r["ref"] == "diag" else \
            c.store.df(f"SELECT CAST(k AS VARCHAR) k, d, x, y FROM ({base}) WHERE b ORDER BY y LIMIT 8")
        di = c.di(pts["d"])
        lag = r["ref"] == "zero"
        P = [[r4((x - c.store_x0) / 86_400_000) if lag else r4(x), r4(y), int(i), int(b)] + ([str(k)] if b else []) for x, y, i, b, k in zip(pts["x"], pts["y"], di, pts["b"], pts["k"])]
        n, v = c.dense(daily, "n"), c.dense(daily, "v")
        frm_lift = r["from"]
        out.append({
            **{k: r[k] for k in ("id", "title", "table", "kind", "ref", "unit", "text", "x", "y", "cols")},
            "rows": int(n.sum()), "broken": int(v.sum()), "n": [int(x) for x in n], "v": [int(x) for x in v], "pts": P,
            "worst": [{"k": w.k, "day": int(c.di(pd.Series([w.d]))[0]), "x": r4(float(w.x)) if not lag else None, "y": r4(float(w.y))} for w in worst.itertuples()],
            "lift": c.lift(r["table"], bad, frm_lift) if v.sum() else [],
        })
    return {**c.base(), "rules": out, "findings": c.all_finds()}


# ------------------------------------------------------------------ day constellation
SCALE_FLOOR = {"rows": 0.05, "level": 0.05, "spread": 0.05, "extremes": 0.002, "mix": 0.01, "nulls": 0.002, "duplicates": 0.002, "new values": 1, "shape": 0.005}


def constellation(c: Ctx) -> dict:
    nd = len(c.days)
    feats: list[dict] = []
    cols: list[np.ndarray] = []

    def add(test: str, table: str, column: str | None, what: str, x, valid=None) -> None:
        x = np.asarray(x, dtype=float)
        if valid is not None:
            x = np.where(valid, x, np.nan)
        if np.nanstd(x) == 0 or np.isnan(x).all():
            return
        feats.append({"test": test, "table": table, "column": column, "what": what})
        cols.append(x)

    tide, strat, weav, echo = vcb.tides(c), vcb.strata(c), vcb.weave(c), vcb.echoes(c)
    rows = {t["table"]: np.array(t["n"], float) for t in weav["weave"]}
    for name, n in rows.items():
        add("rows", name, None, "rows (log)", np.log1p(n))
    for col in tide["cols"]:
        qq = np.array([[np.nan if v is None else v for v in row] for row in col["q"]])
        iqr = max(col["p75"] - col["p25"], 1e-9)
        ok = np.array(col["n"]) > 0
        add("level", col["table"], col["col"], "median, in IQRs", (qq[2] - col["p50"]) / iqr, ok)
        add("spread", col["table"], col["col"], "spread (log ratio)", np.log((qq[3] - qq[1] + 1e-9 * iqr) / iqr), ok)
        add("extremes", col["table"], col["col"], "far-out share", (np.array(col["xl"]) + np.array(col["xh"])) / np.maximum(1, col["n"]), ok)
    for col in strat["cols"]:
        R = np.array(col["rows"], float)
        layers = [np.array(v["n"], float) for v in col["values"]] + [np.array(col["other"], float)]
        layers.append(np.maximum(0, R - sum(layers)))
        M = np.array(layers) / np.maximum(1, R)
        mean = np.array(layers).sum(1) / max(1, R.sum())
        add("mix", col["table"], col["col"], "mix distance", 0.5 * np.abs(M - mean[:, None]).sum(0), R > 0)
        born = np.zeros(nd)
        for v in col["values"]:
            if v["new"]:
                born[v["first"]] += 1
        add("new values", col["table"], col["col"], "values first seen", born)
    for t in weav["weave"]:
        n = np.array(t["n"], float)
        for col in t["cols"]:
            if not col.get("never"):
                add("nulls", t["table"], col["col"], "null share", np.array(col["k"]) / np.maximum(1, n), n > 0)
    for t in echo["echoes"]:
        n = np.array(t["n"], float)
        add("duplicates", t["table"], None, "copied share", np.array(t["dup"]) / np.maximum(1, n), n > 0)
    # format shapes: share of values in a shape that is not usual for the column
    prof = shapes_mod.profile(c.store, c.tz)
    if prof["grain"] == "day":
        pdays = pd.DatetimeIndex(pd.to_datetime(prof["starts"], unit="ms", utc=True)).tz_convert(c.tz).tz_localize(None).normalize()
        pix = c.days.get_indexer(pdays)
        for col in prof["columns"]:
            tot, rare = np.zeros(nd), np.zeros(nd)
            for s in col["shapes"]:
                for i, k, _ in s["cells"]:
                    if pix[i] >= 0:
                        tot[pix[i]] += k
                        if not s["usual"]:
                            rare[pix[i]] += k
            add("shape", col["table"], col["column"], "unusual-shape share", rare / np.maximum(1, tot), tot > 0)

    X = np.array(cols).T  # days × features
    wd = np.array([d.day_of_week for d in c.days])
    # days the data covers for less than 20 hours (the first and last) would dominate the map: leave them out
    lo, hi = c.local(min(t.x_min for t in c.tables)), c.local(max(t.x_max for t in c.tables))
    cover = np.array([(min(hi, d + pd.Timedelta(days=1)) - max(lo, d)) / pd.Timedelta(hours=1) for d in c.days])
    full = cover >= 20

    def place(Xa: np.ndarray) -> dict:
        X = Xa[full]
        med = np.nanmedian(X, 0)
        mad = np.nanmedian(np.abs(X - med), 0) * 1.4826
        iqr = (np.nanpercentile(X, 75, 0) - np.nanpercentile(X, 25, 0)) / 1.349
        floor = np.array([SCALE_FLOOR[f["test"]] for f in feats])
        Z = (X - med) / np.maximum(np.maximum(mad, iqr), floor)
        Z = np.nan_to_num(Z)
        C = np.sign(Z) * np.log1p(np.maximum(0, np.abs(Z) - 1.5))  # calm below 1.5 robust sds, compressed above
        U = np.sqrt((C ** 2).sum(1))
        Cc = C - C.mean(0)
        _, sv, vt = np.linalg.svd(Cc, full_matrices=False)
        P = Cc @ vt[:2].T
        top = [[[int(j), r4(Z[i, j])] for j in np.argsort(-np.abs(C[i]))[:10] if C[i, j] != 0] for i in range(len(X))]
        load = [[[int(j), r4(vt[k, j])] for j in np.argsort(-np.abs(vt[k]))[:6]] for k in range(2)]
        ix = np.flatnonzero(full)
        xy, uu, tt = [None] * len(Xa), [None] * len(Xa), [[] for _ in Xa]
        for r, i in enumerate(ix):
            xy[i], uu[i], tt[i] = [r4(P[r, 0]), r4(P[r, 1])], r4(U[r]), top[r]
        return {"xy": xy, "u": uu, "top": tt, "axes": load,
                "var": [r4(v) for v in (sv[:2] ** 2 / max(1e-12, (sv ** 2).sum()))]}

    raw = place(X)
    # the same with the weekly rhythm taken out: each day against the median of its weekday
    Xw = X.copy()
    for d in range(7):
        m = wd == d
        Xw[m] = X[m] - np.nanmedian(X[m], 0) + np.nanmedian(X, 0)
    flat = place(Xw)

    truth = []
    tp = vcb.DATA / "truth.json"
    if tp.exists():
        tj = json.loads(tp.read_text())
        for kind, items in (("planted", tj.get("anomalies", [])), ("legit", tj.get("decoys", []))):
            for a in items:
                tm = (a.get("predicate") or {}).get("time") or {}
                if not tm.get("start"):
                    continue
                d0 = c.days.get_indexer([pd.Timestamp(tm["start"]).normalize()])[0]
                d1 = c.days.get_indexer([pd.Timestamp(tm.get("end") or tm["start"]).normalize()])[0]
                if d0 >= 0:
                    truth.append({"kind": kind, "type": a.get("type"), "table": a.get("table"), "text": a.get("description", ""), "d0": int(d0), "d1": int(d1 if d1 >= 0 else nd - 1)})
    return {**c.base(), "features": feats, "raw": raw, "flat": flat, "rows": {k: [int(x) for x in v] for k, v in rows.items()},
            "truth": truth, "findings": c.all_finds()}


# ------------------------------------------------------------------ pages
PAGES = {"week-loom": loom, "join-web": joins, "rule-lattice": rules, "day-constellation": constellation}


def main(names: list[str]) -> None:
    c = Ctx()
    c.store_x0 = float(pd.Timestamp(c.days[0]).tz_localize(c.tz).tz_convert("UTC").value / 1e6)  # first local midnight, epoch ms
    read = lambda p: Path(p).read_text(encoding="utf-8")  # noqa: E731
    parts = {"/*COMMON_CSS*/": read(SHARED / "common.css"), "/*UI_JS*/": read(SHARED / "ui.js"), "/*VC_JS*/": read(VC_DIR / "src" / "vc.js"),
             "/*VC_CSS*/": read(VC_DIR / "src" / "vc.css"), "/*MAPS_JS*/": read(HERE / "src" / "maps.js")}
    for name in names or list(PAGES):
        data = json.dumps(PAGES[name](c), separators=(",", ":"), allow_nan=False)
        s = read(HERE / "src" / f"{name}.html")
        for k, v in parts.items():
            s = s.replace(k, v)
        s = s.replace("/*DATA*/null", data)
        (HERE / f"{name}.html").write_text(vcb.HEAD + s, encoding="utf-8")
        print(f"built {name}.html  {len(s) / 1e6:.2f} MB")


if __name__ == "__main__":
    main([a.replace(".html", "") for a in sys.argv[1:]])
