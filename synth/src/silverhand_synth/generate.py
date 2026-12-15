"""silverhand-synth: seeded synthetic silver data with planted anomalies, as several datasets.

    uv run silverhand-synth                      # every dataset into data/<name>/
    uv run silverhand-synth --dataset atelier    # one of them
    uv run silverhand-synth --dataset stream --scale 0.1

  warehouse  shop, plant and finance: 3M rows, 6 months. Load faults and sensor values (this module)
  atelier    a small workshop's bookings: 12k rows. Rules on values: keys, order, formats, digits
  freight    parcel logistics: 1.8M rows, a year. Relationships between columns and tables
  stream     app events: ~25M rows, five years. Time, volume and cardinality
  inventory  daily stock snapshots and a price history (valid_from/valid_to): 0.7M rows, 11 months
  meters     smart meter readings on a 15-minute grid: 2.8M rows, a year
  registry   suppliers and contracts uploaded from Excel by hand: 22k rows, 11 months
  tenants    a SaaS platform's events from 400 unequal tenants, with event and ingest time: 2.7M rows, 9 months

The warehouse dataset (this module) writes
  data/warehouse/raw/<table>.parquet     the incoming feed, anomalies included (ETL input)
  data/silver/<table>.parquet  initial silver = raw (as if no countermeasure were deployed)
  data/clean/<table>.parquet   the same data without anomalies (test oracle)
  data/truth.json              planted anomalies + decoys, with predicates and fixes
  data/meta.json               per-table x column, keys, column roles

The baseline is deliberately lively (daily + weekly seasonality, trend, heavy
tails, sporadic nulls) and contains *decoys*: legitimate events that look
anomalous (Black Friday, a heatwave, a firmware rollout). A good tool should
let you tell them apart from the planted faults.
"""

from __future__ import annotations

import argparse
import json
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from scipy.signal import lfilter

from .extra import LOCATION, make_extra
from .extra import META as EXTRA_META

START = pd.Timestamp("2026-06-01 00:00:00")  # six months: history for the ±9-week baselines, a DST change
END = pd.Timestamp("2026-12-01 00:00:00")
DAYS = (END - START).days

COUNTRIES = ["DE", "FR", "NL", "SE", "ES", "IT", "PL"]
COUNTRY_W = [0.30, 0.18, 0.12, 0.08, 0.12, 0.12, 0.08]
COUNTRY_PRICE = {"DE": 1.0, "FR": 1.05, "NL": 1.1, "SE": 1.25, "ES": 0.85, "IT": 0.9, "PL": 0.7}
SOURCES = ["web", "app", "marketplace", "legacy_pos"]
SOURCE_W = [0.45, 0.30, 0.17, 0.08]
STATUSES = ["COMPLETED", "PENDING", "CANCELLED", "RETURNED"]
STATUS_W = [0.85, 0.08, 0.02, 0.05]
SEGMENTS = ["consumer", "smb", "enterprise"]
DEVICES = [f"dev-{i:02d}" for i in range(1, 13)]


def ts(s: str) -> pd.Timestamp:
    return pd.Timestamp(s)


@dataclass
class Truth:
    anomalies: list[dict[str, Any]] = field(default_factory=list)
    decoys: list[dict[str, Any]] = field(default_factory=list)

    def add(
        self,
        id: str,
        type: str,
        table: str,
        columns: list[str],
        predicate: dict[str, Any],
        description: str,
        countermeasure: dict[str, Any] | None,
        detectors: list[str],
        expect_top: str | None = None,
        rows: int = 0,
    ) -> None:
        self.anomalies.append(
            dict(
                id=id,
                type=type,
                table=table,
                columns=columns,
                predicate={"table": table, **predicate},
                description=description,
                countermeasure=countermeasure,
                detectors=detectors,
                expect_top=expect_top,
                rows_affected=int(rows),
            )
        )


def _iso(t: pd.Timestamp) -> str:
    return t.isoformat()


def _window(col: str, start: str, end: str | None) -> dict[str, Any]:
    return {"column": col, "start": start, "end": end}


# --------------------------------------------------------------------- clean
def make_customers(rng: np.random.Generator, n: int | None = None) -> pd.DataFrame:
    n = n or 200 * DAYS  # ~200 CDC updates a day
    secs = rng.uniform(0, DAYS * 86400, n)
    hour = (secs % 86400) / 3600
    # CDC updates cluster in office hours: resample night-time ones once
    night = (hour < 7) | (hour > 20)
    secs[night] = rng.uniform(0, DAYS * 86400, night.sum())
    seg = rng.choice(SEGMENTS, n, p=[0.8, 0.16, 0.04])
    base = np.select([seg == "consumer", seg == "smb"], [2000.0, 15000.0], 120000.0)
    credit = np.round(base * rng.lognormal(0, 0.45, n), -2)
    ltv = np.round(rng.gamma(1.4, 380, n) * np.select([seg == "consumer", seg == "smb"], [1, 6], 40), 2)
    age = np.clip(np.round(rng.normal(41, 13, n)), 18, 92).astype("float64")
    age[seg != "consumer"] = np.nan
    df = pd.DataFrame(
        {
            "customer_id": np.arange(1, n + 1, dtype="int64"),
            "updated_at": (START + pd.to_timedelta(secs, unit="s")).astype("datetime64[us]"),
            "country": rng.choice(COUNTRIES, n, p=COUNTRY_W),
            "segment": seg,
            "credit_limit": credit,
            "lifetime_value": ltv,
            "age": pd.array(age, dtype="Int64"),
            "newsletter": pd.array(rng.random(n) < 0.37, dtype="boolean"),
        }
    )
    return df.sort_values("updated_at").reset_index(drop=True)


