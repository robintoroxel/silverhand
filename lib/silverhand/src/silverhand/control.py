"""Control schema: anomalies, countermeasures, status history and apply log.

Locally this is a SQLite file (multi-process safe, so the web app and an ETL
job can use it at the same time). The tables map 1:1 to Delta tables later.
JSON columns are stored as TEXT.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

import pandas as pd

from .apply import KINDS, Countermeasure, Report, apply_countermeasures

STATUSES = ("proposed", "confirmed", "rejected", "deployed")
TRANSITIONS = {
    ("proposed", "confirmed"),
    ("proposed", "rejected"),
    ("confirmed", "rejected"),
    ("confirmed", "deployed"),
    ("deployed", "confirmed"),  # roll back
    ("rejected", "proposed"),  # reopen: review it again
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS anomaly (
  anomaly_id      TEXT PRIMARY KEY,
  table_name      TEXT NOT NULL,
  columns         TEXT NOT NULL,      -- JSON array
  predicate       TEXT NOT NULL,      -- JSON
  title           TEXT NOT NULL,
  description     TEXT,
  stats_snapshot  TEXT,               -- JSON
  thumbnail       BLOB,               -- PNG
  status          TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS countermeasure (
  countermeasure_id TEXT NOT NULL,
  anomaly_id        TEXT NOT NULL REFERENCES anomaly(anomaly_id),
  kind              TEXT NOT NULL,
  params            TEXT NOT NULL,    -- JSON
  version           INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (countermeasure_id, version)
);
CREATE TABLE IF NOT EXISTS status_history (
  anomaly_id  TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  changed_by  TEXT,
  comment     TEXT,
  changed_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS apply_log (
  run_id            TEXT NOT NULL,
  anomaly_id        TEXT NOT NULL,
  countermeasure_id TEXT NOT NULL,
  version           INTEGER NOT NULL,
  table_name        TEXT NOT NULL,
  kind              TEXT NOT NULL,
  rows_touched      INTEGER NOT NULL,
  applied_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learned_rule (
  kind        TEXT NOT NULL,          -- what was learned: reference
  subject     TEXT NOT NULL,          -- table.column
  target      TEXT NOT NULL,          -- table.column
  verdict     TEXT NOT NULL,          -- confirmed | rejected
  changed_at  TEXT NOT NULL,
  PRIMARY KEY (kind, subject, target)
);
"""


def _now() -> str:
    return datetime.now(timezone.utc).replace(tzinfo=None).isoformat(timespec="milliseconds")


class TransitionError(ValueError):
    pass


