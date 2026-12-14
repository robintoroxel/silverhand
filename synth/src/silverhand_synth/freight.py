"""freight: parcel logistics, a year of shipments and their scan events. Medium (about 1.8M rows).

What goes wrong here is how values relate: two columns swapped, a delivery stamped before its pickup, one
depot number pointing at two cities, scans of shipments that do not exist yet, a carrier whose price stops
following weight, a delivered parcel back in transit. Eight carriers split the tables evenly, so per-carrier
faults show against the other carriers.

Times are UTC; the reporting time zone is UTC too.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, frac_hour, hour_curve, in_window, poisson_times, span_of, window, write_dataset

TZ = "UTC"
START = pd.Timestamp("2025-12-01")
END = pd.Timestamp("2026-12-01")
CARRIERS = ["nordline", "ostwave", "baltico", "alpina", "meridian", "kestrel", "tidewater", "polaris"]
CITIES = ["Hamburg", "Bremen", "Hannover", "Berlin", "Leipzig", "Dresden", "Koeln", "Duesseldorf", "Dortmund", "Essen",
          "Frankfurt", "Mannheim", "Stuttgart", "Nuernberg", "Muenchen", "Augsburg", "Linz", "Wien", "Salzburg", "Innsbruck",
          "Zuerich", "Basel", "Bern", "Lyon", "Strasbourg", "Lille", "Bruxelles", "Antwerpen", "Rotterdam", "Utrecht",
          "Amsterdam", "Groningen", "Aarhus", "Odense", "Malmoe", "Goeteborg", "Poznan", "Wroclaw", "Praha", "Brno",
          "Bratislava", "Ljubljana", "Milano", "Torino", "Verona"]
SERVICES = ["economy", "standard", "express"]
BASE = {"economy": 4.9, "standard": 6.9, "express": 12.9}
TRANSIT_H = {"economy": 12.0, "standard": 6.0, "express": 1.2}  # gamma(6, θ) hours from pickup to delivery
BLACK_WEEK = (pd.Timestamp("2026-11-23"), pd.Timestamp("2026-11-30"))
DEPOT_CLOSED = pd.Timestamp("2026-07-01")  # depot 9
DEPOTS_OPEN = pd.Timestamp("2026-09-01")  # depots 61 and 62

LOCATION = {"depots": ("network", "sites"), "shipments": ("network", "shipping"), "shipment_events": ("network", "shipping")}
META = {
    "depots": {"x": "opened_at", "key": ["depot_id"], "ids": ["depot_id"], "log": []},
    "shipments": {"x": "created_at", "key": ["shipment_id"], "ids": ["shipment_id", "origin_depot"], "log": ["weight_kg", "volume_l", "price_eur"]},
    "shipment_events": {"x": "event_ts", "key": ["event_id"], "ids": ["event_id", "shipment_id", "depot_id"], "log": []},
}
INFO = {
    "title": "Freight",
    "description": "Parcel logistics: depots, shipments and their scan events over a year, eight carriers. The faults "
                   "are in how values relate: swapped columns, a delivery before its pickup, a depot in two cities, scans "
                   "of shipments that do not exist yet, a price that stops following weight.",
    "dominant": ["column swap", "column order", "rules", "references", "relation", "sequence"],
    "span": "1 year",
}


def _rate(per_day: float):
    h = np.arange(0, 24, 5 / 60)
    peaks = [(10, 2.5, 1.0), (15, 2.5, 0.9)]
    norm = hour_curve(h, peaks, 0.08).sum()
    dow = np.array([1.0, 1.05, 1.05, 1.0, 1.1, 0.45, 0.12])

    def rate(t: pd.DatetimeIndex) -> np.ndarray:
        r = per_day * hour_curve(frac_hour(t), peaks, 0.08) / norm * dow[t.day_of_week.to_numpy()]
        r = r * (1 + 0.1 * (t - START).days.to_numpy() / 365)
        return r * np.where(in_window(t, *BLACK_WEEK), 1.8, 1.0)

    return rate


def make_depots(rng: np.random.Generator) -> pd.DataFrame:
    n = 62
    opened = START + pd.Timedelta(hours=6) + pd.to_timedelta(rng.integers(0, 4 * 3600, n), unit="s")
    opened = opened.where(np.arange(1, n + 1) <= 60, DEPOTS_OPEN + pd.Timedelta(hours=7))
    return pd.DataFrame({"depot_id": np.arange(1, n + 1, dtype="int64"), "opened_at": opened.astype("datetime64[us]"),
                         "city": [CITIES[i % len(CITIES)] for i in range(n)], "capacity": rng.choice([2000, 5000, 10000, 20000], n)})


def make_shipments(rng: np.random.Generator, depots: pd.DataFrame, scale: float) -> pd.DataFrame:
    t = poisson_times(rng, START, END, _rate(800 * scale))
    n = len(t)
    w = rng.lognormal(0, 0.8, 60)
    w[16] = w[22] = w.max() * 1.3  # depots 17 and 23 are hubs
    origin = rng.choice(np.arange(1, 61), n, p=w / w.sum())
    origin = np.where((origin == 9) & (t >= DEPOT_CLOSED), 10, origin)
    new = (t >= DEPOTS_OPEN) & (rng.random(n) < 0.08)
    origin = np.where(new, rng.choice([61, 62], n), origin)
    city = depots.set_index("depot_id")["city"].reindex(origin).to_numpy()
    carrier = rng.choice(CARRIERS, n)
    service = rng.choice(SERVICES, n, p=[0.3, 0.55, 0.15])
    zw = rng.normal(0, 1, n)
    zv = 0.3 * zw + np.sqrt(1 - 0.09) * rng.normal(0, 1, n)
    weight = np.round(np.exp(np.log(3) + 0.8 * zw), 3)
    volume = np.round(np.exp(np.log(60) + 0.7 * zv), 1)
    rate = dict(zip(CARRIERS, rng.uniform(0.8, 1.4, len(CARRIERS))))
    r = np.vectorize(rate.get)(carrier)
    base = np.vectorize(BASE.get)(service)
    price = np.round((base + r * 1.6 * weight**0.85) * rng.lognormal(0, 0.06, n), 2)
    picked = t + pd.to_timedelta(rng.gamma(2.0, 1.5, n) * 3600, unit="s")
    transit = rng.gamma(6.0, np.vectorize(TRANSIT_H.get)(service)) * 3600
    delivered = picked + pd.to_timedelta(transit, unit="s")
    picked, delivered = picked.floor("s"), delivered.floor("s")
    df = pd.DataFrame({
        "shipment_id": np.arange(5_000_000, 5_000_000 + n, dtype="int64"),
        "created_at": t.astype("datetime64[us]"),
        "carrier": carrier, "service": service,
        "origin_depot": origin.astype("int64"), "origin_city": city,
        "weight_kg": weight, "volume_l": volume, "price_eur": price,
        "picked_up_at": picked.astype("datetime64[us]"),
        "delivered_at": delivered.astype("datetime64[us]"),
    })
    df.loc[df["picked_up_at"] >= END, "picked_up_at"] = pd.NaT
    df.loc[df["delivered_at"] >= END, "delivered_at"] = pd.NaT  # still on its way
    df["_rate"] = r
    df["_base"] = base
    return df


def make_events(rng: np.random.Generator, s: pd.DataFrame) -> pd.DataFrame:
    """created → picked_up → in_transit → (exception → in_transit) → out_for_delivery → delivered, per shipment."""
    n = len(s)
    c = s["created_at"].to_numpy()
    p = s["picked_up_at"].to_numpy()
    d = s["delivered_at"].to_numpy()
    p_ = np.where(pd.isna(p), c + np.timedelta64(3, "h"), p)
    span = np.where(pd.isna(d), np.timedelta64(30, "h"), d - p_)
    hub = rng.integers(1, 61, n)
    dest = rng.integers(1, 61, n)
    exc = rng.random(n) < 0.02
    origin = s["origin_depot"].to_numpy()
    parts = [
        (c, "created", origin, np.ones(n, bool)),
        (p, "picked_up", origin, ~pd.isna(p)),
        (p_ + span * 0.4, "in_transit", hub, ~pd.isna(p)),
        (p_ + span * 0.6, "exception", hub, exc & ~pd.isna(p)),
        (p_ + span * 0.7, "in_transit", hub, exc & ~pd.isna(p)),
        (np.where(pd.isna(d), p_, d) - (span * rng.uniform(0.05, 0.15, n)), "out_for_delivery", dest, ~pd.isna(d)),
        (d, "delivered", dest, ~pd.isna(d)),
    ]
    frames = []
    for ts_, status, depot, keep in parts:
        ts_ = pd.DatetimeIndex(np.asarray(ts_)[keep]).floor("s") if status != "created" else pd.DatetimeIndex(np.asarray(ts_)[keep])
        frames.append(pd.DataFrame({"shipment_id": s["shipment_id"].to_numpy()[keep], "event_ts": ts_.astype("datetime64[us]"),
                                    "carrier": s["carrier"].to_numpy()[keep], "status": status, "depot_id": np.asarray(depot)[keep].astype("int64")}))
    e = pd.concat(frames, ignore_index=True)
    e = e[e["event_ts"] < END].sort_values(["event_ts", "shipment_id"], kind="stable").reset_index(drop=True)
    e.insert(0, "event_id", np.arange(1, len(e) + 1, dtype="int64"))
    return e[["event_id", "shipment_id", "event_ts", "carrier", "status", "depot_id"]]


def generate(out: Path, seed: int = 23, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    depots = make_depots(rng)
    ship = make_shipments(rng, depots, scale)
    events = make_events(rng, ship)
    clean_s = ship.drop(columns=["_rate", "_base"])
    s, e = ship.copy(), events.copy()
    truth = Truth()

    def add(id_: str, type_: str, table: str, cols: list[str], rows: pd.Series, desc: str, cm: dict | None, det: list[str],
            top: str | None = None, where: list | None = None, value: dict | None = None) -> None:
        x = META[table]["x"]
        a, b = span_of(rows, "1h")
        pred: dict[str, Any] = {"time": window(x, a, b)}
        if where:
            pred["where"] = where
        if value:
            pred["value"] = value
        truth.add(id_, type_, table, cols, pred, desc, cm, det, top, len(rows))

    # F01 swap: one hub's scale writes weight into volume and back, for three days
    hit = in_window(s["created_at"], "2026-03-10", "2026-03-13") & (s["origin_depot"] == 23).to_numpy()
    s.loc[hit, ["weight_kg", "volume_l"]] = s.loc[hit, ["volume_l", "weight_kg"]].to_numpy()
    add("F01", "swapped_columns", "shipments", ["weight_kg", "volume_l"], s.loc[hit, "created_at"],
        "the dimensioning scale at depot 23 writes volume into weight_kg and weight into volume_l for three days",
        {"kind": "quarantine", "params": {}}, ["column swap"], None)

    # F02 one carrier's feed sends delivery dates without the time: midnight, often before the pickup
    hit = in_window(s["delivered_at"], "2026-05-04", "2026-05-16") & (s["carrier"] == "ostwave").to_numpy()
    s.loc[hit, "delivered_at"] = s.loc[hit, "delivered_at"].dt.floor("D")
    add("F02", "time_truncated", "shipments", ["delivered_at"], s.loc[hit, "created_at"],
        "ostwave's feed sends delivered_at as a date (00:00) for twelve days: same-day deliveries now come before their pickup",
        {"kind": "flag", "params": {"flag": "delivery_date_only"}}, ["column order", "time precision", "level"], None,
        where=[{"column": "carrier", "op": "in", "values": ["ostwave"]}])

    # F03 a second site gets depot number 17 while the first one still runs
    hit = in_window(s["created_at"], "2026-06-15", "2026-07-06") & (s["origin_depot"] == 17).to_numpy() & (rng.random(len(s)) < 0.4)
    s.loc[hit, "origin_city"] = "Graz"
    add("F03", "functional_dependency", "shipments", ["origin_depot", "origin_city"], s.loc[hit, "created_at"],
        "a new site in Graz is booked under depot 17 (Linz) for three weeks: one depot number, two cities in the same week",
        {"kind": "flag", "params": {"flag": "depot_17_ambiguous"}}, ["rules"], "origin_city")

    # F04 the shipments feed is delayed: created_at is the load time, six hours after the first scans
    hit = in_window(s["created_at"], "2026-07-20", "2026-07-23")
    s.loc[hit, "created_at"] = s.loc[hit, "created_at"] + pd.Timedelta(hours=6)
    late = set(s.loc[hit, "shipment_id"])
    eh = e["shipment_id"].isin(late).to_numpy()
    shifted = e.loc[eh, "shipment_id"].map(s.loc[hit].set_index("shipment_id")["created_at"])
    before = e.loc[eh, "event_ts"] < shifted
    add("F04", "reference_before_existence", "shipment_events", ["shipment_id"], e.loc[eh].loc[before.to_numpy(), "event_ts"],
        "the shipments feed lags six hours for three days and stamps created_at with its load time: the first scans of "
        "those shipments come before the shipment exists",
        None, ["references"], "shipment_id")
    add("F09", "order_violation", "shipments", ["created_at", "picked_up_at"], s.loc[hit, "created_at"],
        "the same delay seen from the shipments: created_at (load time) after picked_up_at for many of them",
        {"kind": "flag", "params": {"flag": "late_feed"}}, ["column order", "gap"], None)

    # F05 one carrier prices by volume instead of weight: price no longer follows weight
    hit = in_window(s["created_at"], "2026-08-10", "2026-08-24") & (s["carrier"] == "kestrel").to_numpy()
    vol = s.loc[hit, "volume_l"].to_numpy() / 20
    s.loc[hit, "price_eur"] = np.round((s.loc[hit, "_base"] + s.loc[hit, "_rate"] * 1.6 * vol**0.85) * rng.lognormal(0, 0.06, hit.sum()), 2)
    add("F05", "relation_break", "shipments", ["price_eur", "weight_kg"], s.loc[hit, "created_at"],
        "kestrel's new tariff engine prices by volume instead of weight for two weeks: the price distribution barely moves, "
        "but price stops following weight",
        {"kind": "flag", "params": {"flag": "tariff_by_volume"}}, ["relation"], None,
        where=[{"column": "carrier", "op": "in", "values": ["kestrel"]}])

    # F06 scanner firmware scans delivered parcels once more as in transit
    dl = (e["status"] == "delivered").to_numpy() & in_window(e["event_ts"], "2026-09-14", "2026-09-17") & (rng.random(len(e)) < 0.4)
    extra = e.loc[dl].copy()
    extra["event_ts"] = (extra["event_ts"] + pd.to_timedelta(rng.integers(600, 3600, len(extra)), unit="s")).astype("datetime64[us]")
    extra["status"] = "in_transit"
    extra["event_id"] = np.arange(90_000_000, 90_000_000 + len(extra), dtype="int64")
    e = pd.concat([e, extra], ignore_index=True).sort_values(["event_ts", "event_id"], kind="stable").reset_index(drop=True)
    add("F06", "sequence_break", "shipment_events", ["status"], extra["event_ts"],
        "a scanner firmware update scans 40 % of delivered parcels once more as in_transit, 10–60 minutes after delivery",
        {"kind": "drop", "params": {}}, ["sequence"], "status", value={"column": "event_id", "lo": 90_000_000, "hi": None})

    # F07 one carrier reports grams
    hit = in_window(s["created_at"], "2026-10-05", "2026-10-09") & (s["carrier"] == "baltico").to_numpy()
    s.loc[hit, "weight_kg"] = s.loc[hit, "weight_kg"] * 1000
    add("F07", "unit_change", "shipments", ["weight_kg"], s.loc[hit, "created_at"],
        "baltico's integration reports weight in grams for four days",
        {"kind": "scale", "params": {"columns": ["weight_kg"], "factor": 0.001}}, ["extremes", "level"], "weight_kg",
        where=[{"column": "carrier", "op": "in", "values": ["baltico"]}])

    # F08 one carrier's scans missing for a day
    hit = in_window(e["event_ts"], "2026-11-03", "2026-11-04") & (e["carrier"] == "polaris").to_numpy()
    gone = e.loc[hit, "event_ts"]
    gone_ids = e.loc[hit, "shipment_id"].unique()
    e = e.loc[~hit].reset_index(drop=True)
    add("F08", "feed_gap", "shipment_events", ["event_ts"], gone,
        "polaris's scan feed is down for all of Tue 3 Nov: none of its scans arrive", None, ["rows"], None,
        where=[{"column": "carrier", "op": "in", "values": ["polaris"]}])

    truth.decoy("D05", "shipment_events", ["status", "event_ts"], {"time": window("event_ts", START, START + pd.Timedelta(days=2))},
                "the data starts on 1 Dec: shipments already on their way are not in it, so the first hours have only first scans")
    truth.decoy("D01", "shipments", ["created_at"], {"time": window("created_at", *BLACK_WEEK)}, "Black Week: 1.8× shipments, all real")
    truth.decoy("D02", "shipment_events", ["event_ts"], {"time": window("event_ts", BLACK_WEEK[0], BLACK_WEEK[1] + pd.Timedelta(days=3))},
                "Black Week's scans")
    truth.decoy("D03", "shipments", ["origin_depot"], {"time": window("created_at", DEPOTS_OPEN, DEPOTS_OPEN + pd.Timedelta(days=14))},
                "depots 61 and 62 open on 1 September and take 8 % of shipments")
    truth.decoy("D04", "shipments", ["origin_depot"], {"time": window("created_at", DEPOT_CLOSED, DEPOT_CLOSED + pd.Timedelta(days=7))},
                "depot 9 closes on 1 July; depot 10 takes its shipments")

    s = s.drop(columns=["_rate", "_base"]).sort_values("created_at", kind="stable").reset_index(drop=True)
    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"depots": (depots, depots), "shipments": (s, clean_s), "shipment_events": (e, events)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=START, end=END)
