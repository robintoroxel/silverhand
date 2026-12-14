"""atelier: a small craft workshop's members, courses, bookings and payments. Very small (about 12k rows).

At 8 to 20 rows a day, row counts are too noisy for most count findings to fire. What stands out instead
breaks a rule the values otherwise keep without exception: a key that is unique until it isn't, an end before
its start, two prices for one course in the same week, amounts that are suddenly whole euros, names cut at
one length, a date written another way, payments for bookings that do not exist.

Rhythms are drawn on the Lisbon wall clock and stored in UTC.
"""

from __future__ import annotations

import unicodedata
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, frac_hour, hour_curve, in_window, poisson_times, to_utc, window, write_dataset

TZ = "Europe/Lisbon"
START = pd.Timestamp("2026-03-02 00:00")  # local
END = pd.Timestamp("2026-12-01 00:00")
CLOSED = (pd.Timestamp("2026-08-03"), pd.Timestamp("2026-08-17"))  # summer closure: no bookings taken
PRICE_UP = pd.Timestamp("2026-09-01 00:00")  # every course 8 % dearer
APP_LAUNCH = pd.Timestamp("2026-10-05 00:00")

FIRST = ["Ana", "Joao", "Maria", "Pedro", "Ines", "Tiago", "Sofia", "Rui", "Beatriz", "Miguel", "Carolina", "Duarte",
         "Leonor", "Goncalo", "Mariana", "Francisco", "Rita", "Tomas", "Catarina", "Diogo", "Marta", "Andre", "Helena",
         "Nuno", "Clara", "Vasco", "Teresa", "Bruno", "Joana", "Filipe"]
LAST = ["Silva", "Santos", "Ferreira", "Pereira", "Oliveira", "Costa", "Rodrigues", "Martins", "Sousa", "Fernandes",
        "Goncalves", "Gomes", "Lopes", "Marques", "Alves", "Almeida", "Ribeiro", "Pinto", "Carvalho", "Teixeira",
        "Moreira", "Correia", "Mendes", "Nunes", "Soares", "Vieira", "Monteiro", "Cardoso", "Rocha", "Cunha"]
DOMAINS = ["mail.pt", "correio.pt", "inbox.com", "webmail.eu", "post.net"]
CITIES = ["Lisboa", "Porto", "Braga", "Coimbra", "Faro", "Aveiro", "Setubal", "Evora"]
CITY_W = [0.42, 0.2, 0.08, 0.08, 0.06, 0.06, 0.06, 0.04]
CATEGORIES = ["ceramics", "woodwork", "textiles", "printmaking", "jewellery"]
PRICES = [24.5, 27.9, 29.75, 32.5, 34.9, 36.25, 38.75, 42.5, 45.9, 47.25, 49.5, 54.9, 57.75, 59.9, 64.5, 69.9, 74.5, 79.9, 89.9]

LOCATION = {"members": ("studio", "crm"), "courses": ("studio", "crm"), "bookings": ("studio", "sales"), "payments": ("studio", "sales")}
META = {
    "members": {"x": "updated_at", "key": ["member_id", "updated_at"], "ids": ["member_id"], "log": []},
    "courses": {"x": "updated_at", "key": ["course_id", "updated_at"], "ids": ["course_id"], "log": ["price"]},
    "bookings": {"x": "booked_at", "key": ["booking_id"], "ids": ["booking_id", "member_id", "course_id"], "log": ["price"]},
    "payments": {"x": "paid_at", "key": ["payment_id"], "ids": ["payment_id", "booking_id"], "log": ["amount"]},
}
INFO = {
    "title": "Atelier",
    "description": "A small craft workshop: members, 40 courses, bookings and payments, 8 to 20 rows a day. Too few rows "
                   "for row counts to say much; the faults break rules the values otherwise always keep.",
    "dominant": ["key reuse", "column order", "rules", "references", "digits", "pile-up", "format shape"],
    "span": "9 months",
}