class Control:
    def __init__(self, path: str | Path):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as c:
            c.executescript(SCHEMA)

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    # ---------------------------------------------------------------- anomalies
    def create_anomaly(
        self,
        *,
        table_name: str,
        columns: list[str],
        predicate: dict[str, Any],
        title: str,
        description: str = "",
        stats_snapshot: dict[str, Any] | None = None,
        thumbnail: bytes | None = None,
        countermeasure: dict[str, Any] | None = None,
        changed_by: str = "local",
    ) -> dict[str, Any]:
        aid = "an_" + uuid.uuid4().hex[:10]
        now = _now()
        with self._conn() as c:
            c.execute(
                "INSERT INTO anomaly VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (
                    aid,
                    table_name,
                    json.dumps(columns),
                    json.dumps(predicate),
                    title,
                    description,
                    json.dumps(stats_snapshot or {}),
                    thumbnail,
                    "proposed",
                    now,
                    now,
                ),
            )
            c.execute(
                "INSERT INTO status_history VALUES (?,?,?,?,?,?)",
                (aid, None, "proposed", changed_by, "proposed from selection", now),
            )
        if countermeasure and countermeasure.get("kind"):
            self.set_countermeasure(aid, countermeasure["kind"], countermeasure.get("params") or {})
        return self.get_anomaly(aid)

    def _row_to_anomaly(self, r: sqlite3.Row) -> dict[str, Any]:
        d = dict(r)
        d["columns"] = json.loads(d["columns"])
        d["predicate"] = json.loads(d["predicate"])
        d["stats_snapshot"] = json.loads(d["stats_snapshot"] or "{}")
        d["has_thumbnail"] = d.pop("thumbnail") is not None
        return d

    def get_anomaly(self, anomaly_id: str, *, full: bool = True) -> dict[str, Any]:
        with self._conn() as c:
            r = c.execute("SELECT * FROM anomaly WHERE anomaly_id=?", (anomaly_id,)).fetchone()
        if r is None:
            raise KeyError(anomaly_id)
        d = self._row_to_anomaly(r)
        if full:
            d["countermeasure"] = self.get_countermeasure(anomaly_id)
            d["history"] = self.history(anomaly_id)
            d["last_apply"] = self.last_apply(anomaly_id)
        return d

    def list_anomalies(self, status: str | None = None) -> list[dict[str, Any]]:
        q = "SELECT * FROM anomaly"
        args: tuple[Any, ...] = ()
        if status:
            q += " WHERE status=?"
            args = (status,)
        q += " ORDER BY created_at DESC"
        with self._conn() as c:
            rows = c.execute(q, args).fetchall()
        out = []
        for r in rows:
            d = self._row_to_anomaly(r)
            d["countermeasure"] = self.get_countermeasure(d["anomaly_id"])
            d["last_apply"] = self.last_apply(d["anomaly_id"])
            out.append(d)
        return out

    def update_anomaly(self, anomaly_id: str, **fields: Any) -> dict[str, Any]:
        allowed = {"title", "description", "predicate", "columns"}
        sets, args = [], []
        for k, v in fields.items():
            if k not in allowed or v is None:
                continue
            sets.append(f"{k}=?")
            args.append(json.dumps(v) if k in ("predicate", "columns") else v)
        if sets:
            with self._conn() as c:
                c.execute(
                    f"UPDATE anomaly SET {', '.join(sets)}, updated_at=? WHERE anomaly_id=?",
                    (*args, _now(), anomaly_id),
                )
        return self.get_anomaly(anomaly_id)

    def thumbnail(self, anomaly_id: str) -> bytes | None:
        with self._conn() as c:
            r = c.execute("SELECT thumbnail FROM anomaly WHERE anomaly_id=?", (anomaly_id,)).fetchone()
        return r[0] if r else None

    def delete_anomaly(self, anomaly_id: str) -> None:
        with self._conn() as c:
            for t in ("countermeasure", "status_history", "apply_log", "anomaly"):
                c.execute(f"DELETE FROM {t} WHERE anomaly_id=?", (anomaly_id,))

    # ------------------------------------------------------------------- status
    def set_status(self, anomaly_id: str, to_status: str, *, comment: str = "", changed_by: str = "local") -> dict[str, Any]:
        cur = self.get_anomaly(anomaly_id, full=False)["status"]
        if (cur, to_status) not in TRANSITIONS:
            raise TransitionError(f"cannot move {anomaly_id} from {cur} to {to_status}")
        if to_status == "deployed" and self.get_countermeasure(anomaly_id) is None:
            raise TransitionError("cannot deploy an anomaly without a countermeasure")
        now = _now()
        with self._conn() as c:
            c.execute("UPDATE anomaly SET status=?, updated_at=? WHERE anomaly_id=?", (to_status, now, anomaly_id))
            c.execute(
                "INSERT INTO status_history VALUES (?,?,?,?,?,?)",
                (anomaly_id, cur, to_status, changed_by, comment, now),
            )
        return self.get_anomaly(anomaly_id)

    def history(self, anomaly_id: str) -> list[dict[str, Any]]:
        with self._conn() as c:
            rows = c.execute(
                "SELECT * FROM status_history WHERE anomaly_id=? ORDER BY changed_at", (anomaly_id,)
            ).fetchall()
        return [dict(r) for r in rows]

    # ----------------------------------------------------------- countermeasure
    def set_countermeasure(self, anomaly_id: str, kind: str, params: dict[str, Any]) -> dict[str, Any]:
        if kind not in KINDS:
            raise ValueError(f"unknown countermeasure kind {kind!r}; expected one of {KINDS}")
        status = self.get_anomaly(anomaly_id, full=False)["status"]
        if status not in ("proposed", "confirmed"):
            raise TransitionError(f"countermeasure can only be edited while proposed or confirmed (is {status})")
        existing = self.get_countermeasure(anomaly_id)
        cid = existing["countermeasure_id"] if existing else "cm_" + uuid.uuid4().hex[:10]
        version = existing["version"] + 1 if existing else 1
        with self._conn() as c:
            c.execute(
                "INSERT INTO countermeasure VALUES (?,?,?,?,?,?)",
                (cid, anomaly_id, kind, json.dumps(params), version, _now()),
            )
        return self.get_countermeasure(anomaly_id)  # type: ignore[return-value]

    def get_countermeasure(self, anomaly_id: str) -> dict[str, Any] | None:
        with self._conn() as c:
            r = c.execute(
                "SELECT * FROM countermeasure WHERE anomaly_id=? ORDER BY version DESC LIMIT 1", (anomaly_id,)
            ).fetchone()
        if r is None:
            return None
        d = dict(r)
        d["params"] = json.loads(d["params"])
        return d

    def deployed_countermeasures(self, table: str) -> list[Countermeasure]:
        with self._conn() as c:
            rows = c.execute(
                """
                SELECT a.anomaly_id, a.predicate, a.created_at, cm.countermeasure_id, cm.kind, cm.params, cm.version
                FROM anomaly a
                JOIN countermeasure cm ON cm.anomaly_id = a.anomaly_id
                WHERE a.status = 'deployed' AND a.table_name = ?
                  AND cm.version = (SELECT max(version) FROM countermeasure x WHERE x.anomaly_id = a.anomaly_id)
                """,
                (table,),
            ).fetchall()
        return [
            Countermeasure(
                countermeasure_id=r["countermeasure_id"],
                anomaly_id=r["anomaly_id"],
                kind=r["kind"],
                params=json.loads(r["params"]),
                predicate=json.loads(r["predicate"]),
                version=r["version"],
                sort_key=r["created_at"],
            )
            for r in rows
        ]

    def countermeasure_for(self, anomaly_id: str) -> Countermeasure | None:
        a = self.get_anomaly(anomaly_id, full=False)
        cm = self.get_countermeasure(anomaly_id)
        if cm is None:
            return None
        return Countermeasure(
            countermeasure_id=cm["countermeasure_id"],
            anomaly_id=anomaly_id,
            kind=cm["kind"],
            params=cm["params"],
            predicate=a["predicate"],
            version=cm["version"],
            sort_key=a["created_at"],
        )

    # ---------------------------------------------------------------- apply log
    # ------------------------------------------------------- learned rules
    def learned_rules(self, kind: str) -> list[dict[str, Any]]:
        """What people said about the rules of a kind that were learned from the data."""
        with self._conn() as c:
            return [dict(r) for r in c.execute("SELECT subject, target, verdict FROM learned_rule WHERE kind = ? ORDER BY subject, target", (kind,))]

    def judge_rule(self, kind: str, subject: str, target: str, verdict: str | None) -> None:
        """Confirm or reject a learned rule; None takes the verdict back."""
        if verdict not in ("confirmed", "rejected", None):
            raise ValueError(f"unknown verdict {verdict!r}")
        with self._conn() as c:
            if verdict is None:
                c.execute("DELETE FROM learned_rule WHERE kind = ? AND subject = ? AND target = ?", (kind, subject, target))
            else:
                c.execute("INSERT OR REPLACE INTO learned_rule VALUES (?, ?, ?, ?, ?)", (kind, subject, target, verdict, _now()))

    def log_report(self, report: Report) -> str:
        run_id = "run_" + uuid.uuid4().hex[:10]
        now = _now()
        with self._conn() as c:
            c.executemany(
                "INSERT INTO apply_log VALUES (?,?,?,?,?,?,?,?)",
                [
                    (run_id, e.anomaly_id, e.countermeasure_id, e.version, report.table, e.kind, e.rows_touched, now)
                    for e in report.entries
                ],
            )
        return run_id

    def last_apply(self, anomaly_id: str) -> dict[str, Any] | None:
        with self._conn() as c:
            r = c.execute(
                "SELECT * FROM apply_log WHERE anomaly_id=? ORDER BY applied_at DESC LIMIT 1", (anomaly_id,)
            ).fetchone()
        return dict(r) if r else None


class Context:
    """What an ETL job holds: ``sh.connect(...).apply(df, table=...)``."""

    def __init__(self, control: Control):
        self.control = control

    def apply(self, df: pd.DataFrame, table: str, *, log: bool = True) -> tuple[pd.DataFrame, Report]:
        cms = self.control.deployed_countermeasures(table)
        out, report = apply_countermeasures(df, table, cms)
        if log and cms:
            self.control.log_report(report)
        return out, report


def connect(path: str | Path = "data/control.sqlite") -> Context:
    return Context(Control(path))