def make_orders(rng: np.random.Generator, n_customers: int) -> pd.DataFrame:
    minutes = np.arange(DAYS * 1440)
    t = START + pd.to_timedelta(minutes, unit="min")
    h = t.hour.to_numpy() + t.minute.to_numpy() / 60
    dow = t.day_of_week.to_numpy()
    daily = 0.25 + 1.2 * np.exp(-(((h - 12.5) / 3.5) ** 2)) + 0.9 * np.exp(-(((h - 20.0) / 2.0) ** 2))
    weekly = np.where(dow >= 5, 1.25, 1.0) * np.where(dow == 0, 0.9, 1.0)
    trend = 1 + 0.15 * minutes / minutes[-1]
    doy = t.day_of_year.to_numpy()
    summer = 1 - 0.15 * np.exp(-(((doy - 222) / 16) ** 2))  # August holiday dip
    rate = 2.6 * daily * weekly * trend * summer
    day = t.normalize()
    black_friday = np.asarray(day == ts("2026-11-27"))
    cyber_monday = np.asarray(day == ts("2026-11-30"))
    rate = rate * np.where(black_friday, 3.2, 1.0) * np.where(cyber_monday, 2.0, 1.0)

    counts = rng.poisson(rate)
    n = int(counts.sum())
    minute_idx = np.repeat(minutes, counts)
    order_ts = START + pd.to_timedelta(minute_idx * 60_000 + rng.integers(0, 60_000, n), unit="ms")
    order_ts = np.sort(order_ts.to_numpy())
    ots = pd.DatetimeIndex(order_ts)

    source = rng.choice(SOURCES, n, p=SOURCE_W)
    country = rng.choice(COUNTRIES, n, p=COUNTRY_W)
    qty = np.minimum(rng.geometric(0.45, n), 20).astype("int64")
    cfac = np.vectorize(COUNTRY_PRICE.get)(country)
    unit_price = np.round(rng.lognormal(np.log(24), 0.85, n) * cfac, 2)
    promo = (ots.normalize() == ts("2026-11-27")) | (ots.normalize() == ts("2026-11-30"))
    discount = np.where(promo, rng.choice([20, 30, 40], n, p=[0.3, 0.5, 0.2]), rng.choice([0, 0, 0, 0, 5, 10, 20], n))
    discount = discount.astype("float64")
    amount = np.round(qty * unit_price * (1 - discount / 100), 2)
    discount[rng.random(n) < 0.004] = np.nan  # sporadic nulls in the baseline
    status = rng.choice(STATUSES, n, p=STATUS_W)
    express = rng.random(n) < np.where(source == "app", 0.25, 0.12)
    express_arr = pd.array(express, dtype="boolean")
    express_arr[rng.random(n) < 0.003] = pd.NA

    return pd.DataFrame(
        {
            "order_id": np.arange(10_000_000, 10_000_000 + n, dtype="int64"),
            "order_ts": ots.astype("datetime64[us]"),
            "customer_id": rng.integers(1, n_customers + 1, n).astype("int64"),
            "amount": amount,
            "quantity": qty,
            "unit_price": unit_price,
            "discount_pct": discount,
            "status": status,
            "country": country,
            "source_system": source,
            "is_express": express_arr,
        }
    )


