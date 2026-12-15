"""tenants: a B2B SaaS platform's events from 400 customers, landed by change data capture. Medium (about 3M rows).

Two things set it apart. Customers (tenants) are very unequal: a handful make most of the traffic, hundreds
make a trickle, and none splits the table evenly, so a fault in one tenant only shows in its share. And every
event has two times: when it happened (event_time) and when the pipeline landed it (ingested_at). What goes
wrong: a large tenant goes silent, another sends everything twice, the pipeline falls hours behind, the
connector replays an old day, a tenant's clock runs ahead or a year ahead, a size column overflows, every
event of a tenant is credited to one service account.

Times are UTC; the reporting time zone is UTC too.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, frac_hour, hour_curve, poisson_times, span_of, window, write_dataset

TZ = "UTC"
START = pd.Timestamp("2026-03-02")
END = pd.Timestamp("2026-12-01")
N_TENANTS = 400
ONBOARD = ("t-0003", pd.Timestamp("2026-04-06 08:00"))  # a large customer goes live
CHURN = ("t-0012", pd.Timestamp("2026-06-30 18:00"))  # and one leaves for good
RELEASE = pd.Timestamp("2026-09-21 07:00")  # a new feature: event_type ai_assist
TYPES = ["page_view", "click", "api_call", "login", "export"]
TYPE_W = [0.55, 0.25, 0.12, 0.05, 0.03]

LOCATION = {"tenants": ("platform", "accounts"), "events": ("platform", "events"), "invoices": ("platform", "billing")}
META = {
    "tenants": {"x": "created_at", "key": ["tenant_id"], "ids": ["tenant_id"], "log": []},
    "events": {"x": "event_time", "key": ["event_id"], "ids": ["event_id", "user_id"], "log": ["payload_bytes"]},
    "invoices": {"x": "issued_at", "key": ["invoice_id"], "ids": ["invoice_id"], "log": ["amount"]},
}
INFO = {
    "title": "Tenants",
    "description": "A B2B SaaS platform: 400 customers of very different size, their events with the time they happened "
                   "and the time the pipeline landed them, and monthly invoices. A tenant goes silent, sends everything twice, "
                   "runs its clock ahead; the pipeline lags, replays an old day, overflows a size column.",
    "dominant": ["category mix", "level shift", "row count", "column order", "duplicate rows"],
    "span": "9 months",
}


def tid(i: int) -> str:
    return f"t-{i + 1:04d}"


def make_tenants(rng: np.random.Generator) -> pd.DataFrame:
    rank = np.arange(N_TENANTS)
    weight = 1 / (rank + 3) ** 1.15
    created = pd.Timestamp("2023-06-01") + pd.to_timedelta(rng.uniform(0, (START - pd.Timestamp("2023-06-01")).days, N_TENANTS), unit="D")
    new = (rng.random(N_TENANTS) < 0.04) & (rank >= 40)  # about 15 small tenants sign up during the span
    created = pd.DatetimeIndex(np.where(new, (START + pd.to_timedelta(rng.uniform(0, (END - START).days - 7, N_TENANTS), unit="D")).to_numpy(), created.to_numpy()))
    t = pd.DataFrame({"tenant_id": [tid(i) for i in rank], "weight": weight, "created_at": created.floor("s"),
                      "plan": np.where(rank < 20, "enterprise", rng.choice(["team", "business"], N_TENANTS, p=[0.7, 0.3])),
                      "region": rng.choice(["eu-central", "eu-west", "us-east"], N_TENANTS, p=[0.55, 0.25, 0.2]),
                      "users": np.maximum(3, (weight / weight[0] * 4000 * rng.uniform(0.6, 1.4, N_TENANTS)).astype(int))})
    t.loc[t["tenant_id"] == ONBOARD[0], "created_at"] = ONBOARD[1] - pd.Timedelta(days=12)
    t["live"] = t["created_at"] + pd.Timedelta(days=2)
    t.loc[t["tenant_id"] == ONBOARD[0], "live"] = ONBOARD[1]
    t["gone"] = pd.Timestamp("2100-01-01")
    t.loc[t["tenant_id"] == CHURN[0], "gone"] = CHURN[1]
    return t


def make_events(rng: np.random.Generator, ten: pd.DataFrame, scale: float) -> pd.DataFrame:
    h = np.arange(0, 24, 5 / 60)
    peaks = [(9.0, 2.5, 1.0), (14.0, 3.0, 0.9), (19.0, 2.0, 0.3)]  # Europe's office day, the US afternoon
    norm = hour_curve(h, peaks, 0.12).sum()
    dow = np.array([1.0, 1.05, 1.05, 1.0, 0.9, 0.25, 0.18])

    def rate(t: pd.DatetimeIndex) -> np.ndarray:
        r = 11_000 * scale * hour_curve(frac_hour(t), peaks, 0.12) / norm * dow[t.day_of_week.to_numpy()]
        return r * (1 + 0.35 * (t - START).days.to_numpy() / 274)

    t = poisson_times(rng, START, END, rate)
    n = len(t)
    w = ten["weight"].to_numpy()
    who = rng.choice(len(ten), n, p=w / w.sum())
    tv = t.to_numpy()
    ok = (tv >= ten["live"].to_numpy()[who]) & (tv < ten["gone"].to_numpy()[who])
    t, who = t[ok], who[ok]
    n = len(t)
    users = ten["users"].to_numpy()[who]
    user = (who.astype("int64") + 1) * 100_000 + (rng.pareto(1.2, n) * users / 8).astype("int64") % users
    lag = np.exp(rng.normal(np.log(25_000), 0.8, n)).astype("int64")  # ms, median 25 s
    size = np.minimum(np.exp(rng.normal(7.2, 1.3, n)), 4_000_000).astype("int64")
    typ = rng.choice(TYPES, n, p=TYPE_W).astype(object)
    after = t >= RELEASE
    ai = after & (rng.random(n) < 0.06 * np.clip((t - RELEASE).days.to_numpy() / 30, 0.2, 1))
    typ[ai] = "ai_assist"
    size[typ == "export"] *= 40
    ev = pd.DataFrame({"event_id": np.arange(1, n + 1, dtype="int64"), "tenant_id": ten["tenant_id"].to_numpy()[who], "user_id": user,
                       "event_type": typ, "event_time": t.as_unit("us"), "ingested_at": (t + pd.to_timedelta(lag, unit="ms")).as_unit("us"),
                       "payload_bytes": size})
    return ev


def make_invoices(rng: np.random.Generator, ten: pd.DataFrame) -> pd.DataFrame:
    """On the first working day of a month, 06:00, an invoice per tenant live in the month before."""
    rows = []
    for m in pd.date_range(START + pd.offsets.MonthBegin(1), END, freq="MS", inclusive="left"):
        issued = pd.bdate_range(m, m + pd.Timedelta(days=6))[0] + pd.Timedelta(hours=6)
        prev = m - pd.offsets.MonthBegin(1)
        live = ten[(ten["live"] < m) & (ten["gone"] > prev)]
        seats = np.maximum(3, (live["users"].to_numpy() * rng.uniform(0.3, 0.5, len(live))).astype(int))
        price = live["plan"].map({"team": 8.0, "business": 15.0, "enterprise": 24.0}).to_numpy()
        rows.append(pd.DataFrame({"tenant_id": live["tenant_id"].to_numpy(), "issued_at": issued + pd.to_timedelta(np.arange(len(live)) * 350, unit="ms"),
                                  "period_start": prev, "seats": seats.astype("int64"), "amount": np.round(seats * price, 2)}))
    inv = pd.concat(rows, ignore_index=True)
    inv["issued_at"] = inv["issued_at"].astype("datetime64[us]")
    inv["period_start"] = inv["period_start"].astype("datetime64[us]")
    inv.insert(0, "invoice_id", np.arange(90_001, 90_001 + len(inv), dtype="int64"))
    return inv


def generate(out: Path, seed: int = 61, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    ten = make_tenants(rng)
    events = make_events(rng, ten, scale)
    invoices = make_invoices(rng, ten)
    truth = Truth()
    e = events.copy()
    et = pd.DatetimeIndex(e["event_time"])
    at = lambda a, b: np.asarray((et >= pd.Timestamp(a)) & (et < pd.Timestamp(b)))  # noqa: E731
    of = lambda t: (e["tenant_id"] == t).to_numpy()  # noqa: E731
    tenant = lambda t: [{"column": "tenant_id", "op": "in", "values": [t]}]  # noqa: E731
    by_size = ten.sort_values("weight", ascending=False)["tenant_id"].tolist()
    big = [x for x in by_size if x not in (ONBOARD[0], CHURN[0])]

    def add(id_: str, type_: str, cols: list[str], ts: Any, desc: str, cm: dict | None, det: list[str], top: str | None = None,
            where: list | None = None, table: str = "events", n: int | None = None) -> None:
        a, b = span_of(ts, "1min")
        pred: dict[str, Any] = {"time": window(META[table]["x"], a, b)}
        if where:
            pred["where"] = where
        truth.add(id_, type_, table, cols, pred, desc, cm, det, top, n if n is not None else len(ts))

    drop = np.zeros(len(e), bool)
    # T01 the second-largest tenant's SSO breaks: its users cannot log in for five days
    t1 = big[1]
    hit = at("2026-05-18 08:00", "2026-05-23 12:00") & of(t1)
    add("T01", "tenant_silent", ["tenant_id"], e.loc[hit, "event_time"],
        f"{t1}, the second-largest tenant, breaks its single sign-on: none of its users can log in for five days, "
        f"and its usual eighth of the traffic is gone (the clean data has it)", None, ["category mix"], "tenant_id", tenant(t1))
    drop |= hit

    # T02 a tenant's integration retries every call: each event twice, identical
    t2 = big[3]
    hit = at("2026-06-09 06:00", "2026-06-12 06:00") & of(t2)
    twice = e[hit].copy()
    add("T02", "duplicate_burst", ["event_id"], twice["event_time"],
        f"{t2}'s integration retries every call after a timeout change: each of its events arrives twice, identical, for three days",
        {"kind": "dedupe", "params": {"keys": ["event_id"]}}, ["duplicate rows"], None, tenant(t2))

    # T03 the pipeline falls hours behind for two days
    hit = at("2026-07-14 06:00", "2026-07-16 14:00")
    e.loc[hit, "ingested_at"] = e.loc[hit, "ingested_at"] + pd.to_timedelta(rng.uniform(3, 9, int(hit.sum())) * 3600, unit="s").as_unit("us")
    add("T03", "ingest_backlog", ["ingested_at"], e.loc[hit, "event_time"],
        "a consumer group stalls: for two and a half days events land three to nine hours after they happen instead of seconds",
        None, ["level shift", "extreme values"], None)

    # T04 the connector replays a day from three weeks ago, with new event ids
    hit = at("2026-08-03", "2026-08-04") & ~drop
    replay = e[hit].copy()
    replay["ingested_at"] = (pd.Timestamp("2026-08-20 10:05") + pd.to_timedelta(np.sort(rng.uniform(0, 5400, len(replay))), unit="s")).as_unit("us")
    replay["event_id"] = np.arange(5_000_001, 5_000_001 + len(replay), dtype="int64")
    add("T04", "replay", ["event_time", "ingested_at"], replay["event_time"],
        "on 20 August the CDC connector is reset to an old offset and replays every event of 3 August under new event ids: "
        "3 August has twice its rows, all landed seventeen days late (twice is below the row count's 3×: the lag gives it away)",
        {"kind": "quarantine", "params": {}}, ["level shift", "extreme values", "row count"], None,
        [{"column": "ingested_at", "op": "ge", "value": "2026-08-20T00:00:00"}])

    # T05 a tenant's mobile SDK takes the device clock, three hours ahead
    t5 = big[5]
    hit = at("2026-09-07", "2026-09-14") & of(t5)
    e.loc[hit, "event_time"] = e.loc[hit, "event_time"] + pd.Timedelta(hours=3)
    add("T05", "clock_ahead", ["event_time", "ingested_at"], e.loc[hit, "event_time"],
        f"{t5}'s new mobile SDK stamps events with the device clock, three hours ahead: they land before they happen",
        {"kind": "flag", "params": {"flag": "client_clock"}}, ["column order"], None, tenant(t5))

    # T06 another tenant's SDK writes the next year
    t6 = big[7]
    hit = at("2026-10-05", "2026-10-10") & of(t6)
    e.loc[hit, "event_time"] = (pd.DatetimeIndex(e.loc[hit, "event_time"]) + pd.DateOffset(years=1)).as_unit("us")
    add("T06", "future_timestamp", ["event_time"], e.loc[hit, "event_time"],
        f"a date-format bug in {t6}'s SDK adds a year to every event for five days: they are dated October 2027",
        {"kind": "quarantine", "params": {}}, ["strays", "future dates"], None, tenant(t6))

    # T07 a schema change makes payload_bytes a 16-bit column: larger payloads are capped
    hit = at("2026-10-19", "2026-11-01") & (e["payload_bytes"] > 65_535).to_numpy()
    e.loc[hit, "payload_bytes"] = 65_535
    add("T07", "overflow", ["payload_bytes"], e.loc[hit, "event_time"],
        "a schema change stores payload_bytes as an unsigned 16-bit number for two weeks: everything larger is cut to 65535",
        {"kind": "set_null", "params": {"columns": ["payload_bytes"]}}, ["pile-up"], "payload_bytes",
        [{"column": "payload_bytes", "op": "in", "values": [65_535]}])

    # T08 a tenant moves to an API integration: every event is credited to its service account
    t8 = big[4]
    hit = at("2026-11-09", "2026-11-13") & of(t8)
    e.loc[hit, "user_id"] = int(e.loc[hit, "user_id"].iloc[0]) // 100_000 * 100_000 + 99_999  # the service account
    add("T08", "one_value", ["user_id"], e.loc[hit, "event_time"],
        f"{t8} switches its sync to an API integration: for four days every one of its events carries one service account's user_id",
        None, ["distinct values per entity"], "user_id", tenant(t8))

    e = pd.concat([e[~drop], twice, replay], ignore_index=True).sort_values("event_time", kind="stable").reset_index(drop=True)

    # ---- decoys --------------------------------------------------------------
    truth.decoy("D01", "events", ["tenant_id"], {"time": window("event_time", ONBOARD[1], ONBOARD[1] + pd.Timedelta(days=21))},
                f"{ONBOARD[0]}, a large new customer, goes live on 6 April: a new tenant with a tenth of all traffic")
    truth.decoy("D02", "events", ["tenant_id"], {"time": window("event_time", CHURN[1], CHURN[1] + pd.Timedelta(days=14))},
                f"{CHURN[0]} cancels at the end of June: its events stop for good")
    truth.decoy("D03", "events", ["event_type"], {"time": window("event_time", RELEASE, RELEASE + pd.Timedelta(days=30))},
                "a new feature on 21 September: event_type ai_assist, growing to 6 % of events")
    truth.decoy("D04", "invoices", ["issued_at"], {"time": window("issued_at", START, END)},
                "invoices are issued once a month, all at once on the first working day")

    tenants = ten[["tenant_id", "created_at", "plan", "region"]].sort_values("created_at", kind="stable").reset_index(drop=True)
    tenants["created_at"] = tenants["created_at"].astype("datetime64[us]")
    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"tenants": (tenants, tenants), "events": (e, events), "invoices": (invoices, invoices)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=START, end=END)