def _ascii(s: str) -> str:
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()


def _rate(per_day: float, peaks: list[tuple[float, float, float]], floor: float, dow_w: list[float], step_min: int = 5):
    """Expected events per step: per_day on an average weekday, shaped by the hour curve and the weekday weights."""
    h = np.arange(0, 24, step_min / 60)
    norm = hour_curve(h, peaks, floor).sum()

    def rate(t: pd.DatetimeIndex) -> np.ndarray:
        r = per_day * hour_curve(frac_hour(t), peaks, floor) / norm * np.asarray(dow_w)[t.day_of_week.to_numpy()]
        return r * (1 + 0.2 * (t - START).days.to_numpy() / 274)  # the studio grows

    return rate


def _L(s: str | pd.Timestamp) -> pd.Timestamp:
    """A Lisbon wall-clock time as UTC (naive)."""
    return pd.Timestamp(to_utc(pd.DatetimeIndex([pd.Timestamp(s)]), TZ)[0])


def make_members(rng: np.random.Generator) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Member profiles (fixed) and the CDC rows: one at signup, then profile updates (~6 a day)."""
    n = 600
    first, last = rng.choice(FIRST, n), rng.choice(LAST, n)
    two = rng.random(n) < 0.35
    last2 = rng.choice(LAST, n)
    name = np.where(two, np.char.add(np.char.add(np.char.add(first.astype(str), " "), last2.astype(str)), np.char.add(" ", last.astype(str))),
                    np.char.add(np.char.add(first.astype(str), " "), last.astype(str)))
    email = [f"{_ascii(f).lower()}.{_ascii(l_).lower()}{'' if rng.random() < 0.5 else int(rng.integers(1, 99))}@{rng.choice(DOMAINS)}"
             for f, l_ in zip(first, last)]
    born = pd.Timestamp("1950-01-01") + pd.to_timedelta(rng.integers(0, 365 * 55, n), unit="D")
    # 200 founding members sign up in the first two weeks, the rest over the months after
    early = START + pd.Timedelta(hours=9) + pd.to_timedelta(rng.uniform(0, 14 * 86400, 200), unit="s")
    later = START + pd.to_timedelta(rng.uniform(14 * 86400, (END - START).days * 86400 - 20 * 86400, n - 200), unit="s")
    joined = np.sort(np.concatenate([early.to_numpy(), later.to_numpy()]))
    prof = pd.DataFrame({"member_id": np.arange(1, n + 1), "joined": joined, "name": name, "email": email,
                         "city": rng.choice(CITIES, n, p=CITY_W), "birth_date": born.strftime("%Y-%m-%d"),
                         "plan": rng.choice(["basic", "plus", "studio"], n, p=[0.6, 0.3, 0.1])})
    upd = poisson_times(rng, START + pd.Timedelta(days=1), END, _rate(6, [(11, 2.5, 1.0), (19, 2.5, 1.2)], 0.05, [1, 1, 1, 1, 1, 0.8, 0.6]), unit_ms=1000)
    n_joined = np.searchsorted(joined, upd.to_numpy())
    ok = n_joined > 0
    upd, n_joined = upd[ok], n_joined[ok]
    who = (rng.random(len(upd)) * n_joined).astype(int)
    rows = pd.concat([
        prof.assign(updated_at=prof["joined"]),
        prof.iloc[who].assign(updated_at=upd.to_numpy()),
    ], ignore_index=True)
    switch = rng.random(len(rows)) < 0.08  # a plan change now and then
    rows.loc[switch, "plan"] = rng.choice(["basic", "plus", "studio"], int(switch.sum()))
    rows["updated_at"] = to_utc(pd.DatetimeIndex(rows["updated_at"]).floor("s"), TZ)
    rows = rows.sort_values("updated_at", kind="stable").reset_index(drop=True)
    cols = ["member_id", "updated_at", "name", "email", "city", "birth_date", "plan"]
    return prof, rows[cols]


def make_courses(rng: np.random.Generator) -> tuple[pd.DataFrame, pd.DataFrame]:
    """40 courses, and their rows: created on day one, edited now and then, all re-saved for the price increase."""
    n = 40
    cat = rng.choice(CATEGORIES, n)
    level = rng.choice(["I", "II", "open studio", "weekend"], n, p=[0.4, 0.25, 0.2, 0.15])
    price = rng.choice(PRICES, n)
    whole = rng.random(n) < 0.1
    price[whole] = np.round(price[whole], 0)
    c = pd.DataFrame({"course_id": np.arange(101, 101 + n), "title": [f"{a.capitalize()} {b}" for a, b in zip(cat, level)],
                      "category": cat, "price": price, "duration_min": rng.choice([90, 120, 180], n, p=[0.4, 0.4, 0.2]),
                      "capacity": rng.choice([6, 8, 10, 12], n), "slot": rng.choice([10.0, 14.0, 18.5], n),
                      "popularity": rng.gamma(2.0, 1.0, n)})
    c["new_price"] = np.round(c["price"] * 1.08 * 4) / 4 - 0.1 * (rng.random(n) < 0.6)  # mostly .x0, .x5 cents
    c["new_price"] = np.round(c["new_price"], 2)
    created = START + pd.Timedelta(hours=8) + pd.to_timedelta(rng.integers(0, 3600, n), unit="s")
    rows = [c.assign(updated_at=created)]
    edits = poisson_times(rng, START + pd.Timedelta(days=2), END, _rate(0.25, [(15, 3, 1.0)], 0.0, [1, 1, 1, 1, 1, 0, 0]), unit_ms=1000)
    e = c.iloc[rng.integers(0, n, len(edits))].assign(updated_at=edits.to_numpy())
    e["capacity"] = rng.choice([6, 8, 10, 12], len(e))
    e.loc[e["updated_at"] >= PRICE_UP, "price"] = e.loc[e["updated_at"] >= PRICE_UP, "new_price"]
    rows.append(e)
    up = c.assign(price=c["new_price"], updated_at=PRICE_UP + pd.Timedelta(hours=7) + pd.to_timedelta(rng.integers(0, 600, n), unit="s"))
    rows.append(up)
    out = pd.concat(rows, ignore_index=True)
    out["updated_at"] = to_utc(pd.DatetimeIndex(out["updated_at"]), TZ)
    out = out.sort_values("updated_at", kind="stable").reset_index(drop=True)
    return c, out[["course_id", "updated_at", "title", "category", "price", "duration_min", "capacity"]]


def make_bookings(rng: np.random.Generator, prof: pd.DataFrame, courses: pd.DataFrame) -> pd.DataFrame:
    t = poisson_times(rng, START + pd.Timedelta(days=1), END, _rate(19, [(12.5, 2.5, 1.0), (20, 2.0, 1.3)], 0.08, [1, 1, 1, 1, 1.1, 0.8, 0.6]), unit_ms=1000)
    t = t[~in_window(t, *CLOSED)]
    n = len(t)
    joined = prof["joined"].to_numpy()
    n_joined = np.maximum(np.searchsorted(joined, t.to_numpy()), 1)
    member = (rng.random(n) * n_joined).astype(int)
    p = courses["popularity"].to_numpy()
    ci = rng.choice(len(courses), n, p=p / p.sum())
    days = (t - APP_LAUNCH).days.to_numpy()
    p_app = np.clip(days / 21, 0, 1) * 0.3 * (days >= 0)
    channel = np.where(rng.random(n) < p_app, "app", rng.choice(["web", "phone", "walk-in"], n, p=[0.6, 0.3, 0.1]))
    own = rng.random(n) < 0.85
    other = np.char.add(np.char.add(rng.choice(FIRST, n).astype(str), " "), rng.choice(LAST, n).astype(str))
    attendee = np.where(own, prof["name"].to_numpy()[member], other)
    price = np.where(t >= PRICE_UP, courses["new_price"].to_numpy()[ci], courses["price"].to_numpy()[ci])
    lead = np.maximum(1, np.round(rng.gamma(2.0, 4.0, n))).astype(int)
    start_local = t.normalize() + pd.to_timedelta(lead, unit="D") + pd.to_timedelta(courses["slot"].to_numpy()[ci], unit="h")
    end_local = start_local + pd.to_timedelta(courses["duration_min"].to_numpy()[ci], unit="m")
    return pd.DataFrame({
        "booking_id": np.arange(1, n + 1, dtype="int64"),
        "booked_at": to_utc(t, TZ),
        "member_id": prof["member_id"].to_numpy()[member].astype("int64"),
        "course_id": courses["course_id"].to_numpy()[ci].astype("int64"),
        "attendee": attendee,
        "seats": rng.choice([1, 2, 3], n, p=[0.8, 0.15, 0.05]).astype("int64"),
        "channel": channel,
        "price": price,
        "session_start": to_utc(start_local, TZ),
        "session_end": to_utc(end_local, TZ),
        "status": rng.choice(["booked", "cancelled", "no-show"], n, p=[0.9, 0.07, 0.03]),
    })


def make_payments(rng: np.random.Generator, b: pd.DataFrame) -> pd.DataFrame:
    paying = b[b["status"] != "cancelled"]
    n = len(paying)
    booked = pd.DatetimeIndex(paying["booked_at"])
    ch = paying["channel"].to_numpy()
    delay = np.where(np.isin(ch, ["web", "app"]), rng.uniform(30, 900, n),
                     np.where(ch == "phone", rng.gamma(1.5, 0.8, n) * 86400, 0))
    paid = booked + pd.to_timedelta(delay, unit="s")
    walk = ch == "walk-in"
    paid = pd.DatetimeIndex(np.where(walk, paying["session_start"].to_numpy(), paid.to_numpy())).floor("s")
    seats = paying["seats"].to_numpy()
    amount = np.round(paying["price"].to_numpy() * seats * np.where(seats == 3, 0.9, 1.0), 2)
    method = np.where(np.isin(ch, ["web", "app"]), rng.choice(["card", "mbway"], n, p=[0.6, 0.4]),
                      np.where(ch == "phone", rng.choice(["transfer", "card"], n), rng.choice(["cash", "card"], n, p=[0.55, 0.45])))
    p = pd.DataFrame({"paid_at": paid, "booking_id": paying["booking_id"].to_numpy(), "amount": amount, "method": method})
    p = p[p["paid_at"] < to_utc(pd.DatetimeIndex([END]), TZ)[0]].sort_values("paid_at", kind="stable").reset_index(drop=True)
    p.insert(0, "payment_id", np.arange(50_001, 50_001 + len(p), dtype="int64"))
    p["paid_at"] = p["paid_at"].astype("datetime64[us]")
    return p


def generate(out: Path, seed: int = 11, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    prof, members = make_members(rng)
    course_info, courses = make_courses(rng)
    bookings = make_bookings(rng, prof, course_info)
    payments = make_payments(rng, bookings)
    truth = Truth()
    m, b, p = members.copy(), bookings.copy(), payments.copy()
    local = lambda df, col: pd.DatetimeIndex(df[col]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)  # noqa: E731

    # ---- bookings ----------------------------------------------------------
    # a reinstall restarts the booking number at 1: new bookings reuse the numbers of old ones
    a = pd.Timestamp("2026-10-12 08:00")
    hit = np.asarray(local(b, "booked_at") >= a)
    new_id = np.arange(1, hit.sum() + 1)
    remap = dict(zip(b.loc[hit, "booking_id"], new_id))
    b.loc[hit, "booking_id"] = new_id
    p["booking_id"] = p["booking_id"].map(lambda x: remap.get(x, x)).astype("int64")
    truth.add("S01", "key_reuse", "bookings", ["booking_id"], {"time": window("booked_at", _L(a), None)},
              "the booking system is reinstalled on Mon 12 Oct: booking_id restarts at 1, so every new booking reuses the "
              "number of an old one (payments follow the new numbers)",
              {"kind": "flag", "params": {"flag": "reused_booking_id"}}, ["key reuse"], "booking_id", hit.sum())
    truth.add("S10", "key_reuse", "payments", ["booking_id"], {"time": window("paid_at", _L(a), None)},
              "the same reinstall seen from the payments: one payment per booking until now, and the new booking numbers "
              "are the old ones", None, ["key reuse"], "booking_id", int(p["booking_id"].isin(new_id).sum()))

    a, z = pd.Timestamp("2026-06-08"), pd.Timestamp("2026-06-20")
    hit = in_window(local(b, "booked_at"), a, z) & (b["channel"] == "phone").to_numpy()
    b.loc[hit, ["session_start", "session_end"]] = b.loc[hit, ["session_end", "session_start"]].to_numpy()
    truth.add("S02", "swapped_columns", "bookings", ["session_start", "session_end"],
              {"time": window("booked_at", _L(a), _L(z)), "where": [{"column": "channel", "op": "in", "values": ["phone"]}]},
              "the phone-booking import swaps session_start and session_end for two weeks: every session ends before it starts",
              {"kind": "quarantine", "params": {}}, ["column order"], None, hit.sum())

    a, z = PRICE_UP, pd.Timestamp("2026-09-22")
    hit = in_window(local(b, "booked_at"), a, z) & (b["channel"] == "phone").to_numpy()
    old = course_info.set_index("course_id")["price"]
    b.loc[hit, "price"] = b.loc[hit, "course_id"].map(old).to_numpy()
    truth.add("S03", "stale_lookup", "bookings", ["price"],
              {"time": window("booked_at", _L(a), _L(z)), "where": [{"column": "channel", "op": "in", "values": ["phone"]}]},
              "phone bookings keep the old price list for three weeks after the price increase: the same course has two "
              "prices in the same week",
              {"kind": "flag", "params": {"flag": "stale_price_list"}}, ["rules"], "price", hit.sum())

    a, z = pd.Timestamp("2026-05-11"), pd.Timestamp("2026-06-01")
    hit = in_window(local(b, "booked_at"), a, z)
    b.loc[hit, "attendee"] = b.loc[hit, "attendee"].str.slice(0, 12)
    truth.add("S05", "truncation", "bookings", ["attendee"], {"time": window("booked_at", _L(a), _L(z))},
              "a database migration shortens the attendee column to 12 characters for three weeks: longer names are cut",
              None, ["pile-up"], "attendee", int((b.loc[hit, "attendee"] != bookings.loc[hit, "attendee"]).sum()))

    # ---- payments ----------------------------------------------------------
    a, z = pd.Timestamp("2026-04-13"), pd.Timestamp("2026-05-04")
    hit = in_window(local(p, "paid_at"), a, z)
    p.loc[hit, "amount"] = np.round(p.loc[hit, "amount"], 0)
    truth.add("S04", "rounding", "payments", ["amount"], {"time": window("paid_at", _L(a), _L(z))},
              "a temporary bookkeeper keys every amount in whole euros for three weeks",
              None, ["digits"], "amount", hit.sum())

    a, z = pd.Timestamp("2026-08-17"), pd.Timestamp("2026-08-29")
    hit = in_window(local(p, "paid_at"), a, z) & (rng.random(len(p)) < 0.4)
    p.loc[hit, "booking_id"] = p.loc[hit, "booking_id"] + 900_000
    truth.add("S07", "orphan_keys", "payments", ["booking_id"],
              {"time": window("paid_at", _L(a), _L(z)), "value": {"column": "booking_id", "lo": 900_000, "hi": None}},
              "after the summer closure the old till books 40 % of payments against its own booking numbers (900000 + n), "
              "which match no booking",
              {"kind": "quarantine", "params": {}}, ["references"], "booking_id", hit.sum())

    a, z = pd.Timestamp("2026-11-09"), pd.Timestamp("2026-11-10")
    hit = in_window(local(p, "paid_at"), a, z)
    p = pd.concat([p, p.loc[hit]], ignore_index=True).sort_values("paid_at", kind="stable").reset_index(drop=True)
    truth.add("S08", "duplicate_burst", "payments", ["payment_id"], {"time": window("paid_at", _L(a), _L(z))},
              "the card terminal's Monday export is imported twice",
              {"kind": "dedupe", "params": {"keys": ["payment_id"]}}, ["duplicates"], None, hit.sum())

    # ---- members -----------------------------------------------------------
    a, z = pd.Timestamp("2026-07-06"), pd.Timestamp("2026-07-15")
    hit = in_window(local(m, "updated_at"), a, z)
    m.loc[hit, "birth_date"] = pd.to_datetime(m.loc[hit, "birth_date"]).dt.strftime("%d.%m.%Y")
    truth.add("S06", "format_switch", "members", ["birth_date"], {"time": window("updated_at", _L(a), _L(z))},
              "a new profile form writes birth_date as DD.MM.YYYY instead of YYYY-MM-DD for nine days, until it is rolled back",
              {"kind": "flag", "params": {"flag": "birth_date_format"}}, ["format shape"], "birth_date", hit.sum())

    a, z = pd.Timestamp("2026-10-19"), pd.Timestamp("2026-10-31")
    hit = in_window(local(m, "updated_at"), a, z) & (rng.random(len(m)) < 0.7)
    variants = {"Lisboa": ["LISBOA", "lisboa", "Lisboa "], "Porto": ["porto", "Porto ", "PORTO"], "Braga": ["braga"],
                "Coimbra": ["COIMBRA"], "Faro": ["faro "], "Aveiro": ["aveiro"], "Setubal": ["SETUBAL"], "Evora": ["evora"]}
    m.loc[hit, "city"] = [rng.choice(variants[c]) for c in m.loc[hit, "city"]]
    truth.add("S09", "category_garbage", "members", ["city"], {"time": window("updated_at", _L(a), _L(z))},
              "a member app release stops normalising city: 'LISBOA', 'porto', 'Porto ' …",
              {"kind": "map_values", "params": {"column": "city", "mapping": {v: k for k, vs in variants.items() for v in vs}}},
              ["format shape", "new values"], "city", hit.sum())

    # ---- decoys ------------------------------------------------------------
    for tab, x in (("bookings", "booked_at"), ("payments", "paid_at")):
        truth.decoy(f"D0{1 if tab == 'bookings' else 4}", tab, [x], {"time": window(x, _L(CLOSED[0]), _L(CLOSED[1]))},
                    "summer closure: the studio takes no bookings for two weeks in August (a real gap)")
    truth.decoy("D02", "bookings", ["price"], {"time": window("booked_at", _L(PRICE_UP), _L(PRICE_UP + pd.Timedelta(days=7)))},
                "every course 8 % dearer from 1 September: price changes once, cleanly, for every channel but one (S03)")
    truth.decoy("D05", "courses", ["updated_at", "price"], {"time": window("updated_at", _L(PRICE_UP), _L(PRICE_UP + pd.Timedelta(days=1)))},
                "the price increase re-saves all 40 courses at once")
    truth.decoy("D06", "members", ["updated_at"], {"time": window("updated_at", _L(START), _L(START + pd.Timedelta(days=14)))},
                "200 founding members sign up in the first two weeks")
    truth.decoy("D03", "bookings", ["channel"], {"time": window("booked_at", _L(APP_LAUNCH), _L(APP_LAUNCH + pd.Timedelta(days=28)))},
                "the booking app launches on 5 October: a new channel value that grows to 30 %")

    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"members": (m, members), "courses": (courses, courses), "bookings": (b, bookings),
                                      "payments": (p, payments)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=_L(START), end=_L(END))