def make_sensors(rng: np.random.Generator, step_s: int = 90) -> pd.DataFrame:
    steps = np.arange(0, DAYS * 86400, step_s)
    t = START + pd.to_timedelta(steps, unit="s")
    h = t.hour.to_numpy() + t.minute.to_numpy() / 60
    dow = t.day_of_week.to_numpy()
    days_f = steps / 86400

    # shared weather: mean-reverting AR(1) noise (time constant in samples), smoothed
    def weather(sd: float, tau: float, smooth: int) -> np.ndarray:
        phi = 1 - 1 / tau
        w = lfilter([1.0], [1.0, -phi], rng.normal(0, sd * np.sqrt(1 - phi**2), len(steps)))
        return pd.Series(w).rolling(smooth, center=True, min_periods=1).mean().to_numpy()

    doy = t.day_of_year.to_numpy() + h / 24
    season = 10 + 6 * np.cos(2 * np.pi * (doy - 200) / 365.25)  # ~16 °C in July, ~7 °C in late November
    ambient = season + 5 * np.sin(2 * np.pi * (h - 9) / 24) + weather(2.5, 1.5 * 960, 200)
    # decoy: heatwave Nov 21-23 (raised cosine bump, +11 °C at peak)
    hw = (days_f - (ts("2026-11-21") - START).days) / 2.0
    ambient += np.where((hw >= 0) & (hw <= 1), 11 * 0.5 * (1 - np.cos(2 * np.pi * hw)), 0)
    baro = 1013 + weather(7.0, 2 * 960, 400)
    workday = ((dow < 5) & (h >= 7) & (h <= 19)).astype(float)

    frames = []
    for i, dev in enumerate(DEVICES):
        eps = rng.normal(0, 0.035, len(steps))
        eps[0] = 0.0
        ar = lfilter([1.0], [1.0, -0.97], eps)
        gain = 0.8 + 0.4 * rng.random()
        load = np.clip(0.3 + 0.35 * workday * gain + ar, 0, 1)
        temp = 17 + 0.55 * ambient + 14 * load + rng.normal(0, 1.2) + rng.normal(0, 0.35, len(steps))
        pressure = baro + 4 * load + rng.normal(0, 1.5) + rng.normal(0, 0.25, len(steps))
        humidity = np.clip(72 - 1.3 * (ambient - 9) - 9 * load + rng.normal(0, 3) + rng.normal(0, 1.2, len(steps)), 4, 100)
        power = 1.4 + 9 * load + 0.07 * (temp - 20) + rng.normal(0, 0.22, len(steps))
        fw = np.full(len(steps), "v2.0" if i >= 9 else "v1.4", dtype=object)
        # decoy: firmware rollout v2.1 to dev-01..06 on Nov 15 at 03:00
        if i < 6:
            fw[np.asarray(t >= ts("2026-11-15 03:00"))] = "v2.1"
        jitter = rng.integers(-1500, 1500, len(steps))
        frames.append(
            pd.DataFrame(
                {
                    "ts": (t + pd.to_timedelta(jitter, unit="ms")).astype("datetime64[us]"),
                    "device_id": dev,
                    "temperature": np.round(temp, 3),
                    "pressure": np.round(pressure, 3),
                    "humidity": np.round(humidity, 3),
                    "power": np.round(power, 4),
                    "firmware": fw,
                }
            )
        )
    df = pd.concat(frames, ignore_index=True).sort_values(["ts", "device_id"]).reset_index(drop=True)
    df["alarm"] = pd.array((df["power"] > 9.5) | (df["temperature"] > 36), dtype="boolean")
    # sporadic baseline nulls
    for col, p in (("humidity", 0.002), ("pressure", 0.001)):
        df.loc[rng.random(len(df)) < p, col] = np.nan
    return df


