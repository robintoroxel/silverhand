"""meters: smart electricity meters reading every 15 minutes, a year of them. Medium (about 2.8M rows).

Unlike events, readings come on a fixed grid: every meter, every quarter of an hour, always. A missing reading
is a hole in the grid, not a quiet hour, and a local day has 92 or 100 of them when the clocks change (a real
pattern, not a fault). What goes wrong: a feeder's concentrator goes offline, a firmware sends Wh instead of
kWh, meters freeze on one value, a replaced meter's register restarts at zero, a day is loaded twice, a
head-end system writes local wall-clock time as if it were UTC, a feeder is filled with estimates.

Meters measure in UTC; the household rhythms follow the Berlin wall clock, which is the reporting time zone.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, frac_hour, hour_curve, span_of, to_utc, window, write_dataset

TZ = "Europe/Berlin"
START = pd.Timestamp("2025-12-01 00:00")  # local
END = pd.Timestamp("2026-12-01 00:00")
FEEDERS = [f"F{i}" for i in range(1, 9)]
STORM = (pd.Timestamp("2026-06-22 14:00"), pd.Timestamp("2026-06-22 17:15"))  # a real outage on F4 and F5 (local)
SWAP = pd.Timestamp("2026-03-16 10:00")  # F5's meters are replaced (local)
ROLLOUT = pd.Timestamp("2026-05-04 09:00")  # firmware 4.2 on F6 (local)

LOCATION = {"meters": ("grid", "assets"), "readings": ("grid", "metering"), "meter_events": ("grid", "metering")}
META = {
    "meters": {"x": "installed_at", "key": ["meter_serial"], "ids": ["meter_id", "meter_serial"], "log": []},
    "readings": {"x": "ts", "key": ["meter_id", "ts"], "ids": ["meter_id"], "log": ["kwh"]},
    "meter_events": {"x": "event_ts", "key": ["event_id"], "ids": ["event_id", "meter_id"], "log": []},
}
INFO = {
    "title": "Meters",
    "description": "Smart electricity meters on eight feeders, a reading every 15 minutes for a year, plus the meters' "
                   "alarms. Readings come on a fixed grid, so a hole is a fault and a 23- or 25-hour day is not. Feeders go "
                   "offline, send Wh instead of kWh, freeze, restart their registers, or write local time as UTC.",
    "dominant": ["row count", "extreme values", "pile-up", "category mix", "duplicate rows"],
    "span": "1 year",
}


def _L(s: str | pd.Timestamp) -> pd.Timestamp:
    """A Berlin wall-clock time as UTC (naive)."""
    return pd.Timestamp(to_utc(pd.DatetimeIndex([pd.Timestamp(s)]), TZ)[0])


def make_meters(rng: np.random.Generator, n: int) -> pd.DataFrame:
    feeder = np.array(FEEDERS)[np.arange(n) % len(FEEDERS)]
    installed = pd.Timestamp("2023-01-01") + pd.to_timedelta(rng.integers(0, 900, n), unit="D") + pd.Timedelta(hours=9)
    return pd.DataFrame({"meter_id": [f"M-{1001 + i}" for i in range(n)], "feeder": feeder,
                         "vendor": np.where(np.isin(feeder, ["F6", "F7"]), "voltek", "emeco"),
                         "tariff": rng.choice(["household", "heat pump", "business"], n, p=[0.7, 0.15, 0.15]),
                         "size": np.exp(rng.normal(0, 0.45, n)), "register0": rng.uniform(4_000, 60_000, n),
                         "installed_at": installed})


def make_readings(rng: np.random.Generator, m: pd.DataFrame) -> pd.DataFrame:
    """kWh per quarter hour by the Berlin clock: a night floor, a morning and an evening peak, more in winter,
    weekends later and fuller; heat pumps follow the cold, businesses office hours."""
    ts = pd.date_range(_L(START), _L(END), freq="15min", inclusive="left")  # interval end, UTC
    local = ts.tz_localize("UTC").tz_convert(TZ).tz_localize(None)
    h = frac_hour(local)
    doy = local.day_of_year.to_numpy()
    cold = 0.5 + 0.5 * np.cos(2 * np.pi * (doy - 15) / 365.25)  # 1 in mid-January, 0 in mid-July
    weekend = local.day_of_week.to_numpy() >= 5
    house = hour_curve(h - weekend * 1.0, [(7.5, 1.2, 0.18), (19.0, 2.2, 0.32)], 0.06) * (1 + 0.35 * cold) * np.where(weekend, 1.15, 1.0)
    pump = (0.05 + 0.45 * cold) * hour_curve(h, [(6.5, 2.5, 0.4), (21, 3.0, 0.3)], 0.6)
    office = hour_curve(h, [(12.5, 4.0, 0.9)], 0.15) * np.where(weekend, 0.25, 1.0)
    xmas = np.isin(local.normalize(), pd.DatetimeIndex(["2025-12-24", "2025-12-25", "2025-12-26"])) * 0.25
    base = {"household": house * (1 + xmas), "heat pump": pump, "business": office * (1 - 2 * xmas)}
    n, k = len(m), len(ts)
    kwh = np.empty((n, k))
    for i, (tariff, size) in enumerate(zip(m["tariff"], m["size"])):
        kwh[i] = base[tariff] * size * rng.gamma(6.0, 1 / 6.0, k)
    # the storm on 22 June: F4 and F5 without power for three hours (readings of 0, measured)
    out = (local >= STORM[0]) & (local < STORM[1])
    kwh[np.ix_(m["feeder"].isin(["F4", "F5"]).to_numpy(), np.asarray(out))] = 0.0
    kwh = np.round(kwh, 3)
    register = np.round(m["register0"].to_numpy()[:, None] + np.cumsum(kwh, axis=1), 3)
    quality = np.where(rng.random((n, k)) < 0.004, "estimated", "measured")
    return pd.DataFrame({
        "meter_id": np.repeat(m["meter_id"].to_numpy(), k),
        "feeder": np.repeat(m["feeder"].to_numpy(), k),
        "ts": np.tile(ts.as_unit("us").to_numpy(), n),
        "kwh": kwh.ravel(),
        "register_kwh": register.ravel(),
        "quality": quality.ravel(),
    })


def make_events(rng: np.random.Generator, m: pd.DataFrame) -> pd.DataFrame:
    """Alarms: a few a week per meter, power failures in pairs with their restore."""
    span = (_L(END) - _L(START)).total_seconds()
    rows = []
    for mid, feeder in zip(m["meter_id"], m["feeder"]):
        k = rng.poisson(span / 86400 * 0.25)
        t = _L(START) + pd.to_timedelta(np.sort(rng.uniform(0, span, k)), unit="s")
        typ = rng.choice(["power_fail", "voltage_sag", "cover_open", "clock_sync"], k, p=[0.25, 0.4, 0.05, 0.3])
        rows.append(pd.DataFrame({"event_ts": t, "meter_id": mid, "feeder": feeder, "event_type": typ}))
        f = typ == "power_fail"
        rows.append(pd.DataFrame({"event_ts": t[f] + pd.to_timedelta(rng.gamma(2, 60, int(f.sum())), unit="s"), "meter_id": mid,
                                  "feeder": feeder, "event_type": "power_restore"}))
    e = pd.concat(rows, ignore_index=True)
    # the storm: every meter on F4 and F5 fails and comes back
    hit = m[m["feeder"].isin(["F4", "F5"])]
    a, b = _L(STORM[0]), _L(STORM[1])
    jit = lambda: pd.to_timedelta(rng.uniform(0, 40, len(hit)), unit="s")  # noqa: E731
    e = pd.concat([e, pd.DataFrame({"event_ts": a + jit(), "meter_id": hit["meter_id"].to_numpy(), "feeder": hit["feeder"].to_numpy(), "event_type": "power_fail"}),
                   pd.DataFrame({"event_ts": b + jit(), "meter_id": hit["meter_id"].to_numpy(), "feeder": hit["feeder"].to_numpy(), "event_type": "power_restore"})])
    # the firmware rollout on F6: one update per meter within two hours
    f6 = m[m["feeder"] == "F6"]
    e = pd.concat([e, pd.DataFrame({"event_ts": _L(ROLLOUT) + pd.to_timedelta(rng.uniform(0, 7200, len(f6)), unit="s"),
                                    "meter_id": f6["meter_id"].to_numpy(), "feeder": "F6", "event_type": "fw_update"})])
    e["event_ts"] = pd.DatetimeIndex(e["event_ts"]).floor("s").as_unit("us")
    e = e.sort_values("event_ts", kind="stable").reset_index(drop=True)
    e.insert(0, "event_id", np.arange(1, len(e) + 1, dtype="int64"))
    return e


def generate(out: Path, seed: int = 41, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    m = make_meters(rng, max(16, int(80 * scale) // 8 * 8))
    readings = make_readings(rng, m)
    events = make_events(rng, m)
    truth = Truth()
    r, e = readings.copy(), events.copy()
    local = pd.DatetimeIndex(r["ts"]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)
    at = lambda a, b: np.asarray((local >= pd.Timestamp(a)) & (local < pd.Timestamp(b)))  # noqa: E731
    on = lambda *f: r["feeder"].isin(f).to_numpy()  # noqa: E731
    feeder = lambda *f: [{"column": "feeder", "op": "in", "values": list(f)}]  # noqa: E731

    def add(id_: str, type_: str, table: str, cols: list[str], ts: Any, desc: str, cm: dict | None, det: list[str],
            top: str | None = None, where: list | None = None, n: int | None = None) -> None:
        a, b = span_of(ts, "15min")
        pred: dict[str, Any] = {"time": window(META[table]["x"], a, b)}
        if where:
            pred["where"] = where
        truth.add(id_, type_, table, cols, pred, desc, cm, det, top, n if n is not None else len(ts))

    # M01 F3's concentrator is offline for two and a half days: a hole in the grid
    hit = at("2026-02-09 06:00", "2026-02-11 18:00") & on("F3")
    add("M01", "feed_gap", "readings", ["ts"], r.loc[hit, "ts"],
        "the data concentrator of feeder F3 is offline from Monday morning to Wednesday evening: its meters' readings never arrive",
        None, ["row count"], where=feeder("F3"))
    keep = ~hit

    # M02 firmware 4.2 on F6 reports Wh in the kWh column (the register stays in kWh)
    hit = at(ROLLOUT, "2026-05-21") & on("F6")
    r.loc[hit, "kwh"] = np.round(r.loc[hit, "kwh"] * 1000, 0)
    add("M02", "unit_change", "readings", ["kwh"], r.loc[hit, "ts"],
        "firmware 4.2, rolled out to feeder F6 on 4 May, reports the interval in Wh while the column says kWh, until a fix on 21 May",
        {"kind": "scale", "params": {"columns": ["kwh"], "factor": 0.001}}, ["extreme values", "level shift"], "kwh", feeder("F6"))

    # M03 half of F2's meters freeze: the same interval value again and again, the register stands still
    f2 = m.loc[m["feeder"] == "F2", "meter_id"].to_numpy()[::2]
    hit = at("2026-07-06", "2026-07-20") & r["meter_id"].isin(f2).to_numpy()
    r.loc[hit, "kwh"] = 0.125
    first = r.loc[hit].groupby("meter_id")["register_kwh"].transform("first")
    r.loc[hit, "register_kwh"] = first + 0.125 * r.loc[hit].groupby("meter_id").cumcount()
    add("M03", "stuck_value", "readings", ["kwh"], r.loc[hit, "ts"],
        "half of feeder F2's meters freeze for two weeks: every quarter hour reports 0.125 kWh, the default of their estimator",
        {"kind": "set_null", "params": {"columns": ["kwh"]}}, ["pile-up", "spread change"], "kwh",
        [{"column": "meter_id", "op": "in", "values": [str(x) for x in f2]}])

    # M04 F5's meters are replaced and their registers restart at zero (no offset carried over)
    hit = (local >= SWAP) & on("F5")
    start = r.loc[hit].groupby("meter_id")["register_kwh"].transform("first")
    r.loc[hit, "register_kwh"] = np.round(r.loc[hit, "register_kwh"] - start + r.loc[hit, "kwh"], 3)
    add("M04", "counter_reset", "readings", ["register_kwh"], r.loc[hit & at(SWAP, SWAP + pd.Timedelta(days=1)), "ts"],
        "feeder F5's meters are replaced on 16 March; the new registers start at 0 and nobody carries the old reading over, "
        "so register_kwh drops by tens of thousands and stays low (the interval values are fine)",
        None, ["level shift", "counter reset"], "register_kwh", feeder("F5"), n=int(hit.sum()))

    # M05 F1 is filled with flat estimates for a week after a reading backlog
    hit = at("2026-04-20", "2026-04-27") & on("F1") & (rng.random(len(r)) < 0.6)
    mean = r.loc[hit].groupby("meter_id")["kwh"].transform("mean")
    r.loc[hit, "kwh"] = np.round(mean, 3)
    r.loc[hit, "quality"] = "estimated"
    add("M05", "estimate_burst", "readings", ["quality", "kwh"], r.loc[hit, "ts"],
        "a reading backlog on feeder F1: for a week, 60 % of its readings are flat estimates (the meter's weekly mean) marked estimated",
        {"kind": "flag", "params": {"flag": "backlog_estimate"}}, ["category mix"], "quality",
        feeder("F1") + [{"column": "quality", "op": "in", "values": ["estimated"]}])

    # M06 voltek's second head-end (F7) writes Berlin wall-clock time into the UTC column for six weeks
    hit = at("2026-10-01", "2026-11-16") & on("F7")
    ts_ = pd.DatetimeIndex(r.loc[hit, "ts"])
    r.loc[hit, "ts"] = (ts_.tz_localize("UTC").tz_convert(TZ).tz_localize(None)).as_unit("us")
    add("M06", "naive_local_time", "readings", ["ts"], ts_,
        "a new head-end system for feeder F7 writes the Berlin wall-clock time into ts, which is UTC: readings move two hours "
        "later, one hour after the clocks change on 25 October, when the repeated hour gives two readings for one meter and time",
        None, ["naive local time"], None, feeder("F7"))

    # M07 the whole of 14 September is loaded twice
    hit = at("2026-09-14", "2026-09-15") & keep
    add("M07", "duplicate_burst", "readings", ["ts"], r.loc[hit, "ts"],
        "the load of 14 September is retried after a timeout and lands twice, row for row",
        {"kind": "dedupe", "params": {"keys": ["meter_id", "ts"]}}, ["duplicate rows"])
    r = pd.concat([r[keep], r[hit]], ignore_index=True).sort_values(["ts", "meter_id"], kind="stable").reset_index(drop=True)

    # M08 a batch of cover sensors on F8 goes off every few minutes
    f8 = m.loc[m["feeder"] == "F8", "meter_id"].to_numpy()
    a, b = _L("2026-08-03 11:00"), _L("2026-08-06 15:00")
    k = int(len(f8) * 3.2 * 24 * 12)
    storm = pd.DataFrame({"event_ts": (a + pd.to_timedelta(np.sort(rng.uniform(0, (b - a).total_seconds(), k)), unit="s")).floor("s").as_unit("us"),
                          "meter_id": rng.choice(f8, k), "feeder": "F8", "event_type": "cover_open"})
    e = pd.concat([e.drop(columns="event_id"), storm], ignore_index=True).sort_values("event_ts", kind="stable").reset_index(drop=True)
    e.insert(0, "event_id", np.arange(1, len(e) + 1, dtype="int64"))
    add("M08", "alarm_storm", "meter_events", ["event_type"], storm["event_ts"],
        "a batch of faulty cover sensors on feeder F8 raises cover_open every few minutes for three days",
        {"kind": "quarantine", "params": {}}, ["row count", "category mix"], "event_type",
        [{"column": "event_type", "op": "in", "values": ["cover_open"]}, {"column": "feeder", "op": "in", "values": ["F8"]}])

    # ---- decoys --------------------------------------------------------------
    for d, what in (("2026-03-29", "23 hours: 92 readings a meter"), ("2026-10-25", "25 hours: 100 readings a meter")):
        truth.decoy(f"D0{1 if d < '2026-06' else 2}", "readings", ["ts"], {"time": window("ts", _L(d), _L(pd.Timestamp(d) + pd.Timedelta(days=1)))},
                    f"the clocks change on {d}: the Berlin day has {what}, on every feeder")
    truth.decoy("D03", "readings", ["kwh"], {"time": window("ts", _L(STORM[0]), _L(STORM[1]))},
                "a storm cuts feeders F4 and F5 for three hours on 22 June: real readings of 0 kWh")
    truth.decoy("D04", "meter_events", ["event_type"], {"time": window("event_ts", _L(STORM[0]), _L(STORM[1]) + pd.Timedelta(minutes=5))},
                "the storm's power_fail and power_restore alarms on F4 and F5")
    truth.decoy("D05", "meter_events", ["event_type"], {"time": window("event_ts", _L(ROLLOUT), _L(ROLLOUT) + pd.Timedelta(hours=2))},
                "firmware 4.2 is rolled out to feeder F6: one fw_update a meter")
    truth.decoy("D06", "readings", ["kwh"], {"time": window("ts", _L("2025-12-24"), _L("2025-12-27"))},
                "Christmas: households use more, businesses close")
    truth.decoy("D07", "meters", ["installed_at"], {"time": window("installed_at", _L(SWAP), _L(SWAP) + pd.Timedelta(hours=8))},
                "feeder F5's meters are replaced on 16 March: new serials, same meter_id")

    # the asset register: one row per physical meter, the replacements on F5 included
    f5 = m[m["feeder"] == "F5"]
    assets = pd.concat([m, f5.assign(installed_at=SWAP + pd.to_timedelta(rng.integers(0, 6 * 3600, len(f5)), unit="s"))], ignore_index=True)
    assets["installed_at"] = to_utc(pd.DatetimeIndex(assets["installed_at"]).floor("s"), TZ)
    assets = assets.sort_values("installed_at", kind="stable").reset_index(drop=True)
    assets.insert(0, "meter_serial", [f"{v[:2].upper()}{700_000 + i}" for i, v in enumerate(assets["vendor"])])
    assets = assets[["meter_serial", "meter_id", "feeder", "vendor", "tariff", "installed_at"]]

    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"meters": (assets, assets), "readings": (r, readings), "meter_events": (e, events)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=_L(START), end=_L(END))
