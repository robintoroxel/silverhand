"""inventory: a retailer's stock as daily full snapshots, and its price list as a history table. Medium (about 0.8M rows).

Most silver tables are not events. A snapshot table holds the whole stock again every day, and a history table
(slowly changing dimension, type 2) holds one row per version of a price, valid from one date to the next,
with 9999-12-31 as the end of the version that is current. What goes wrong there is different from an event
feed: a snapshot that is missing, loaded twice, missing one warehouse or simply the day before again; a
version that is never closed, so an article has two current prices; an end before its start; history
rewritten after the fact.

Snapshot dates are dates (midnight, no time zone); the reporting time zone is UTC.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, span_of, window, write_dataset

TZ = "UTC"
START = pd.Timestamp("2026-01-01")
END = pd.Timestamp("2026-12-01")
GO_LIVE = pd.Timestamp("2026-01-01 03:00")  # the price history is migrated into the new system
WAREHOUSES = ["north", "south", "east", "west"]
OPEN_END = pd.Timestamp("9999-12-31").as_unit("us")  # the end of the current version: a placeholder, on purpose
OLD_START = pd.Timestamp("1900-01-01").as_unit("us")  # versions from before the migration are valid "since always"
CATEGORIES = ["garden", "kitchen", "tools", "lighting", "textiles", "toys"]
INVENTORY_DAY = pd.Timestamp("2026-06-30")  # half-year stocktake: every count corrected at once
NEW_RANGE = pd.Timestamp("2026-09-01")  # new articles listed (an eighth more)

LOCATION = {"stock_snapshot": ("retail", "stock"), "price_history": ("retail", "pricing")}
META = {
    "stock_snapshot": {"x": "snapshot_date", "key": ["snapshot_date", "sku", "warehouse"], "ids": ["sku"], "log": ["unit_cost"]},
    "price_history": {"x": "recorded_at", "key": ["version_id"], "ids": ["version_id", "sku"], "log": ["price"]},
}
INFO = {
    "title": "Inventory",
    "description": "A retailer's stock as a full snapshot every day (600 articles in four warehouses, 675 from September), and its price list "
                   "as a history table with valid_from and valid_to. Snapshots go missing, arrive twice, lack a warehouse or "
                   "repeat the day before; price versions are left open, end before they start or are back-dated.",
    "dominant": ["row count", "duplicate rows", "column order", "extreme values"],
    "span": "11 months",
}


def make_articles(rng: np.random.Generator, n: int) -> pd.DataFrame:
    listed = np.where(np.arange(n) < n - n // 8, START, NEW_RANGE)
    cost = np.round(np.exp(rng.normal(2.6, 0.8, n)), 2)
    return pd.DataFrame({"sku": np.arange(10_001, 10_001 + n, dtype="int64"), "category": rng.choice(CATEGORIES, n),
                         "unit_cost": cost, "price": np.round(cost * rng.uniform(1.6, 2.4, n), 1) - 0.01,
                         "turnover": rng.gamma(1.5, 1.0, n), "listed": listed})


def make_snapshots(rng: np.random.Generator, art: pd.DataFrame) -> pd.DataFrame:
    """Every article in every warehouse, every day: stock moves by sales (down) and deliveries (up, now and then)."""
    burn = 90  # the stock has been moving before the first snapshot: start in its steady state
    days = pd.date_range(START - pd.Timedelta(days=burn), END, freq="D", inclusive="left")
    n_art, n_wh, n_day = len(art), len(WAREHOUSES), len(days)
    k = n_art * n_wh
    turnover = np.repeat(art["turnover"].to_numpy(), n_wh)
    dow = np.array([1.0, 0.9, 0.9, 1.0, 1.2, 1.5, 0.3])[days.day_of_week.to_numpy()]
    sales = rng.poisson(np.outer(turnover * 3, dow))  # k × days
    restock = (rng.random((k, n_day)) < 0.08) * rng.poisson(np.repeat(turnover[:, None] * 40, n_day, axis=1))
    level = np.repeat(rng.integers(20, 200, k)[:, None], n_day, axis=1)
    on_hand = np.maximum(0, level + np.cumsum(restock - sales, axis=1))
    # the stocktake on 30 June finds a few per cent off nearly everywhere
    it = days.get_loc(INVENTORY_DAY)
    on_hand[:, it:] = np.maximum(0, on_hand[:, it:] + rng.integers(-3, 3, (k, 1)))
    reserved = np.minimum(on_hand, rng.poisson(np.outer(turnover, np.ones(n_day))))
    days, on_hand, reserved, n_day = days[burn:], on_hand[:, burn:], reserved[:, burn:], n_day - burn
    sku = np.repeat(art["sku"].to_numpy(), n_wh)
    wh = np.tile(np.array(WAREHOUSES, dtype=object), n_art)
    cost = np.repeat(art["unit_cost"].to_numpy(), n_wh)
    listed = np.repeat(art["listed"].to_numpy(), n_wh)
    status = np.where(rng.random(k) < 0.04, "blocked", "active").astype(object)
    df = pd.DataFrame({
        "snapshot_date": np.tile(days.as_unit("us").to_numpy(), k),
        "sku": np.repeat(sku, n_day),
        "warehouse": np.repeat(wh, n_day),
        "on_hand": on_hand.ravel().astype("int64"),
        "reserved": reserved.ravel().astype("int64"),
        "unit_cost": np.repeat(cost, n_day),
        "status": np.repeat(status, n_day),
    })
    df = df[df["snapshot_date"].to_numpy() >= np.repeat(listed, n_day)]
    df = df.sort_values(["snapshot_date", "warehouse", "sku"], kind="stable").reset_index(drop=True)
    # the nightly job loads the snapshot from about 02:00 the next morning, in parallel over a quarter of an hour
    start = pd.Series(rng.integers(0, 1800_000, n_day), index=days.as_unit("us"))
    first = df["snapshot_date"] + pd.Timedelta(days=1, hours=2)
    df["loaded_at"] = (first + pd.to_timedelta(start.reindex(df["snapshot_date"]).to_numpy() + rng.integers(0, 900_000, len(df)), unit="ms")).astype("datetime64[us]")
    return df


def make_prices(rng: np.random.Generator, art: pd.DataFrame) -> pd.DataFrame:
    """One row per price version. Migration on go-live: every article's current price, valid since always.
    Then changes, recorded on working days and valid from a date up to two weeks ahead."""
    rows = []
    n = len(art)
    first = art["listed"].to_numpy() == START
    rec0 = GO_LIVE + pd.to_timedelta(np.sort(rng.integers(0, 1800, n)), unit="s")
    rows.append(pd.DataFrame({"sku": art["sku"], "price": art["price"], "recorded_at": np.where(first, rec0, art["listed"] + pd.Timedelta(hours=9) + pd.to_timedelta(rng.integers(0, 7200, n), unit="s")),
                              "valid_from": np.where(first, OLD_START, art["listed"]), "changed_by": np.where(first, "migration", "listing")}))
    # price changes: about one per article every six weeks, during office hours
    days = pd.bdate_range(START + pd.Timedelta(days=1), END - pd.Timedelta(days=1))
    per_day = rng.poisson(n / 30, len(days))
    d = np.repeat(days.to_numpy(), per_day)
    t = pd.DatetimeIndex(d) + pd.to_timedelta(rng.uniform(8 * 3600, 18 * 3600, len(d)), unit="s").floor("s")
    who = rng.integers(0, n, len(d))
    ok = t.to_numpy() >= art["listed"].to_numpy()[who] + np.timedelta64(1, "D")
    t, who = t[ok], who[ok]
    lead = rng.choice([0, 1, 3, 7, 14], len(t), p=[0.3, 0.3, 0.2, 0.12, 0.08])
    rows.append(pd.DataFrame({"sku": art["sku"].to_numpy()[who], "price": np.nan, "recorded_at": t.to_numpy(),
                              "valid_from": (t.normalize() + pd.to_timedelta(lead, unit="D")).to_numpy(),
                              "changed_by": rng.choice(["pricing_tool", "category_manager"], len(t), p=[0.8, 0.2])}))
    p = pd.concat(rows, ignore_index=True)
    for c in ("recorded_at", "valid_from"):
        p[c] = pd.DatetimeIndex(p[c]).as_unit("us")
    p = p.sort_values(["sku", "valid_from", "recorded_at"], kind="stable").reset_index(drop=True)
    p = p[~p.duplicated(["sku", "valid_from"], keep="last")].reset_index(drop=True)
    # prices walk by a few per cent per change
    step = np.exp(rng.normal(0, 0.06, len(p)))
    base = p["price"].ffill().to_numpy()
    first_row = ~p["sku"].duplicated().to_numpy()
    walk = np.where(first_row, 1.0, step)
    grp = p["sku"].to_numpy()
    cum = pd.Series(walk).groupby(grp).cumprod().to_numpy()
    p["price"] = np.round(base * cum, 1) - 0.01
    nxt = p.groupby("sku")["valid_from"].shift(-1)
    p["valid_to"] = pd.DatetimeIndex(nxt.fillna(OPEN_END)).as_unit("us")
    p["is_current"] = nxt.isna().to_numpy()
    p = p.sort_values("recorded_at", kind="stable").reset_index(drop=True)
    p.insert(0, "version_id", np.arange(1, len(p) + 1, dtype="int64"))
    return p[["version_id", "sku", "price", "valid_from", "valid_to", "is_current", "recorded_at", "changed_by"]]


def generate(out: Path, seed: int = 31, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    art = make_articles(rng, max(120, int(600 * scale)))
    snap = make_snapshots(rng, art)
    prices = make_prices(rng, art)
    truth = Truth()
    s, p = snap.copy(), prices.copy()

    def add(id_: str, type_: str, table: str, cols: list[str], ts: Any, desc: str, cm: dict | None, det: list[str],
            top: str | None = None, x: str | None = None, where: list | None = None, value: dict | None = None,
            span: tuple[Any, Any] | None = None) -> None:
        a, b = span or span_of(ts, "1D" if table == "stock_snapshot" else "1min")
        pred: dict[str, Any] = {"time": window(x or META[table]["x"], a, b)}
        if where:
            pred["where"] = where
        if value:
            pred["value"] = value
        truth.add(id_, type_, table, cols, pred, desc, cm, det, top, len(ts) if ts is not None else 0)

    day = lambda df, a, b=None: (df["snapshot_date"] >= pd.Timestamp(a)).to_numpy() & ((df["snapshot_date"] < pd.Timestamp(b)).to_numpy() if b else True)  # noqa: E731

    # ---- stock_snapshot ------------------------------------------------------
    # N01 the nightly job fails twice in a row: two snapshots are missing
    hit = day(s, "2026-04-14", "2026-04-16")
    add("N01", "missing_snapshot", "stock_snapshot", ["snapshot_date"], s.loc[hit, "snapshot_date"],
        "the nightly snapshot job fails on 14 and 15 April: two days without any stock (the clean data has them)",
        None, ["row count"])
    s = s[~hit]

    # N02 the snapshot of 2 June is loaded twice, row for row
    hit = day(s, "2026-06-02", "2026-06-03")
    add("N02", "duplicate_snapshot", "stock_snapshot", ["snapshot_date"], s.loc[hit, "snapshot_date"],
        "the snapshot of 2 June is loaded twice after a retry: every row of that day is there two times",
        {"kind": "dedupe", "params": {"keys": ["snapshot_date", "sku", "warehouse"]}}, ["duplicate rows", "row count"])
    s = pd.concat([s, s[hit]], ignore_index=True)

    # N03 one warehouse's extract times out: four snapshots without warehouse east
    hit = day(s, "2026-08-10", "2026-08-14") & (s["warehouse"] == "east").to_numpy()
    add("N03", "partial_snapshot", "stock_snapshot", ["warehouse"], s.loc[hit, "snapshot_date"],
        "warehouse east's extract times out for four nights: those snapshots hold the other three warehouses only",
        None, ["row count", "category mix"], where=[{"column": "warehouse", "op": "in", "values": ["east"]}])
    s = s[~hit]

    # N04 the source is not refreshed: five snapshots repeat the stock of 6 September
    frozen = day(s, "2026-09-07", "2026-09-12")
    src = s[day(s, "2026-09-06", "2026-09-07")].set_index(["sku", "warehouse"])
    keys = pd.MultiIndex.from_frame(s.loc[frozen, ["sku", "warehouse"]])
    for c in ("on_hand", "reserved"):
        s.loc[frozen, c] = src[c].reindex(keys).to_numpy()
    add("N04", "stale_snapshot", "stock_snapshot", ["on_hand", "reserved"], s.loc[frozen, "snapshot_date"],
        "the warehouse system's replica stops refreshing: the snapshots of 7 to 11 September repeat the stock of 6 September, "
        "row for row, under new dates (row counts and distributions look perfectly normal)",
        {"kind": "quarantine", "params": {}}, ["unchanged snapshot"])

    # N05 warehouse south's new interface sends unit_cost in cents for two weeks
    hit = day(s, "2026-10-05", "2026-10-19") & (s["warehouse"] == "south").to_numpy()
    s.loc[hit, "unit_cost"] = np.round(s.loc[hit, "unit_cost"] * 100, 0)
    add("N05", "unit_change", "stock_snapshot", ["unit_cost"], s.loc[hit, "snapshot_date"],
        "warehouse south's new interface sends unit_cost in cents for two weeks",
        {"kind": "scale", "params": {"columns": ["unit_cost"], "factor": 0.01}}, ["extreme values", "level shift"], "unit_cost",
        where=[{"column": "warehouse", "op": "in", "values": ["south"]}])
    s = s.sort_values(["snapshot_date", "warehouse", "sku"], kind="stable").reset_index(drop=True)

    # ---- price_history -------------------------------------------------------
    rec = lambda a, b: ((p["recorded_at"] >= pd.Timestamp(a)) & (p["recorded_at"] < pd.Timestamp(b))).to_numpy()  # noqa: E731

    # N06 a release of the pricing tool stops closing the version before: two current prices per article
    hit = rec("2026-07-13", "2026-07-25") & (p["changed_by"] == "pricing_tool").to_numpy()
    prev = p.sort_values(["sku", "valid_from"]).groupby("sku")["version_id"].shift(1)
    before = prev.reindex(p.index)[hit].dropna().astype("int64")
    open_ = p["version_id"].isin(before).to_numpy()
    p.loc[open_, "valid_to"] = OPEN_END
    p.loc[open_, "is_current"] = True
    add("N06", "open_version", "price_history", ["valid_to", "is_current"], p.loc[hit, "recorded_at"],
        "for two weeks the pricing tool writes the new version but no longer closes the one before: those articles have two "
        "versions valid at the same time, both current (the rows written in the window are fine; the broken ones are older)",
        None, ["validity overlap"])

    # N07 a correction upload types the end dates in the wrong year: versions end before they start
    n7 = min(140, len(art) // 4)
    t7 = pd.Timestamp("2026-10-20 10:12") + pd.to_timedelta(np.sort(rng.integers(0, 900, n7)), unit="s")
    sk = rng.choice(art["sku"].to_numpy()[: len(art) - len(art) // 8], n7, replace=False)
    vf = pd.Timestamp("2026-05-01") + pd.to_timedelta(rng.integers(0, 120, n7), unit="D")
    vt = vf + pd.to_timedelta(rng.integers(5, 40, n7), unit="D")
    corr = pd.DataFrame({"sku": sk, "price": np.round(np.exp(rng.normal(3.3, 0.7, n7)), 1) - 0.01, "valid_from": vf.as_unit("us"),
                         "valid_to": (vt - pd.DateOffset(years=1)).as_unit("us"), "is_current": False, "recorded_at": t7.as_unit("us"),
                         "changed_by": "excel_correction"})
    good = corr.assign(valid_to=vt.as_unit("us"))
    p = pd.concat([p, corr], ignore_index=True)
    prices = pd.concat([prices, good], ignore_index=True)
    add("N07", "order_violation", "price_history", ["valid_from", "valid_to"], corr["recorded_at"],
        f"a correction upload of past price versions writes every valid_to in the previous year: {n7} versions end before they start",
        {"kind": "quarantine", "params": {}}, ["column order"], where=[{"column": "changed_by", "op": "in", "values": ["excel_correction"]}])

    # N08 the pricing tool back-dates a batch: versions recorded in November are valid from August
    hit = rec("2026-11-09", "2026-11-12") & (p["changed_by"] == "pricing_tool").to_numpy()
    back = pd.to_timedelta(rng.integers(70, 100, int(hit.sum())), unit="D")
    p.loc[hit, "valid_from"] = (pd.DatetimeIndex(p.loc[hit, "recorded_at"]).normalize() - back).as_unit("us")
    add("N08", "retroactive_change", "price_history", ["valid_from", "recorded_at"], p.loc[hit, "recorded_at"],
        "a bug in the pricing tool back-dates three days of price changes by about three months: history is rewritten, "
        "versions start long before they were recorded",
        {"kind": "flag", "params": {"flag": "backdated_price"}}, ["level shift", "extreme values"],
        where=[{"column": "changed_by", "op": "in", "values": ["pricing_tool"]}])
    p, prices = (df.sort_values("recorded_at", kind="stable").reset_index(drop=True).assign(version_id=lambda x: np.arange(1, len(x) + 1, dtype="int64"))
                 for df in (p, prices))

    # ---- decoys --------------------------------------------------------------
    truth.decoy("D01", "price_history", ["recorded_at", "valid_from"], {"time": window("recorded_at", GO_LIVE, GO_LIVE + pd.Timedelta(hours=1))},
                "the migration on 1 January writes every article's price at once, valid from 1900-01-01 (since always): "
                "a placeholder date on purpose (as is valid_to = 9999-12-31 on every current version)")
    truth.decoy("D02", "stock_snapshot", ["on_hand"], {"time": window("snapshot_date", INVENTORY_DAY, INVENTORY_DAY + pd.Timedelta(days=1))},
                "the half-year stocktake on 30 June corrects nearly every count at once")
    truth.decoy("D03", "stock_snapshot", ["snapshot_date"], {"time": window("snapshot_date", NEW_RANGE, NEW_RANGE + pd.Timedelta(days=1))},
                f"{len(art) // 8} new articles are listed on 1 September: every snapshot from then on has {len(art) // 8 * 4} rows more")

    truth.decoy("D04", "price_history", ["changed_by"], {"time": window("recorded_at", NEW_RANGE, NEW_RANGE + pd.Timedelta(days=1))},
                "the new articles get their first price on 1 September")
    truth.decoy("D05", "price_history", ["valid_to"], {"time": window("recorded_at", "2026-10-01", END)},
                "the newer a version, the likelier it is still current (valid_to = 9999-12-31): its distance to valid_to jumps "
                "from weeks to millennia once most recent versions are open")

    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"stock_snapshot": (s, snap), "price_history": (p, prices)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=START, end=END)