# ---------------------------------------------------------------- anomalies
def plant(rng: np.random.Generator, orders: pd.DataFrame, customers: pd.DataFrame, sensors: pd.DataFrame):
    truth = Truth()
    o, c, s = orders.copy(), customers.copy(), sensors.copy()

    def tw(df: pd.DataFrame, col: str, a: str, b: str | None) -> np.ndarray:
        m = df[col] >= ts(a)
        if b:
            m &= df[col] < ts(b)
        return m.to_numpy()

    # ---- orders ------------------------------------------------------------
    a, b = "2026-11-05T14:20:00", "2026-11-05T14:30:00"
    m = tw(o, "order_ts", a, b)
    o.loc[m, "amount"] = np.round(o.loc[m, "amount"] * 50, 2)
    truth.add("A01", "spike", "orders", ["amount"], {"time": _window("order_ts", a, b)},
              "amount ×50 for 10 minutes (currency minor-unit bug in a hotfix)",
              {"kind": "scale", "params": {"columns": ["amount"], "factor": 0.02}},
              ["bands", "pca_t2"], "amount", m.sum())

    a, b = "2026-11-14T06:00:00", "2026-11-16T18:00:00"
    m = tw(o, "order_ts", a, b) & (o["source_system"] == "legacy_pos").to_numpy()
    idx = np.flatnonzero(m)
    o.loc[idx, "amount"] = o.loc[rng.permutation(idx), "amount"].to_numpy()
    truth.add("A02", "correlation_break", "orders", ["amount", "quantity", "unit_price"],
              {"time": _window("order_ts", a, b), "where": [{"column": "source_system", "op": "in", "values": ["legacy_pos"]}]},
              "legacy_pos joins the wrong price list: amount ≠ quantity·unit_price·(1−discount). "
              "Marginals are unchanged, only the relationship breaks: invisible in bands, loud in Q.",
              {"kind": "quarantine", "params": {}}, ["pca_q", "pivot:source_system"], None, m.sum())

    a, b = "2026-11-20T10:00:00", "2026-11-20T16:00:00"
    m = tw(o, "order_ts", a, b) & (o["country"] == "FR").to_numpy()
    flip = m & (rng.random(len(o)) < 0.62)
    o.loc[flip, "status"] = "CANCELLED"
    truth.add("A03", "category_drift", "orders", ["status"],
              {"time": _window("order_ts", a, b), "where": [{"column": "country", "op": "in", "values": ["FR"]}]},
              "CANCELLED share 2% → ~60% for FR during a payment-provider outage",
              {"kind": "flag", "params": {"flag": "fr_payment_outage"}}, ["categorical", "pivot:country"], "status", m.sum())

    a, b = "2026-11-22T13:00:00", "2026-11-22T16:00:00"
    late = tw(o, "order_ts", a, b) & (o["source_system"] == "web").to_numpy()
    n_late = int(late.sum())
    o.loc[late, "order_ts"] = (ts("2026-11-22T16:00:00") + pd.to_timedelta(rng.integers(0, 20 * 60_000, n_late), unit="ms")).astype("datetime64[us]")
    truth.add("A05", "outage_backfill", "orders", ["order_ts"],
              {"time": _window("order_ts", "2026-11-22T16:00:00", "2026-11-22T16:20:00"),
               "where": [{"column": "source_system", "op": "in", "values": ["web"]}]},
              "web ingestion down 13:00–16:00; the backlog lands at 16:00 stamped with load time "
              "(a 3 h hole in row counts, then a 20-minute wall)",
              {"kind": "flag", "params": {"flag": "late_backfill_ts"}}, ["row_count"], None, n_late)

    a, b = "2026-11-24T00:00:00", "2026-11-24T04:00:00"
    m = tw(o, "order_ts", a, b) & (o["source_system"] == "marketplace").to_numpy()
    o.loc[m, "amount"] = -999999.0
    o.loc[m, "unit_price"] = 0.0
    truth.add("A06", "sentinel", "orders", ["amount", "unit_price"],
              {"time": _window("order_ts", a, b), "where": [{"column": "source_system", "op": "in", "values": ["marketplace"]}],
               "value": {"column": "amount", "lo": None, "hi": -999000}},
              "marketplace feed sends sentinel amount = -999999 and unit_price = 0 during maintenance",
              {"kind": "set_null", "params": {"columns": ["amount", "unit_price"]}}, ["bands", "dots"], "amount", m.sum())

    a, b = "2026-11-11T08:00:00", "2026-11-11T20:00:00"
    m = tw(o, "order_ts", a, b) & (o["source_system"] == "app").to_numpy() & (rng.random(len(o)) < 0.45)
    o.loc[m, "quantity"] = -o.loc[m, "quantity"]
    o.loc[m, "amount"] = -o.loc[m, "amount"]
    truth.add("A07", "sign_flip", "orders", ["quantity", "amount"],
              {"time": _window("order_ts", a, b), "where": [{"column": "source_system", "op": "in", "values": ["app"]}],
               "value": {"column": "quantity", "lo": None, "hi": -1}},
              "app release books ~45% of orders with negative quantity and amount",
              {"kind": "scale", "params": {"columns": ["quantity", "amount"], "factor": -1}}, ["bands", "dots"], "quantity", m.sum())

    m = np.zeros(len(o), dtype=bool)
    m[rng.choice(len(o), 31, replace=False)] = True
    o.loc[m, "quantity"] = 9999
    o.loc[m, "amount"] = np.round(9999 * o.loc[m, "unit_price"] * (1 - o.loc[m, "discount_pct"].fillna(0) / 100), 2)
    truth.add("A08", "fat_finger", "orders", ["quantity", "amount"],
              {"value": {"column": "quantity", "lo": 1000, "hi": None}},
              "31 scattered orders with quantity 9999 (keyboard auto-repeat); internally consistent, so only dots/T² see them",
              {"kind": "quarantine", "params": {}}, ["dots", "pca_t2"], None, m.sum())

    a, b = "2026-11-17T12:00:00", "2026-11-18T00:00:00"
    m = tw(o, "order_ts", a, b) & (rng.random(len(o)) < 0.5)
    o.loc[m, "customer_id"] = 9_000_000 + rng.integers(0, 50_000, m.sum())
    truth.add("A09", "orphan_keys", "orders", ["customer_id"],
              {"time": _window("order_ts", a, b), "value": {"column": "customer_id", "lo": 9_000_000, "hi": None}},
              "half the orders reference customers that do not exist (new CRM id range not yet synced)",
              {"kind": "quarantine", "params": {}}, ["bands", "contrast"], "customer_id", m.sum())

    # bulk import: a migration lands 40k historical orders, all stamped with the import run's time
    a, b = "2026-11-18T02:00:00", "2026-11-18T02:25:00"  # 03:00–03:25 Europe/Berlin
    n_imp = 40_000
    imp = make_orders(np.random.default_rng(1234), len(c)).sample(n=n_imp, random_state=5).reset_index(drop=True)
    imp["order_id"] = np.arange(20_000_000, 20_000_000 + n_imp, dtype="int64")
    imp["order_ts"] = (ts(a) + pd.to_timedelta(np.sort(rng.integers(0, 25 * 60_000, n_imp)), unit="ms")).astype("datetime64[us]")
    imp["status"] = "COMPLETED"
    imp["source_system"] = "legacy_pos"
    o = pd.concat([o, imp], ignore_index=True).sort_values("order_ts", kind="stable").reset_index(drop=True)
    truth.add("A20", "bulk_import", "orders", ["order_ts"],
              {"time": _window("order_ts", a, b), "value": {"column": "order_id", "lo": 20_000_000, "hi": None}},
              "a migration imports 40,000 historical legacy orders; order_ts is the import run's time, not the order's "
              "(Wed 18 Nov, 03:00–03:25 Berlin): a ~14× day",
              {"kind": "flag", "params": {"flag": "migration_import"}}, ["row_count"], None, n_imp)

    # placeholder timestamps: a legacy export writes a missing order time as 0, the Unix epoch
    # (taken from a quiet stretch, so the other planted windows keep their rows)
    quiet = tw(o, "order_ts", "2026-06-15T00:00:00", "2026-10-15T00:00:00") & (o["source_system"] == "legacy_pos").to_numpy()
    m = np.zeros(len(o), dtype=bool)
    m[np.random.default_rng(1970).choice(np.flatnonzero(quiet), 140, replace=False)] = True  # own stream: the rest stays as it was
    o.loc[m, "order_ts"] = ts("1970-01-01T00:00:00")
    o = o.sort_values("order_ts", kind="stable").reset_index(drop=True)
    truth.add("A23", "placeholder_timestamp", "orders", ["order_ts"],
              {"time": _window("order_ts", "1970-01-01T00:00:00", "1970-01-02T00:00:00")},
              "140 legacy_pos orders without an order time are written as 0: order_ts = 1970-01-01 00:00 UTC (the Unix epoch), "
              "56 years before the rest of the data",
              {"kind": "quarantine", "params": {}}, ["row_count"], None, m.sum())

    # duplicates last, so the copies carry every other fault too
    a, b = "2026-11-09T02:00:00", "2026-11-09T03:30:00"
    m = tw(o, "order_ts", a, b)
    dup = o.loc[m]
    o = pd.concat([o, dup, dup], ignore_index=True).sort_values("order_ts", kind="stable").reset_index(drop=True)
    truth.add("A04", "duplicate_burst", "orders", ["order_id"],
              {"time": _window("order_ts", a, b)},
              "a retried load writes the 02:00–03:30 batch three times",
              {"kind": "dedupe", "params": {"keys": ["order_id"]}}, ["row_count"], None, 2 * m.sum())

    truth.decoys.append(dict(id="D01", type="legit_event", table="orders", columns=["discount_pct", "amount"],
                             predicate={"table": "orders", "time": _window("order_ts", "2026-11-27T00:00:00", "2026-11-28T00:00:00")},
                             description="Black Friday: 3.2× volume and 20–40% discounts. Looks wild, is real; correlations hold."))
    truth.decoys.append(dict(id="D02", type="legit_event", table="orders", columns=["discount_pct"],
                             predicate={"table": "orders", "time": _window("order_ts", "2026-11-30T00:00:00", "2026-12-01T00:00:00")},
                             description="Cyber Monday: 2× volume with discounts."))

    # ---- customers ---------------------------------------------------------
    # mass re-save first, and only of customers outside the other customer windows
    a, b = "2026-11-21T01:00:00", "2026-11-21T01:10:00"  # Sat 02:00–02:10 Berlin
    busy = (tw(c, "updated_at", "2026-11-06T00:00:00", "2026-11-07T00:00:00")
            | tw(c, "updated_at", "2026-11-13T00:00:00", "2026-11-14T00:00:00")
            | tw(c, "updated_at", "2026-11-20T00:00:00", "2026-11-22T00:00:00")
            | tw(c, "updated_at", "2026-11-25T00:00:00", "2026-11-27T00:00:00"))
    pick = rng.choice(np.flatnonzero(~busy), 2500, replace=False)
    c.loc[pick, "updated_at"] = (ts(a) + pd.to_timedelta(rng.integers(0, 10 * 60_000, len(pick)), unit="ms")).astype("datetime64[us]")
    c = c.sort_values("updated_at", kind="stable").reset_index(drop=True)
    truth.add("A21", "mass_resave", "customers", ["updated_at"], {"time": _window("updated_at", a, b)},
              "a CRM batch job re-saves 2,500 unchanged customers: updated_at jumps to Sat 21 Nov 02:00 Berlin, "
              "and those customers' real update times are lost (every other day dips a little)",
              {"kind": "flag", "params": {"flag": "bulk_resave"}}, ["row_count"], None, len(pick))

    a, b = "2026-11-06T09:00:00", "2026-11-06T11:00:00"
    m = tw(c, "updated_at", a, b)
    c.loc[m, "credit_limit"] = c.loc[m, "credit_limit"] * 100
    truth.add("A10", "unit_change", "customers", ["credit_limit"], {"time": _window("updated_at", a, b)},
              "a CRM batch writes credit_limit in cents",
              {"kind": "scale", "params": {"columns": ["credit_limit"], "factor": 0.01}}, ["bands", "contrast"], "credit_limit", m.sum())

    a, b = "2026-11-25T08:00:00", "2026-11-26T08:00:00"
    m = tw(c, "updated_at", a, b)
    variants = {"DE": ["Germany", "de", "DE ", "Deutschland"], "FR": ["France", "fr"], "NL": ["Netherlands", "nl "],
                "SE": ["Sweden"], "ES": ["Spain", "es"], "IT": ["Italy"], "PL": ["Poland", "pl"]}
    mapping = {v: k for k, vs in variants.items() for v in vs}
    garbled = m & (rng.random(len(c)) < 0.8)
    c.loc[garbled, "country"] = [rng.choice(variants[x]) for x in c.loc[garbled, "country"]]
    truth.add("A11", "category_garbage", "customers", ["country"], {"time": _window("updated_at", a, b)},
              "new CRM import writes free-text countries ('Germany', 'de', 'DE ', 'Deutschland', …)",
              {"kind": "map_values", "params": {"column": "country", "mapping": mapping}}, ["categorical", "contrast"], "country", garbled.sum())

    a, b = "2026-11-13T00:00:00", "2026-11-13T06:00:00"
    m = tw(c, "updated_at", a, b) & c["age"].notna().to_numpy() & (rng.random(len(c)) < 0.7)
    c.loc[m, "age"] = 126
    truth.add("A12", "sentinel", "customers", ["age"],
              {"time": _window("updated_at", a, b), "value": {"column": "age", "lo": 120, "hi": None}},
              "birth_date defaults to 1900-01-01 in a migration, so age = 126",
              {"kind": "set_null", "params": {"columns": ["age"]}}, ["bands", "dots"], "age", m.sum())

    # placeholder timestamps: a CRM migration defaults a missing change date to 1900-01-01
    quiet = tw(c, "updated_at", "2026-06-15T00:00:00", "2026-10-15T00:00:00")
    m = np.zeros(len(c), dtype=bool)
    m[np.random.default_rng(1900).choice(np.flatnonzero(quiet), 85, replace=False)] = True
    c.loc[m, "updated_at"] = ts("1900-01-01T00:00:00")
    c = c.sort_values("updated_at", kind="stable").reset_index(drop=True)
    truth.add("A24", "placeholder_timestamp", "customers", ["updated_at"],
              {"time": _window("updated_at", "1900-01-01T00:00:00", "1900-01-02T00:00:00")},
              "85 customers migrated without a change date get the default updated_at = 1900-01-01 00:00",
              {"kind": "quarantine", "params": {}}, ["row_count"], None, m.sum())

    # ---- sensor_readings ---------------------------------------------------
    batch = DEVICES[:6]
    a = "2026-11-19T00:00:00"
    m = tw(s, "ts", a, None) & s["device_id"].isin(batch).to_numpy()
    s.loc[m, "temperature"] += 5.0
    truth.add("A13", "level_shift", "sensor_readings", ["temperature"],
              {"time": _window("ts", a, None), "where": [{"column": "device_id", "op": "in", "values": batch}]},
              "dev-01..06 recalibrated wrong: temperature +5 °C from Nov 19 on, permanently. Confounded with the "
              "legit firmware rollout on the same devices, so contrast ranks firmware first: pivot by device_id",
              {"kind": "scale", "params": {"columns": ["temperature"], "factor": 1.0, "offset": -5.0}},
              ["bands", "pca_after", "pivot:device_id"], None, m.sum())

    a, b = "2026-11-12T00:00:00", "2026-11-13T00:00:00"
    m = tw(s, "ts", a, b)
    s.loc[m, "pressure"] = s.loc[m, "pressure"] * 100
    truth.add("A14", "unit_change", "sensor_readings", ["pressure"],
              {"time": _window("ts", a, b), "value": {"column": "pressure", "lo": 10000, "hi": None}},
              "pressure in Pa instead of hPa for one day",
              {"kind": "scale", "params": {"columns": ["pressure"], "factor": 0.01}}, ["pca_q", "contrast"], "pressure", m.sum())

    a, b = "2026-11-08T03:00:00", "2026-11-08T05:00:00"
    dev = (s["device_id"] == "dev-04").to_numpy()
    ref_med = float(s.loc[dev & tw(s, "ts", "2026-11-08T01:00:00", a), "humidity"].median())
    m = tw(s, "ts", a, b) & dev
    s.loc[m, "humidity"] = np.nan
    truth.add("A15", "null_burst", "sensor_readings", ["humidity"],
              {"time": _window("ts", a, b), "where": [{"column": "device_id", "op": "in", "values": ["dev-04"]}]},
              "dev-04 humidity is NULL for 2 h",
              {"kind": "impute", "params": {"columns": ["humidity"], "value": round(ref_med, 3), "only_null": True}},
              ["null_strip", "contrast"], "humidity", m.sum())

    a, b = "2026-11-16T02:00:00", "2026-11-16T08:00:00"
    m = tw(s, "ts", a, b) & (s["device_id"] == "dev-07").to_numpy()
    s.loc[m, "power"] = float(s.loc[np.flatnonzero(m)[0], "power"])
    truth.add("A16", "stuck_value", "sensor_readings", ["power"],
              {"time": _window("ts", a, b), "where": [{"column": "device_id", "op": "in", "values": ["dev-07"]}]},
              "dev-07 power meter frozen for 6 h",
              {"kind": "set_null", "params": {"columns": ["power"]}}, ["bands", "dots"], "power", m.sum())

    a, b = "2026-11-26T06:00:00", "2026-11-26T14:00:00"
    m = tw(s, "ts", a, b) & (s["device_id"] == "dev-09").to_numpy()
    s.loc[m, "temperature"] = s.loc[m, "temperature"] * 9 / 5 + 32
    truth.add("A17", "unit_change", "sensor_readings", ["temperature"],
              {"time": _window("ts", a, b), "where": [{"column": "device_id", "op": "in", "values": ["dev-09"]}]},
              "dev-09 reports °F for 8 h after a locale change",
              {"kind": "scale", "params": {"columns": ["temperature"], "factor": 5 / 9, "offset": -32 * 5 / 9}},
              ["dots", "pca_q", "pivot:device_id"], "temperature", m.sum())

    a, b = "2026-11-02T00:00:00", "2026-11-05T00:00:00"
    m = tw(s, "ts", a, b) & (s["device_id"] == "dev-02").to_numpy()
    frac = ((s.loc[m, "ts"] - ts(a)) / (ts(b) - ts(a))).to_numpy()
    s.loc[m, "humidity"] = np.clip(s.loc[m, "humidity"] + 28 * frac, 0, 100)
    truth.add("A18", "slow_drift", "sensor_readings", ["humidity"],
              {"time": _window("ts", a, b), "where": [{"column": "device_id", "op": "in", "values": ["dev-02"]}]},
              "dev-02 humidity sensor fouls: creeps +28 points over 3 days, then snaps back after cleaning",
              {"kind": "flag", "params": {"flag": "sensor_fouling"}}, ["pivot:device_id", "pca_q"], None, m.sum())

    a, b = "2026-11-28T00:00:00", "2026-11-28T12:00:00"
    m = tw(s, "ts", a, b) & (s["device_id"] == "dev-11").to_numpy()
    phase = ((s.loc[m, "ts"] - ts(a)).dt.total_seconds() / (40 * 60)).to_numpy()
    s.loc[m, "power"] = s.loc[m, "power"] + 3.5 * np.sin(2 * np.pi * phase)
    truth.add("A19", "oscillation", "sensor_readings", ["power"],
              {"time": _window("ts", a, b), "where": [{"column": "device_id", "op": "in", "values": ["dev-11"]}]},
              "dev-11 control loop hunts: power oscillates ±3.5 kW with a 40-minute period",
              {"kind": "flag", "params": {"flag": "control_loop_hunting"}}, ["dots", "pca_q"], None, m.sum())

    # a full Berlin day without any sensor data: the feed was down (Tue 10 Nov)
    a, b = "2026-11-09T23:00:00", "2026-11-10T23:00:00"
    m = tw(s, "ts", a, b)
    s = s.loc[~m].reset_index(drop=True)
    truth.add("A22", "feed_gap", "sensor_readings", ["ts"], {"time": _window("ts", a, b)},
              "the sensor feed is down for all of Tue 10 Nov (Berlin): zero rows on a day that normally has ~11,500",
              None, ["row_count", "gap"], None, int(m.sum()))

    truth.decoys.append(dict(id="D03", type="legit_event", table="sensor_readings",
                             columns=["temperature", "humidity", "power"],
                             predicate={"table": "sensor_readings", "time": _window("ts", "2026-11-21T00:00:00", "2026-11-23T00:00:00")},
                             description="Heatwave: +11 °C ambient. Temperature up, humidity down, power up, all consistently. "
                                         "Expect high T² with normal Q at the default 90 % variance target. Drop the target to 80 % "
                                         "and the ambient direction falls out of the model, so Q fires instead: k is a choice."))
    truth.decoys.append(dict(id="D04", type="legit_event", table="sensor_readings", columns=["firmware"],
                             predicate={"table": "sensor_readings", "time": _window("ts", "2026-11-15T03:00:00", "2026-12-01T00:00:00"),
                                        "where": [{"column": "device_id", "op": "in", "values": DEVICES[:6]}]},
                             description="Planned firmware rollout v1.4 → v2.1 on dev-01..06. Category shift, but legit."))

    truth.anomalies.sort(key=lambda x: x["id"])
    return o, c, s, truth


