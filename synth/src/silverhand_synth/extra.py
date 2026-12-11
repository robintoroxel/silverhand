"""Supporting tables around orders / customers / sensors, so the catalog looks like a real warehouse:
several databases, some with several schemas, each with a few tables.

    shop     sales        orders, customers, returns
             catalog      products, price_changes
    plant    telemetry    sensor_readings, machine_events
             maintenance  work_orders
    finance  ledger       invoices, payments

They have ordinary business rhythms (shifts, weekdays, month-end batches, a Black-Friday price
round) but no planted anomalies: truth.json is unchanged. They use their own random stream, so the
three main tables come out exactly as before.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

LOCATION: dict[str, tuple[str, str]] = {
    "orders": ("shop", "sales"),
    "customers": ("shop", "sales"),
    "returns": ("shop", "sales"),
    "products": ("shop", "catalog"),
    "price_changes": ("shop", "catalog"),
    "sensor_readings": ("plant", "telemetry"),
    "machine_events": ("plant", "telemetry"),
    "work_orders": ("plant", "maintenance"),
    "invoices": ("finance", "ledger"),
    "payments": ("finance", "ledger"),
}

META: dict[str, dict[str, Any]] = {
    "returns": {"x": "returned_at", "key": ["return_id"], "ids": ["return_id", "order_id"], "log": ["refund_amount"]},
    "products": {"x": "updated_at", "key": ["product_id", "updated_at"], "ids": ["product_id"], "log": ["list_price", "weight_kg"]},
    "price_changes": {"x": "changed_at", "key": ["change_id"], "ids": ["change_id", "product_id"], "log": ["old_price", "new_price"]},
    "machine_events": {"x": "event_ts", "key": ["event_id"], "ids": ["event_id"], "log": ["duration_s"]},
    "work_orders": {"x": "opened_at", "key": ["work_order_id"], "ids": ["work_order_id"], "log": ["est_hours", "cost_eur"]},
    "invoices": {"x": "issued_at", "key": ["invoice_id"], "ids": ["invoice_id", "customer_id"], "log": ["net_amount"]},
    "payments": {"x": "paid_at", "key": ["payment_id"], "ids": ["payment_id", "invoice_id"], "log": ["amount"]},
}

VAT = {"DE": 0.19, "FR": 0.20, "NL": 0.21, "SE": 0.25, "ES": 0.21, "IT": 0.22, "PL": 0.23}
CURRENCY = {"SE": "SEK", "PL": "PLN"}
FX = {"EUR": 1.0, "SEK": 11.4, "PLN": 4.3}


def _times(rng: np.random.Generator, n: int, start: pd.Timestamp, end: pd.Timestamp,
           hour_w: np.ndarray, dow_w: np.ndarray) -> pd.DatetimeIndex:
    """n timestamps in [start, end) with weekday and hour-of-day weights, sorted."""
    days = pd.date_range(start, end, freq="D", inclusive="left")
    p = dow_w[days.day_of_week.to_numpy()]
    d = rng.choice(len(days), n, p=p / p.sum())
    h = rng.choice(24, n, p=hour_w / hour_w.sum())
    sec = rng.integers(0, 3600, n)
    t = days[d] + pd.to_timedelta(h, unit="h") + pd.to_timedelta(sec, unit="s")
    return pd.DatetimeIndex(np.sort(t.to_numpy()))


def _office() -> np.ndarray:
    return np.array([0.05] * 7 + [0.6, 1.0, 1.2, 1.2, 1.0, 0.7, 1.0, 1.1, 1.0, 0.8, 0.5] + [0.15] * 6)


def make_extra(rng: np.random.Generator, orders: pd.DataFrame, customers: pd.DataFrame,
               devices: list[str], start: pd.Timestamp, end: pd.Timestamp) -> dict[str, pd.DataFrame]:
    out: dict[str, pd.DataFrame] = {}
    weekdays = np.array([1, 1, 1, 1, 1, 0.15, 0.05])
    everyday = np.ones(7)

    # --- shop.sales.returns: a share of orders comes back a few days later
    ret = orders.sample(frac=0.045, random_state=int(rng.integers(1 << 31))).copy()
    ret["returned_at"] = ret["order_ts"] + pd.to_timedelta(rng.gamma(2.0, 2.5, len(ret)) * 86400 + 3600, unit="s")
    ret = ret[ret["returned_at"] < end].sort_values("returned_at")
    n = len(ret)
    out["returns"] = pd.DataFrame({
        "return_id": np.arange(1, n + 1),
        "order_id": ret["order_id"].to_numpy(),
        "returned_at": ret["returned_at"].to_numpy(),
        "reason": rng.choice(["wrong_size", "damaged", "not_as_described", "changed_mind", "late_delivery"], n, p=[0.34, 0.14, 0.18, 0.26, 0.08]),
        "refund_amount": np.round(ret["amount"].abs().to_numpy() * rng.uniform(0.55, 1.0, n), 2),
        "restocked": rng.random(n) < 0.72,
        "channel": rng.choice(["web", "app", "store"], n, p=[0.55, 0.3, 0.15]),
    })

    # --- shop.catalog.products: 420 products, each re-saved a few times (a slowly changing dimension)
    n_prod = 420
    cats = rng.choice(["apparel", "shoes", "home", "toys", "garden", "electronics"], n_prod, p=[0.3, 0.15, 0.2, 0.1, 0.1, 0.15])
    base_price = np.round(np.exp(rng.normal(3.3, 0.7, n_prod)), 2)
    saves = rng.poisson(4, n_prod) + 1
    pid = np.repeat(np.arange(1, n_prod + 1), saves)
    t = _times(rng, len(pid), start, end, _office(), weekdays)
    rng.shuffle(pid)
    k = len(pid)
    drift = np.exp(rng.normal(0, 0.04, k))
    out["products"] = pd.DataFrame({
        "product_id": pid,
        "updated_at": t,
        "category": cats[pid - 1],
        "list_price": np.round(base_price[pid - 1] * drift, 2),
        "weight_kg": np.round(np.exp(rng.normal(-0.3, 0.9, n_prod))[pid - 1], 3),
        "active": rng.random(k) < 0.93,
        "supplier": rng.choice([f"sup-{i:02d}" for i in range(1, 9)], k),
    })

    # --- shop.catalog.price_changes: analysts on weekdays, a bot every night, a promo round before Black Friday
    n_pc = 6_500
    by = rng.choice(["pricing_bot", "analyst", "import"], n_pc, p=[0.6, 0.3, 0.1])
    t_bot = _times(rng, int((by == "pricing_bot").sum()), start, end, np.r_[np.zeros(2), [1.0, 1.0], np.zeros(20)], everyday)
    t_an = _times(rng, int((by == "analyst").sum()), start, end, _office(), weekdays)
    t_im = _times(rng, int((by == "import").sum()), start, end, np.r_[np.zeros(6), [1.0], np.zeros(17)], np.array([1, 0, 0, 0, 0, 0, 0.0]))
    pc = pd.DataFrame({
        "changed_at": np.r_[t_bot.to_numpy(), t_an.to_numpy(), t_im.to_numpy()],
        "changed_by": np.r_[["pricing_bot"] * len(t_bot), ["analyst"] * len(t_an), ["import"] * len(t_im)],
    })
    bf = pd.Timestamp("2026-11-27")
    promo_t = _times(rng, 900, bf - pd.Timedelta(days=5), bf, _office(), everyday)
    pc = pd.concat([pc, pd.DataFrame({"changed_at": promo_t, "changed_by": "analyst"})]).sort_values("changed_at", ignore_index=True)
    m = len(pc)
    prod = rng.integers(1, n_prod + 1, m)
    old = base_price[prod - 1] * np.exp(rng.normal(0, 0.05, m))
    is_promo = pc["changed_at"].between(bf - pd.Timedelta(days=5), bf).to_numpy() & (rng.random(m) < 0.8)
    pct = np.where(is_promo, -rng.choice([10, 15, 20, 25, 30], m), np.round(rng.normal(0, 4, m), 1))
    out["price_changes"] = pd.DataFrame({
        "change_id": np.arange(1, m + 1),
        "changed_at": pc["changed_at"].to_numpy(),
        "product_id": prod,
        "old_price": np.round(old, 2),
        "new_price": np.round(old * (1 + pct / 100), 2),
        "change_pct": pct.astype(float),
        "reason": np.where(is_promo, "promo", rng.choice(["cost", "competitor", "correction", "promo"], m, p=[0.4, 0.35, 0.15, 0.1])),
        "changed_by": pc["changed_by"].to_numpy(),
    })

    # --- plant.telemetry.machine_events: three shifts, starts/stops at the shift changes
    n_ev = 42_000
    shift_h = np.ones(24) * 0.6
    shift_h[[6, 14, 22]] = 4.0
    t = _times(rng, n_ev, start, end, shift_h, np.array([1, 1, 1, 1, 1, 0.5, 0.3]))
    hour = t.hour.to_numpy()
    at_change = np.isin(hour, [6, 14, 22])
    et = np.where(at_change, rng.choice(["start", "stop"], n_ev), rng.choice(["warning", "error", "calibration", "start", "stop"], n_ev, p=[0.45, 0.1, 0.15, 0.15, 0.15]))
    sev = np.select([et == "error", et == "warning"], [rng.integers(3, 6, n_ev), rng.integers(2, 4, n_ev)], 1)
    out["machine_events"] = pd.DataFrame({
        "event_id": np.arange(1, n_ev + 1),
        "event_ts": t,
        "device_id": rng.choice(devices, n_ev),
        "event_type": et,
        "severity": sev.astype(float),
        "duration_s": np.round(np.exp(rng.normal(np.where(et == "calibration", 6.5, 3.5), 0.8)), 1),
        "shift": np.select([(hour >= 6) & (hour < 14), (hour >= 14) & (hour < 22)], ["early", "late"], "night"),
    })

    # --- plant.maintenance.work_orders: opened in office hours, a few urgent ones at night
    n_wo = 3_200
    t = _times(rng, n_wo, start, end, _office() + 0.08, np.array([1, 1, 1, 1, 0.8, 0.1, 0.05]))
    prio = rng.choice(["low", "medium", "high", "urgent"], n_wo, p=[0.35, 0.4, 0.2, 0.05])
    est = np.exp(rng.normal(np.select([prio == "urgent", prio == "high"], [1.6, 1.2], 0.8), 0.6))
    age_days = (end - t).days.to_numpy()
    status = np.where(age_days > 21, rng.choice(["done", "cancelled"], n_wo, p=[0.92, 0.08]),
                      rng.choice(["open", "in_progress", "done"], n_wo, p=[0.35, 0.35, 0.3]))
    out["work_orders"] = pd.DataFrame({
        "work_order_id": np.arange(1, n_wo + 1),
        "opened_at": t,
        "device_id": rng.choice(devices, n_wo),
        "priority": prio,
        "est_hours": np.round(est, 2),
        "cost_eur": np.round(est * rng.uniform(70, 110, n_wo) + rng.gamma(1.2, 60, n_wo), 2),
        "status": status,
        "technician": rng.choice(["ana", "ben", "chen", "dora", "emil", "fatma"], n_wo),
    })

    # --- finance.ledger.invoices: business hours on weekdays, plus a month-end batch run
    comp = orders[orders["status"] == "COMPLETED"]
    inv = comp.sample(n=min(64_000, len(comp)), random_state=int(rng.integers(1 << 31))).sort_values("order_ts")
    n_inv = len(inv)
    issued = inv["order_ts"] + pd.to_timedelta(rng.gamma(1.5, 0.6, n_inv) * 86400, unit="s")
    month_end = issued.dt.is_month_end.to_numpy() | (rng.random(n_inv) < 0.02)
    issued = issued.where(~month_end, issued.dt.normalize() + pd.Timedelta(hours=23, minutes=30))
    inv = inv.assign(issued_at=issued.to_numpy())
    inv = inv[inv["issued_at"] < end].sort_values("issued_at")
    n_inv = len(inv)
    ctry = inv["country"].astype(str).str.strip().str.upper().str[:2].where(lambda s: s.isin(list(VAT)), "DE").to_numpy()
    cur = np.array([CURRENCY.get(c, "EUR") for c in ctry])
    net = np.round(inv["amount"].abs().to_numpy() * np.array([FX[c] for c in cur]), 2)
    due = rng.choice([14, 30, 60], n_inv, p=[0.5, 0.4, 0.1])
    issued_at = inv["issued_at"].to_numpy()
    pay_delay = rng.gamma(2.0, due / 2.2) + rng.normal(0, 2, n_inv)
    paid_at = issued_at + pd.to_timedelta(np.clip(pay_delay, 0.2, None) * 86400, unit="s").to_numpy()
    paid = (paid_at < np.datetime64(end)) & (rng.random(n_inv) < 0.97)
    out["invoices"] = pd.DataFrame({
        "invoice_id": np.arange(1, n_inv + 1),
        "issued_at": issued_at,
        "customer_id": inv["customer_id"].to_numpy(),
        "country": ctry,
        "currency": cur,
        "net_amount": net,
        "vat_rate": np.array([VAT[c] for c in ctry]),
        "due_days": due.astype(float),
        "paid": paid,
    })

    # --- finance.ledger.payments: SEPA batches at 10:00 and 15:00 on weekdays, cards any time
    pi = np.flatnonzero(paid)
    method = rng.choice(["sepa", "card", "paypal", "invoice"], len(pi), p=[0.45, 0.3, 0.15, 0.1])
    t = pd.DatetimeIndex(paid_at[pi])
    batch = method == "sepa"
    day = t.normalize()
    wd = day.day_of_week.to_numpy()
    shift_days = np.where(wd == 5, 2, np.where(wd == 6, 1, 0))
    slot = np.where(t.hour.to_numpy() < 12, 10, 15)
    t_batch = day + pd.to_timedelta(shift_days, unit="D") + pd.to_timedelta(slot, unit="h") + pd.to_timedelta(rng.integers(0, 300, len(pi)), unit="s")
    t = pd.DatetimeIndex(np.where(batch, t_batch.to_numpy(), t.to_numpy()))
    keep = t < end
    order = np.argsort(t[keep].to_numpy(), kind="stable")
    pi, method, t = pi[keep][order], method[keep][order], t[keep][order]
    amt = net[pi] * (1 + np.array([VAT[c] for c in ctry[pi]]))
    out["payments"] = pd.DataFrame({
        "payment_id": np.arange(1, len(pi) + 1),
        "paid_at": t,
        "invoice_id": pi + 1,
        "method": method,
        "amount": np.round(amt, 2),
        "currency": cur[pi],
        "days_late": np.round(np.clip((t.to_numpy() - issued_at[pi]) / np.timedelta64(1, "D") - due[pi], 0, None), 1),
    })
    # whole seconds, microsecond storage: like a typical warehouse export
    for name, df in out.items():
        x = META[name]["x"]
        df[x] = pd.to_datetime(df[x]).dt.floor("s").astype("datetime64[us]")
    return out
