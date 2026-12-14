"""stream: an app's users, sessions, events, crash reports and releases over five years. Much bigger (~25M rows).

The faults are about time, volume and cardinality, at a scale where a day is a sliver: a platform whose clock
is five hours off, timestamps that lose their milliseconds, every event credited to one user, sessions that
explode into one per event, a replay of two old days, an ingest backlog, an overflowing counter, a missing
week, and events stamped in 2099. Legitimate change is everywhere too: a release every month (new versions
are routine), Android's share growing year by year, Black Fridays, leap day and DST changes.

Rhythms are drawn on the New York wall clock and stored in UTC. Generated month by month and streamed to
Parquet, so memory stays bounded; --scale shrinks every volume.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .common import TableWriter, Truth, frac_hour, hour_curve, in_window, poisson_times, prepare_dirs, to_utc, window, write_dataset

TZ = "America/New_York"
START = pd.Timestamp("2022-01-03 00:00")  # local
END = pd.Timestamp("2026-12-01 00:00")
YEARS = (END - START).days / 365.25
PLATFORMS = ["ios", "android", "web"]
EVENT_TYPES = ["view", "click", "scroll", "search", "add_to_cart", "purchase", "share", "error"]
EVENT_W = [0.38, 0.24, 0.16, 0.09, 0.06, 0.03, 0.02, 0.02]
SCREENS = ["home", "search", "product", "cart", "checkout", "profile", "settings", "feed", "inbox", "help", "deals", "orders"]
SCREEN_W = [0.2, 0.14, 0.2, 0.07, 0.04, 0.05, 0.03, 0.12, 0.05, 0.02, 0.05, 0.03]
COUNTRIES = ["US", "CA", "MX", "GB", "DE", "BR", "IN", "FR", "AU", "JP"]
COUNTRY_W = [0.46, 0.08, 0.06, 0.08, 0.05, 0.07, 0.08, 0.04, 0.05, 0.03]
SIGNALS = ["SIGSEGV", "SIGABRT", "OOM", "ANR", "NSException"]
INT_MAX = 2_147_483_647

LOCATION = {"users": ("app", "accounts"), "app_releases": ("app", "accounts"), "sessions": ("app", "telemetry"),
            "events": ("app", "telemetry"), "crash_reports": ("app", "telemetry")}
META = {
    "users": {"x": "updated_at", "key": ["user_id", "updated_at"], "ids": ["user_id"], "log": []},
    "app_releases": {"x": "released_at", "key": ["release_id"], "ids": ["release_id"], "log": []},
    "sessions": {"x": "started_at", "key": ["session_id"], "ids": ["session_id", "user_id"], "log": ["duration_s", "events_n"]},
    "events": {"x": "event_ts", "key": ["event_id"], "ids": ["event_id", "session_id", "user_id"], "log": ["duration_ms", "value_usd"]},
    "crash_reports": {"x": "crashed_at", "key": ["crash_id"], "ids": ["crash_id"], "log": []},
}
INFO = {
    "title": "Stream",
    "description": "An app's users, sessions, events and crash reports over five years, about 25 million rows. Faults in "
                   "time, volume and cardinality: a five-hour clock shift, lost milliseconds, one user for every event, a "
                   "replay, an ingest backlog, an overflowing counter, a missing week, events stamped 2099.",
    "dominant": ["clock shift", "time precision", "distinct values", "key reuse", "gap", "pile-up", "row count"],
    "span": "5 years",
}

# anomaly windows (local New York time)
W = {
    "gap": ("2023-01-16", "2023-01-23"),
    "lag": ("2023-05-15", "2023-05-22"),
    "one_user": ("2023-09-12", "2023-09-14"),
    "replayed": ("2024-02-05", "2024-02-07"),
    "replay_at": ("2024-02-27 10:00", None),
    "seconds": ("2024-06-10", "2024-07-01"),
    "clock": ("2025-03-03", "2025-03-24"),
    "overflow": ("2025-08-04", "2025-08-11"),
    "sessions_split": ("2025-10-06", "2025-10-13"),
    "dup_sessions": ("2026-02-09", "2026-02-11"),
    "no_screen": ("2026-04-14", "2026-04-24"),
}


def _L(s: Any) -> pd.Timestamp:
    return pd.Timestamp(to_utc(pd.DatetimeIndex([pd.Timestamp(s)]), TZ)[0])


def _black_fridays() -> list[pd.Timestamp]:
    out = []
    for y in range(START.year, END.year + 1):
        nov = pd.date_range(f"{y}-11-01", f"{y}-11-30")
        out.append(nov[nov.day_of_week == 3][3] + pd.Timedelta(days=1))  # the day after the 4th Thursday
    return out


BLACK_FRIDAYS = _black_fridays()


def _session_rate(per_day: float):
    h = np.arange(0, 24, 5 / 60)
    peaks = [(12.5, 3.0, 0.8), (20.5, 2.2, 1.3)]
    norm = hour_curve(h, peaks, 0.12).sum()
    dow = np.array([0.95, 0.95, 0.97, 1.0, 1.05, 1.15, 1.12])
    bf = pd.DatetimeIndex(BLACK_FRIDAYS)

    def rate(t: pd.DatetimeIndex) -> np.ndarray:
        r = per_day * hour_curve(frac_hour(t), peaks, 0.12) / norm * dow[t.day_of_week.to_numpy()]
        r = r * (0.6 + 0.8 * (t - START).days.to_numpy() / (365.25 * YEARS))  # the app grows
        doy = t.day_of_year.to_numpy()
        r = r * (1 - 0.1 * np.exp(-(((doy - 200) / 25) ** 2)))  # summer lull
        day = t.normalize()
        r = r * np.where(day.isin(bf), 1.6, 1.0) * np.where(day.isin(bf + pd.Timedelta(days=3)), 1.35, 1.0)
        return r

    return rate


def _hex(rng: np.random.Generator, n: int) -> np.ndarray:
    return np.char.mod("%016x", rng.integers(0, 2**62, n, dtype="int64")).astype(object)


def _uid(i: np.ndarray) -> np.ndarray:
    return np.char.add("u", np.char.zfill(np.asarray(i).astype(str), 7)).astype(object)


def _releases() -> pd.DataFrame:
    """Monthly releases for ios and android, on the second Tuesday at 14:00 local."""
    rows = []
    months = pd.date_range(START.replace(day=1), END, freq="MS")
    for k, m in enumerate(months):
        tues = pd.date_range(m, m + pd.offsets.MonthEnd(0))
        tues = tues[tues.day_of_week == 1]
        at = tues[1] + pd.Timedelta(hours=14)
        if at < START or at >= END:
            continue
        major, minor = 7 + k // 12, k % 12
        for j, p in enumerate(["ios", "android"]):
            rows.append({"released_at": at + pd.Timedelta(minutes=30 * j), "platform": p, "version": f"{major}.{minor}.0", "build": 1000 + k * 10 + j})
    r = pd.DataFrame(rows)
    r.insert(0, "release_id", np.arange(1, len(r) + 1, dtype="int64"))
    return r


def generate(out: Path, seed: int = 31, scale: float = 1.0) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    prepare_dirs(out)
    truth = Truth()
    rel = _releases()
    rel_utc = rel.assign(released_at=to_utc(pd.DatetimeIndex(rel["released_at"]), TZ))
    by_platform = {p: (pd.DatetimeIndex(d["released_at"]).to_numpy(), d["version"].to_numpy()) for p, d in rel.groupby("platform")}

    # users: 150k migrated on day one, then a growing stream of signups; every user's attributes are fixed
    n_users = int(1_200_000 * scale)
    n0 = int(150_000 * scale)
    days = (END - START).days
    u = rng.random(n_users - n0)
    x = (np.sqrt(1 + 15 * u) - 1) / 3  # signups grow: density ∝ 1 + 3x over the span (x from 0 to 1)
    signup_rest = START + pd.to_timedelta(x * days * 86400, unit="s")
    signup = np.sort(np.concatenate([(START + pd.Timedelta(minutes=5) + pd.to_timedelta(rng.uniform(0, 3600, n0), unit="s")).to_numpy(),
                                     signup_rest.to_numpy()]))
    signup = signup[signup < np.datetime64(END)]
    n_users = len(signup)
    u_country = rng.choice(COUNTRIES, n_users, p=COUNTRY_W)
    u_plan = rng.choice(["free", "pro", "team"], n_users, p=[0.8, 0.16, 0.04])
    u_platform = rng.choice(PLATFORMS, n_users)
    u_optin = rng.random(n_users) < 0.42

    w = {k: TableWriter(out, k) for k in ("users", "sessions", "events", "crash_reports")}
    rate = _session_rate(2500 * scale)
    next_event, next_crash = 1, 1
    counts: dict[str, int] = {}
    spans: dict[str, list[pd.Timestamp]] = {}

    def note(key: str, ts: Any) -> None:
        t = pd.DatetimeIndex(np.asarray(ts))
        if len(t):
            counts[key] = counts.get(key, 0) + len(t)
            lo, hi = spans.get(key, [t.min(), t.max()])
            spans[key] = [min(lo, t.min()), max(hi, t.max())]

    months = pd.date_range(START, END, freq="MS").insert(0, START).unique().sort_values()
    months = months[months < END].append(pd.DatetimeIndex([END]))
    for m0, m1 in zip(months[:-1], months[1:]):
        # ---- users: signups and profile updates this month
        sg = (signup >= np.datetime64(m0)) & (signup < np.datetime64(m1))
        ids = np.flatnonzero(sg)
        n_joined_end = int(np.searchsorted(signup, np.datetime64(m1)))
        upd_t = poisson_times(rng, m0, m1, _session_rate(120 * scale), unit_ms=1000)
        upd_t = upd_t[np.searchsorted(signup, upd_t.to_numpy()) > 0]
        who = (rng.random(len(upd_t)) * np.maximum(np.searchsorted(signup, upd_t.to_numpy()), 1)).astype(int)
        uid = np.concatenate([ids, who])
        plan = u_plan[uid].copy()
        flip = rng.random(len(uid)) < 0.1
        plan[flip] = rng.choice(["free", "pro", "team"], int(flip.sum()))
        users = pd.DataFrame({"user_id": _uid(uid + 1), "updated_at": to_utc(pd.DatetimeIndex(np.concatenate([signup[ids], upd_t.to_numpy()])).floor("s"), TZ),
                              "country": u_country[uid], "plan": plan, "marketing_opt_in": u_optin[uid], "signup_platform": u_platform[uid]})
        users = users.sort_values("updated_at", kind="stable").reset_index(drop=True)
        w["users"].write(users, users)

        # ---- sessions
        st = poisson_times(rng, m0, m1, rate)
        n = len(st)
        frac = (st - START).days.to_numpy() / days
        p_android = 0.25 + 0.15 * frac
        p_ios = 0.40 - 0.07 * frac
        r = rng.random(n)
        platform = np.where(r < p_android, "android", np.where(r < p_android + p_ios, "ios", "web")).astype(object)
        n_j = np.maximum(np.searchsorted(signup, st.to_numpy()), 1)
        user = (rng.random(n) * n_j).astype(int)
        version = np.full(n, "web", dtype=object)
        for p in ("ios", "android"):
            sel = platform == p
            at, ver = by_platform[p]
            k = np.searchsorted(at, st.to_numpy()[sel], side="right") - 1
            k = np.maximum(k - (rng.geometric(0.55, sel.sum()) - 1), 0)
            version[sel] = np.where(np.searchsorted(at, st.to_numpy()[sel], side="right") > 0, ver[k], ver[0])
        k_ev = np.minimum(rng.geometric(0.22, n), 60)
        sid = _hex(rng, n)
        # events of these sessions
        E = int(k_ev.sum())
        gaps = rng.exponential(25.0, E)
        first = np.r_[0, np.cumsum(k_ev)[:-1]]
        gaps[first] = 0.0
        cs = np.cumsum(gaps)
        offs = cs - np.repeat(cs[first], k_ev)
        s_rep = np.repeat(np.arange(n), k_ev)
        ev_local = pd.DatetimeIndex(st.to_numpy()[s_rep] + (offs * 1e3).astype("timedelta64[ms]"))
        dur_s = np.bincount(s_rep, weights=offs, minlength=n) + rng.exponential(20, n)
        sessions = pd.DataFrame({"session_id": sid, "user_id": _uid(user + 1), "started_at": to_utc(st, TZ), "platform": platform,
                                 "app_version": version, "country": u_country[user], "duration_s": np.round(dur_s, 1), "events_n": k_ev.astype("int64")})
        etype = rng.choice(EVENT_TYPES, E, p=EVENT_W)
        ev_utc = to_utc(ev_local, TZ)
        events = pd.DataFrame({
            "event_id": np.zeros(E, dtype="int64"),
            "session_id": sid[s_rep], "user_id": sessions["user_id"].to_numpy()[s_rep], "event_ts": ev_utc,
            "ingested_at": (ev_utc + (rng.lognormal(np.log(2000), 0.6, E)).astype("timedelta64[ms]")).astype("datetime64[us]"),
            "platform": platform[s_rep], "event_type": etype, "screen": rng.choice(SCREENS, E, p=SCREEN_W).astype(object),
            "duration_ms": np.clip(rng.lognormal(np.log(800), 1.0, E), 1, 3_600_000).astype("int64"),
            "value_usd": np.where(etype == "purchase", np.round(rng.lognormal(np.log(35), 0.8, E), 2), np.nan),
        })
        events = events[events["event_ts"] < _L(END)].sort_values("event_ts", kind="stable").reset_index(drop=True)
        events["event_id"] = np.arange(next_event, next_event + len(events), dtype="int64")
        next_event += len(events)
        # crashes: more in the two days after a release
        crash_p = np.full(n, 0.006)
        for p in ("ios", "android"):
            at, _ = by_platform[p]
            k = np.searchsorted(at, st.to_numpy(), side="right") - 1
            fresh = (k >= 0) & ((st.to_numpy() - at[np.maximum(k, 0)]) < np.timedelta64(2, "D")) & (platform == p)
            crash_p[fresh] *= 3
        cr = rng.random(n) < crash_p
        crashes = pd.DataFrame({"crashed_at": to_utc(pd.DatetimeIndex(st[cr] + pd.to_timedelta(rng.uniform(0, 1, cr.sum()) * dur_s[cr], unit="s")), TZ),
                                "platform": platform[cr], "app_version": version[cr], "signal": rng.choice(SIGNALS, cr.sum()).astype(object)})
        crashes["stack_hash"] = np.char.mod("%012x", (pd.util.hash_array(np.char.add(crashes["app_version"].to_numpy().astype(str), crashes["signal"].to_numpy().astype(str))) % (16**12)).astype("int64"))
        crashes = crashes.sort_values("crashed_at", kind="stable").reset_index(drop=True)
        crashes.insert(0, "crash_id", np.arange(next_crash, next_crash + len(crashes), dtype="int64"))
        next_crash += len(crashes)

        # ---- anomalies (raw copies)
        ev, se = events.copy(), sessions.copy()
        evl = pd.DatetimeIndex(ev["event_ts"]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)

        h = in_window(evl, *W["gap"])
        note("B08", ev.loc[h, "event_ts"])
        h_ = in_window(evl, *W["lag"])
        ev.loc[h_, "ingested_at"] = (ev.loc[h_, "event_ts"] + pd.to_timedelta(rng.lognormal(np.log(3 * 3600), 0.3, h_.sum()), unit="s")).astype("datetime64[us]")
        note("B05", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["one_user"])
        ev.loc[h_, "user_id"] = "u0000000"
        note("B03", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["replayed"])
        if h_.any():
            rep = ev.loc[h_].copy()
            rep["ingested_at"] = (_L(W["replay_at"][0]) + pd.to_timedelta(np.sort(rng.integers(0, 3 * 3600 * 1000, len(rep))), unit="ms")).to_numpy().astype("datetime64[us]")
            note("B04", rep["event_ts"])
            ev = pd.concat([ev, rep], ignore_index=True)
        evl = pd.DatetimeIndex(ev["event_ts"]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)
        h_ = in_window(evl, *W["seconds"]) & (ev["platform"] == "web").to_numpy()
        ev.loc[h_, "event_ts"] = ev.loc[h_, "event_ts"].dt.floor("s")
        note("B02", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["clock"]) & (ev["platform"] == "android").to_numpy()
        ev.loc[h_, "event_ts"] = ev.loc[h_, "event_ts"] - pd.Timedelta(hours=5)
        note("B01", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["overflow"]) & (ev["platform"] == "android").to_numpy() & (rng.random(len(ev)) < 0.5)
        ev.loc[h_, "duration_ms"] = INT_MAX
        note("B06", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["sessions_split"]) & ev["platform"].isin(["web", "android"]).to_numpy()
        ev.loc[h_, "session_id"] = _hex(rng, int(h_.sum()))
        note("B11", ev.loc[h_, "event_ts"])
        h_ = in_window(evl, *W["no_screen"]) & (ev["platform"] == "ios").to_numpy()
        ev.loc[h_, "screen"] = None
        note("B07", ev.loc[h_, "event_ts"])
        if m0.year == 2025:  # a device clock default: the event's time is 2099-01-01 00:00
            h_ = rng.random(len(ev)) < 3000 / (len(ev) * 12)
            ev.loc[h_, "event_ts"] = pd.Timestamp("2099-01-01")
            counts["B09"] = counts.get("B09", 0) + int(h_.sum())
        ev = ev.loc[~in_window(evl, *W["gap"]) | (ev["event_ts"] == pd.Timestamp("2099-01-01")).to_numpy()]
        ev = ev.sort_values("event_ts", kind="stable").reset_index(drop=True)

        sl = pd.DatetimeIndex(se["started_at"]).tz_localize("UTC").tz_convert(TZ).tz_localize(None)
        h_ = in_window(sl, *W["dup_sessions"])
        if h_.any():
            note("B10", se.loc[h_, "started_at"])
            se = pd.concat([se, se.loc[h_]], ignore_index=True).sort_values("started_at", kind="stable").reset_index(drop=True)
        sessions = sessions.sort_values("started_at", kind="stable").reset_index(drop=True)
        w["sessions"].write(se.sort_values("started_at", kind="stable").reset_index(drop=True), sessions)
        w["events"].write(ev, events)
        w["crash_reports"].write(crashes, crashes)
        if m0.month == 1:
            print(f"  stream {m0:%Y-%m}: {len(se):,} sessions, {len(ev):,} events", flush=True)

    rows = {k: wr.close() for k, wr in w.items()}

    def win(key: str, x: str) -> dict[str, Any]:
        a, b = spans[key]
        return window(x, a.floor("h"), b.floor("h") + pd.Timedelta(hours=1))

    add = truth.add
    add("B01", "clock_shift", "events", ["event_ts"], {"time": win("B01", "event_ts"), "where": [{"column": "platform", "op": "in", "values": ["android"]}]},
        "an Android SDK release sends local time labelled as UTC for three weeks: Android events land five hours early "
        "(and ingest lag looks five hours longer)", {"kind": "flag", "params": {"flag": "android_clock"}}, ["clock shift", "gap"], None, counts["B01"])
    add("B02", "time_truncated", "events", ["event_ts"], {"time": win("B02", "event_ts"), "where": [{"column": "platform", "op": "in", "values": ["web"]}]},
        "web collector v3.2 truncates event_ts to whole seconds for three weeks", None, ["time precision"], None, counts["B02"])
    add("B03", "cardinality_collapse", "events", ["user_id"], {"time": win("B03", "event_ts")},
        "a consent SDK update credits every event to one user ('u0000000') for two days",
        {"kind": "set_null", "params": {"columns": ["user_id"]}}, ["distinct values"], "user_id", counts["B03"])
    add("B04", "replay", "events", ["event_id"], {"time": win("B04", "event_ts")},
        "a consumer replays two days of February events three weeks later: same event_id and content, a new ingested_at "
        "(not exact duplicates)", {"kind": "dedupe", "params": {"keys": ["event_id"]}}, ["key reuse", "gap"], "event_id", counts["B04"])
    add("B05", "ingest_lag", "events", ["ingested_at"], {"time": win("B05", "event_ts")},
        "a pipeline backlog: ingested_at runs ~3 hours behind event_ts for a week (usually 2 seconds)", None, ["gap"], None, counts["B05"])
    add("B06", "overflow", "events", ["duration_ms"], {"time": win("B06", "event_ts"), "where": [{"column": "platform", "op": "in", "values": ["android"]}],
                                                        "value": {"column": "duration_ms", "lo": INT_MAX, "hi": None}},
        "an Android parser bug writes INT_MAX (2147483647) into duration_ms for half of the events for a week",
        {"kind": "set_null", "params": {"columns": ["duration_ms"]}}, ["pile-up", "extremes"], "duration_ms", counts["B06"])
    add("B07", "null_burst", "events", ["screen"], {"time": win("B07", "event_ts"), "where": [{"column": "platform", "op": "in", "values": ["ios"]}]},
        "an iOS release drops the screen field for ten days, until the hotfix", None, ["nulls"], "screen", counts["B07"])
    add("B08", "feed_gap", "events", ["event_ts"], {"time": window("event_ts", _L(W["gap"][0]), _L(W["gap"][1]))},
        "the event pipeline loses a whole week in January 2023 (sessions are still there)", None, ["rows"], None, counts["B08"])
    add("B09", "placeholder_timestamp", "events", ["event_ts"], {"time": window("event_ts", "2099-01-01", "2099-01-02")},
        "devices with an unset clock stamp events 2099-01-01 00:00, scattered through 2025", {"kind": "quarantine", "params": {}},
        ["strays"], None, counts.get("B09", 0))
    add("B10", "duplicate_burst", "sessions", ["session_id"], {"time": win("B10", "started_at")},
        "a retried batch writes two days of sessions twice", {"kind": "dedupe", "params": {"keys": ["session_id"]}}, ["duplicates"], None, counts["B10"])
    add("B11", "cardinality_explosion", "events", ["session_id"], {"time": win("B11", "event_ts"), "where": [{"column": "platform", "op": "in", "values": ["web", "android"]}]},
        "a CDN change drops the session cookie for a week: every web and Android event gets a session of its own",
        None, ["distinct values"], "session_id", counts["B11"])

    truth.decoy("D01", "sessions", ["app_version"], {"time": window("started_at", _L(START), _L(END))},
                "a release every month: new app_version values are routine here")
    truth.decoy("D02", "sessions", ["platform"], {"time": window("started_at", _L(START), _L(END))}, "Android's share grows from 25 % to 40 % over five years")
    for i, bf in enumerate(BLACK_FRIDAYS):
        for tab, x in (("events", "event_ts"), ("sessions", "started_at")):
            truth.decoy(f"D1{i}{tab[0]}", tab, [x], {"time": window(x, _L(bf), _L(bf + pd.Timedelta(days=4)))}, f"Black Friday {bf.year} and Cyber Monday")
    truth.decoy("D20", "crash_reports", ["crashed_at"], {"time": window("crashed_at", _L(START), _L(END))}, "crashes triple for two days after every release")

    meta = {k: {**v, "database": LOCATION[k][0], "schema": LOCATION[k][1]} for k, v in META.items()}
    return write_dataset(out, tables={**rows, "app_releases": (rel_utc, rel_utc)}, meta=meta, tz=TZ, truth=truth, info=INFO,
                         seed=seed, start=_L(START), end=_L(END), prepared=True)