REPORTING_TZ = "Europe/Berlin"  # calendar days/hours for row-count cells

META = {
    "orders": {"x": "order_ts", "key": ["order_id"], "ids": ["order_id"], "log": ["amount", "unit_price", "quantity"]},
    "sensor_readings": {"x": "ts", "key": ["device_id", "ts"], "ids": [], "log": []},
    "customers": {"x": "updated_at", "key": ["customer_id"], "ids": ["customer_id"], "log": ["credit_limit", "lifetime_value"]},
}


WAREHOUSE_INFO = {
    "title": "Warehouse",
    "description": "A shop, a plant and a finance ledger in ten tables: orders, customers, sensor readings and their "
                   "supporting tables. Load faults (spikes, bulk imports, a triple-written batch, an outage) and sensor "
                   "faults (unit changes, drifts, a frozen meter).",
    "dominant": ["row count", "extreme values", "level shift", "category mix", "format shape"],
    "span": "6 months",
}


def generate(out: Path, seed: int = 7, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    customers = make_customers(rng)
    orders = make_orders(rng, len(customers))
    sensors = make_sensors(rng)
    o, c, s, truth = plant(rng, orders, customers, sensors)
    # supporting tables: their own random stream, so the main tables don't change
    extra = make_extra(np.random.default_rng(seed + 1000), orders, customers, DEVICES, START, END)

    for sub in ("raw", "silver", "clean"):
        d = out / sub
        if d.exists():
            shutil.rmtree(d)
        d.mkdir(parents=True)
    for name, raw, clean in (("orders", o, orders), ("customers", c, customers), ("sensor_readings", s, sensors)):
        raw.to_parquet(out / "raw" / f"{name}.parquet", index=False)
        raw.to_parquet(out / "silver" / f"{name}.parquet", index=False)
        clean.to_parquet(out / "clean" / f"{name}.parquet", index=False)
    for name, df in extra.items():  # no planted anomalies: raw = silver = clean
        for sub in ("raw", "silver", "clean"):
            df.to_parquet(out / sub / f"{name}.parquet", index=False)
    meta = {name: {**m, "database": LOCATION[name][0], "schema": LOCATION[name][1]} for name, m in {**META, **EXTRA_META}.items()}
    meta = dict(sorted(meta.items(), key=lambda kv: list(LOCATION).index(kv[0])))

    payload = {
        "seed": seed,
        "range": {"start": _iso(START), "end": _iso(END)},
        "anomalies": truth.anomalies,
        "decoys": truth.decoys,
    }
    (out / "truth.json").write_text(json.dumps(payload, indent=2, default=str))
    (out / "meta.json").write_text(json.dumps({"reporting_tz": REPORTING_TZ, "tables": meta}, indent=2))
    n_rows = len(o) + len(c) + len(s) + sum(len(v) for v in extra.values())
    (out / "dataset.json").write_text(json.dumps({**WAREHOUSE_INFO, "rows": n_rows, "tables": len(meta), "tz": REPORTING_TZ,
                                                  "anomalies": len(truth.anomalies), "decoys": len(truth.decoys)}, indent=2))
    return {"orders": len(o), "customers": len(c), "sensor_readings": len(s), **{k: len(v) for k, v in extra.items()},
            "anomalies": len(truth.anomalies)}


DATASETS = ("warehouse", "atelier", "freight", "stream", "inventory", "meters", "registry", "tenants")


def generators() -> dict[str, Any]:
    from . import atelier, freight, inventory, meters, registry, stream, tenants

    return {"warehouse": generate, "atelier": atelier.generate, "freight": freight.generate, "stream": stream.generate,
            "inventory": inventory.generate, "meters": meters.generate, "registry": registry.generate, "tenants": tenants.generate}


def migrate_flat(root: Path) -> None:
    """Before datasets, data/ held one dataset directly: move it into data/warehouse/, recorded anomalies,
    dismissals and scan results included."""
    if not (root / "meta.json").exists():
        return
    dest = root / "warehouse"
    dest.mkdir(parents=True, exist_ok=True)
    for name in ("raw", "silver", "clean", "truth.json", "meta.json", "dataset.json", "control.sqlite", "scan.json"):
        src = root / name
        if src.exists() and not (dest / name).exists():
            shutil.move(str(src), str(dest / name))
    print(f"moved the dataset in {root}/ to {dest}/ (recorded anomalies and scan results included)")


def main() -> None:
    import time

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="data", type=Path, help="the folder that holds one directory per dataset")
    ap.add_argument("--dataset", default="all", help=f"one of {', '.join(DATASETS)}, a comma-separated list, or all")
    ap.add_argument("--seed", default=None, type=int, help="default: each dataset's own")
    ap.add_argument("--scale", default=1.0, type=float, help="row volume factor (stream, freight, inventory, meters, tenants; e.g. 0.1 for a quick run)")
    args = ap.parse_args()
    names = list(DATASETS) if args.dataset == "all" else [n.strip() for n in args.dataset.split(",")]
    gens = generators()
    unknown = [n for n in names if n not in gens]
    if unknown:
        ap.error(f"unknown dataset {', '.join(unknown)}; choose from {', '.join(DATASETS)}")
    migrate_flat(args.out)
    for name in names:
        t0 = time.time()
        kw: dict[str, Any] = {"scale": args.scale}
        if args.seed is not None:
            kw["seed"] = args.seed
        stats = gens[name](args.out / name, **kw)
        print(f"{name} ({time.time() - t0:.0f} s)")
        for k, v in stats.items():
            print(f"  {k:>16}: {v:,}")
    print(f"wrote {', '.join(f'{args.out}/{n}' for n in names)}")


if __name__ == "__main__":
    main()
