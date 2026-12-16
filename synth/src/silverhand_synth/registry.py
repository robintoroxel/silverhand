"""registry: suppliers and contracts kept by hand and uploaded as Excel files. Small (about 25k rows).

People type these rows. They arrive in batches (one upload is one file, a few dozen rows within a second),
and their faults are the faults of spreadsheets: dates read with the wrong locale (day and month swapped,
or no date at all where the day is above 12), dates as Excel serial numbers, empty cells that become
1899-12-30 (day 0 of Excel's calendar), amounts pasted in thousands, dates known only to
the month, a file uploaded twice, and an upload without an upload time.

Rhythms follow the Berlin office clock and are stored in UTC.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import Truth, span_of, to_utc, window, write_dataset

TZ = "Europe/Berlin"
START = pd.Timestamp("2026-01-05 00:00")  # local
END = pd.Timestamp("2026-12-01 00:00")
GO_LIVE = pd.Timestamp("2026-01-05 07:30")  # the supplier list is imported from the old system
EXCEL_EPOCH = pd.Timestamp("1899-12-30")
OWNERS = ["k.weber", "m.koch", "s.yilmaz", "j.berg", "a.novak", "l.fischer"]
NEW_OWNER = ("t.nguyen", pd.Timestamp("2026-10-01"))
QUARTER_ENDS = ["2026-03-31", "2026-06-30", "2026-09-30"]
COUNTRIES = ["DE", "AT", "CH", "NL", "FR", "PL", "IT", "CZ"]
COUNTRY_W = [0.55, 0.12, 0.08, 0.07, 0.06, 0.05, 0.04, 0.03]
CATEGORIES = ["logistics", "it services", "facility", "raw material", "packaging", "consulting", "marketing"]
WORDS = ["Nord", "Alpen", "Rhein", "Delta", "Prima", "Contor", "Elbe", "Werk", "Hansa", "Union", "Tech", "Pack", "Log", "Bau"]
FORMS = ["GmbH", "AG", "GmbH & Co. KG", "B.V.", "S.A.", "s.r.o.", "Sp. z o.o.", "KG"]

LOCATION = {"suppliers": ("procurement", "master_data"), "contracts": ("procurement", "contracts")}
META = {
    "suppliers": {"x": "updated_at", "key": ["supplier_id", "updated_at"], "ids": ["supplier_id"], "log": []},
    "contracts": {"x": "uploaded_at", "key": ["contract_id"], "ids": ["contract_id", "supplier_id", "upload_file"], "log": ["amount"]},
}
INFO = {
    "title": "Registry",
    "description": "Suppliers and their contracts, kept by hand by six buyers and uploaded as Excel files. The faults are "
                   "spreadsheet faults: day and month swapped, Excel serial numbers and Excel's day 0 (1899-12-30) as dates, "
                   "amounts in thousand euros, dates known only to the month, a file uploaded twice, "
                   "rows without an upload time.",
    "dominant": ["format shape", "pile-up", "null share", "extreme values", "key reuse"],
    "span": "11 months",
}


def _L(s: str | pd.Timestamp) -> pd.Timestamp:
    return pd.Timestamp(to_utc(pd.DatetimeIndex([pd.Timestamp(s)]), TZ)[0])


def make_suppliers(rng: np.random.Generator, n: int = 500) -> tuple[pd.DataFrame, pd.DataFrame]:
    """The supplier list (fixed) and its CDC rows: everything at go-live, then edits during office hours."""
    name = [f"{rng.choice(WORDS)}{rng.choice(WORDS).lower()} {rng.choice(FORMS)}" for _ in range(n)]
    country = rng.choice(COUNTRIES, n, p=COUNTRY_W)
    vat = [f"{c}{rng.integers(10**8, 10**9)}" for c in country]
    sup = pd.DataFrame({"supplier_id": np.arange(2001, 2001 + n, dtype="int64"), "name": name, "country": country, "vat_id": vat,
                        "category": rng.choice(CATEGORIES, n), "payment_terms_days": rng.choice([14, 30, 60], n, p=[0.3, 0.55, 0.15]).astype("int64")})
    t0 = GO_LIVE + pd.to_timedelta(np.sort(rng.integers(0, 120_000, n)), unit="ms")
    days = pd.bdate_range(START + pd.Timedelta(days=1), END - pd.Timedelta(days=1))
    k = rng.poisson(7, len(days))
    t = pd.DatetimeIndex(np.repeat(days.to_numpy(), k)) + pd.to_timedelta(rng.uniform(8 * 3600, 17.5 * 3600, int(k.sum())), unit="s")
    who = rng.integers(0, n, len(t))
    edits = sup.iloc[who].copy()
    change = rng.random(len(edits))
    edits.loc[change < 0.4, "payment_terms_days"] = rng.choice([14, 30, 60], int((change < 0.4).sum()))
    edits.loc[change > 0.9, "category"] = rng.choice(CATEGORIES, int((change > 0.9).sum()))
    rows = pd.concat([sup.assign(updated_at=t0), edits.assign(updated_at=t.floor("s"))], ignore_index=True)
    rows["updated_at"] = to_utc(pd.DatetimeIndex(rows["updated_at"]), TZ)
    rows = rows.sort_values("updated_at", kind="stable").reset_index(drop=True)
    return sup, rows[["supplier_id", "updated_at", "name", "country", "vat_id", "category", "payment_terms_days"]]


def make_contracts(rng: np.random.Generator, sup: pd.DataFrame, scale: float) -> pd.DataFrame:
    """Uploads on working days: each a file of a few dozen contracts, imported row by row within a second or two."""
    days = pd.bdate_range(START, END - pd.Timedelta(days=1))
    lam = np.full(len(days), 3.0 * scale)
    lam[days.month == 8] *= 0.5  # summer
    lam[days.isin(pd.DatetimeIndex(QUARTER_ENDS))] *= 4  # quarter-end rush
    files = rng.poisson(lam)
    fday = np.repeat(days.to_numpy(), files)
    nf = len(fday)
    ft = pd.DatetimeIndex(fday) + pd.to_timedelta(rng.uniform(8.5 * 3600, 17 * 3600, nf), unit="s").floor("s")
    owner = rng.choice(OWNERS, nf)
    late = ft >= NEW_OWNER[1]
    owner = np.where(late & (rng.random(nf) < 0.2), NEW_OWNER[0], owner)
    size = np.maximum(3, rng.gamma(2.5, 12, nf).astype(int))
    order = np.argsort(ft.to_numpy(), kind="stable")
    ft, owner, size = ft[order], owner[order], size[order]
    nth = np.concatenate([np.arange(s) for s in size])
    f = np.repeat(np.arange(nf), size)
    n = len(f)
    up = ft[f] + pd.to_timedelta(nth * 23 + rng.integers(0, 20, n), unit="ms")
    up_day = ft[f].normalize()
    signed = up_day - pd.to_timedelta(rng.integers(0, 35, n), unit="D")
    start = signed + pd.to_timedelta(rng.choice([0, 1, 14, 30, 60], n, p=[0.2, 0.3, 0.2, 0.2, 0.1]) , unit="D")
    start = pd.DatetimeIndex(np.where(rng.random(n) < 0.6, (start + pd.offsets.MonthBegin(0)).to_numpy(), start.to_numpy()))  # most start on the 1st
    years = rng.choice([1, 2, 3], n, p=[0.5, 0.3, 0.2])
    end = pd.DatetimeIndex([s + pd.DateOffset(years=int(y)) - pd.Timedelta(days=1) for s, y in zip(start, years)])
    open_ = rng.random(n) < 0.3
    end = end.where(~open_)
    ccy = rng.choice(["EUR", "USD", "CHF"], n, p=[0.85, 0.1, 0.05])
    amount = np.round(np.exp(rng.normal(9.3, 1.3, n)), 2)
    fname = [f"contracts_{d:%Y-%m-%d}_{o}_{i % 7 + 1}.xlsx" for d, o, i in zip(ft, owner, range(nf))]
    return pd.DataFrame({
        "contract_id": np.arange(700_001, 700_001 + n, dtype="int64"),
        "supplier_id": sup["supplier_id"].to_numpy()[rng.integers(0, len(sup), n)],
        "uploaded_at": to_utc(up, TZ),
        "upload_file": np.asarray(fname, dtype=object)[f],
        "owner": owner[f],
        "signed_on": signed.strftime("%Y-%m-%d"),
        "start_date": start.as_unit("us"),
        "end_date": end.as_unit("us"),
        "amount": amount,
        "currency": ccy,
        "payment_terms_days": rng.choice([14, 30, 60], n, p=[0.3, 0.55, 0.15]).astype("int64"),
    })


def generate(out: Path, seed: int = 53, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    sup, suppliers = make_suppliers(rng)
    contracts = make_contracts(rng, sup, scale)
    truth = Truth()
    c, s = contracts.copy(), suppliers.copy()
    local = lambda df, col: pd.DatetimeIndex(df[col]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)  # noqa: E731
    cl = local(c, "uploaded_at")
    at = lambda a, b: np.asarray((cl >= pd.Timestamp(a)) & (cl < pd.Timestamp(b)))  # noqa: E731
    by = lambda o: (c["owner"] == o).to_numpy()  # noqa: E731
    owner = lambda o: [{"column": "owner", "op": "in", "values": [o]}]  # noqa: E731

    def add(id_: str, type_: str, table: str, cols: list[str], ts: Any, desc: str, cm: dict | None, det: list[str],
            top: str | None = None, where: list | None = None, n: int | None = None) -> None:
        a, b = span_of(ts, "1min")
        pred: dict[str, Any] = {"time": window(META[table]["x"], a, b)}
        if where:
            pred["where"] = where
        truth.add(id_, type_, table, cols, pred, desc, cm, det, top, n if n is not None else len(ts))

    # R01 one buyer's new laptop reads dd.mm. as mm/dd: days up to 12 swap with the month, later days fail to parse
    hit = at("2026-03-02", "2026-03-28") & by("k.weber")
    for col in ("start_date", "end_date"):
        d = pd.DatetimeIndex(c.loc[hit, col])
        ok = d.notna() & (d.day <= 12)
        swapped = pd.to_datetime({"year": d.year, "month": d.day, "day": d.month}, errors="coerce") if len(d) else d
        c.loc[hit, col] = pd.DatetimeIndex(np.where(ok, pd.DatetimeIndex(swapped).as_unit("us").to_numpy(), np.datetime64("NaT", "us"))).as_unit("us")
    add("R01", "day_month_swap", "contracts", ["start_date", "end_date"], c.loc[hit, "uploaded_at"],
        "k.weber's new laptop reads the sheet's dd.mm.yyyy dates as mm/dd/yyyy for four weeks: a date with a day up to 12 "
        "comes out with day and month swapped (3 April becomes 4 March), any later day fails and is left empty",
        {"kind": "quarantine", "params": {}}, ["null share", "day-month swap"], "start_date", owner("k.weber"))

    # R02 another buyer's sheet has text cells formatted as numbers: signed_on arrives as an Excel serial
    hit = at("2026-05-11", "2026-05-23") & by("m.koch")
    serial = (pd.to_datetime(c.loc[hit, "signed_on"]) - EXCEL_EPOCH).dt.days.astype(str)
    c.loc[hit, "signed_on"] = serial
    add("R02", "excel_serial", "contracts", ["signed_on"], c.loc[hit, "uploaded_at"],
        "m.koch's sheets format the signing date as a number for two weeks: signed_on arrives as an Excel serial ('46143')",
        {"kind": "flag", "params": {"flag": "signed_on_serial"}}, ["format shape"], "signed_on", owner("m.koch"))

    # R03 a new upload template turns empty date cells into 0, which is 1899-12-30
    hit = at("2026-06-15", "2026-06-27") & c["end_date"].isna().to_numpy()
    c.loc[hit, "end_date"] = EXCEL_EPOCH.as_unit("us")
    add("R03", "excel_epoch", "contracts", ["end_date"], c.loc[hit, "uploaded_at"],
        "a new upload template writes 0 into empty date cells for two weeks: contracts without an end get end_date = 1899-12-30, "
        "day 0 of Excel's calendar",
        {"kind": "set_null", "params": {"columns": ["end_date"]}}, ["null share", "extreme values", "pile-up"], "end_date",
        [{"column": "end_date", "op": "eq", "value": str(EXCEL_EPOCH.date())}])

    # R04 a buyer pastes amounts from a report in thousand euros
    hit = at("2026-07-20", "2026-08-01") & by("s.yilmaz")
    c.loc[hit, "amount"] = np.round(c.loc[hit, "amount"] / 1000, 5)
    add("R04", "unit_change", "contracts", ["amount"], c.loc[hit, "uploaded_at"],
        "s.yilmaz copies amounts from a controlling report in thousand euros (TEUR) for two weeks: 12,500.00 becomes 12.5",
        {"kind": "scale", "params": {"columns": ["amount"], "factor": 1000}}, ["level shift", "extreme values", "digits"], "amount",
        owner("s.yilmaz"))

    # R05 a buyer only knows the month of signing and types the 1st
    hit = at("2026-09-07", "2026-09-19") & by("j.berg")
    c.loc[hit, "signed_on"] = pd.to_datetime(c.loc[hit, "signed_on"]).dt.strftime("%Y-%m-01")
    add("R05", "month_only_date", "contracts", ["signed_on"], c.loc[hit, "uploaded_at"],
        "j.berg copies contracts from scanned letters that give only the month: signed_on is always the 1st for two weeks",
        {"kind": "flag", "params": {"flag": "signed_on_month_only"}}, ["pile-up", "truncated date"], "signed_on", owner("j.berg"))

    # R06 a script uploads a file without setting uploaded_at
    day6 = at("2026-10-14", "2026-10-15")
    files6 = c.loc[day6, "upload_file"].unique()
    hit = (c["upload_file"] == files6[len(files6) // 2]).to_numpy() & day6
    add("R06", "missing_timestamp", "contracts", ["uploaded_at"], c.loc[hit, "uploaded_at"],
        "an upload script used once on 14 October leaves uploaded_at empty: a whole file of contracts has no time, so no page "
        "that works by time shows it",
        None, ["rows without a date"], None, None)
    c["uploaded_at"] = c["uploaded_at"].astype("datetime64[us]")
    c.loc[hit, "uploaded_at"] = pd.NaT

    # R07 a file is uploaded twice
    day7 = at("2026-11-02", "2026-11-03") & ~hit
    f7 = c.loc[day7, "upload_file"].iloc[0]
    dup = c[(c["upload_file"] == f7).to_numpy()].copy()
    dup["uploaded_at"] = dup["uploaded_at"] + pd.Timedelta(minutes=4, seconds=12)
    add("R07", "duplicate_upload", "contracts", ["contract_id"], pd.concat([c.loc[dup.index, "uploaded_at"], dup["uploaded_at"]]),
        "a buyer uploads the same file again four minutes later: every contract of it is there twice, with two upload times",
        {"kind": "dedupe", "params": {"keys": ["contract_id"]}}, ["key reuse", "duplicate rows"], "contract_id", n=len(dup))
    c = pd.concat([c, dup], ignore_index=True).sort_values("uploaded_at", kind="stable", na_position="first").reset_index(drop=True)

    # R08 a supplier upload with country names instead of ISO codes
    sl = local(s, "updated_at")
    hit = np.asarray((sl >= pd.Timestamp("2026-08-24")) & (sl < pd.Timestamp("2026-09-05"))) & (rng.random(len(s)) < 0.75)
    names = {"DE": ["Germany", "Deutschland", "DE "], "AT": ["Austria", "Österreich"], "CH": ["Switzerland", "Schweiz"],
             "NL": ["Netherlands"], "FR": ["France"], "PL": ["Poland"], "IT": ["Italy"], "CZ": ["Czechia"]}
    s.loc[hit, "country"] = [rng.choice(names[v]) for v in s.loc[hit, "country"]]
    add("R08", "category_garbage", "suppliers", ["country"], s.loc[hit, "updated_at"],
        "for two weeks supplier edits come from a sheet with country names ('Germany', 'Deutschland', 'DE ') instead of ISO codes",
        {"kind": "map_values", "params": {"column": "country", "mapping": {v: k for k, vs in names.items() for v in vs}}},
        ["new values", "format shape"], "country")

    # ---- decoys --------------------------------------------------------------
    truth.decoy("D01", "suppliers", ["updated_at"], {"time": window("updated_at", _L(GO_LIVE), _L(GO_LIVE) + pd.Timedelta(minutes=5))},
                "go-live: the whole supplier list is imported from the old system at once")
    for i, d in enumerate(QUARTER_ENDS):
        truth.decoy(f"D0{i + 2}", "contracts", ["uploaded_at"], {"time": window("uploaded_at", _L(d), _L(pd.Timestamp(d) + pd.Timedelta(days=1)))},
                    f"quarter end on {d}: four times the usual uploads")
    truth.decoy("D05", "contracts", ["uploaded_at"], {"time": window("uploaded_at", _L("2026-08-01"), _L("2026-09-01"))},
                "August: half the uploads, the buyers are on holiday")
    truth.decoy("D06", "contracts", ["owner"], {"time": window("uploaded_at", _L(NEW_OWNER[1]), _L(END))},
                "a new buyer, t.nguyen, starts on 1 October and uploads a fifth of the files")

    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={"suppliers": (s, suppliers), "contracts": (c, contracts)},
                         meta=meta, tz=TZ, truth=truth, info=INFO, seed=seed, start=_L(START), end=_L(END))
