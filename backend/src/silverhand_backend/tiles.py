"""Level-of-detail quantile tiles and raw point tiles.

Level ``k`` has bins of width ``BASE_MS · 2^k`` on a shared origin; one tile is
``TILE_BINS`` bins. Tiles are computed on demand from raw data with DuckDB
(``quantile_cont`` per bin) and cached; quantiles don't merge, so each level
is computed from raw rows. Fine at synthetic scale.

Wire format (both tile kinds): ``uint32 header_len | header JSON | pad to 8 |
binary arrays``; the header says where every array starts.
"""

from __future__ import annotations

import json
import struct
from collections import OrderedDict
from threading import Lock
from typing import Any

import numpy as np

from .store import _slog, BASE_MS, TILE_BINS, Store, TableInfo, q

QUANTS = [0.05, 0.25, 0.5, 0.75, 0.95]
DENSITY_BINS = 16  # value bins per time bin, over the column's display range (log scale for log columns)


def pack(header: dict[str, Any], arrays: list[np.ndarray]) -> bytes:
    offsets = []
    body = bytearray()
    for a in arrays:
        while len(body) % 8:
            body.append(0)
        offsets.append(len(body))
        body += a.tobytes()
    header["arrays"] = offsets
    h = json.dumps(header, separators=(",", ":")).encode()
    pre = struct.pack("<I", len(h)) + h
    pad = (-len(pre)) % 8
    return pre + b"\0" * pad + bytes(body)


class TileCache:
    def __init__(self, maxsize: int = 4000):
        self.data: OrderedDict[tuple, bytes] = OrderedDict()
        self.maxsize = maxsize
        self.lock = Lock()

    def get(self, key: tuple) -> bytes | None:
        with self.lock:
            v = self.data.get(key)
            if v is not None:
                self.data.move_to_end(key)
            return v

    def put(self, key: tuple, value: bytes) -> None:
        with self.lock:
            self.data[key] = value
            while len(self.data) > self.maxsize:
                self.data.popitem(last=False)


def quantile_tile(store: Store, t: TableInfo, level: int, tile: int) -> bytes:
    w = BASE_MS * (2.0**level)
    lo = store.origin_ms() + tile * TILE_BINS * w
    hi = lo + TILE_BINS * w
    cur = store.cursor()
    b = f"CAST(floor((_x - {lo!r}) / {w!r}) AS INTEGER)"
    where = f"_x >= {lo!r} AND _x < {hi!r}"

    cols = [c for c in t.columns if c.role != "x"]
    sel = [f"{b} AS b", "count(*) AS n"]
    for i, c in enumerate(cols):
        if c.kind == "numeric":
            sel.append(f"count({q(c.name)}) AS n{i}")
            sel.append(f"quantile_cont({q(c.name)}::DOUBLE, {QUANTS}) AS q{i}")
        elif c.kind == "boolean":
            sel.append(f"count({q(c.name)}) AS n{i}")
            sel.append(f"avg({q(c.name)}::DOUBLE) AS r{i}")
        elif c.kind == "categorical":
            sel.append(f"count({q(c.name)}) AS n{i}")
    rows = cur.execute(f"SELECT {', '.join(sel)} FROM {q(t.name)} WHERE {where} GROUP BY 1").fetchall()

    nan = np.full(TILE_BINS, np.nan, dtype=np.float32)
    count = np.zeros(TILE_BINS, dtype=np.float32)
    arrays: list[np.ndarray] = [count]
    header_cols: dict[str, Any] = {}
    per_col: dict[int, dict[str, np.ndarray]] = {}
    for i, c in enumerate(cols):
        if c.kind == "numeric":
            per_col[i] = {"n": np.zeros(TILE_BINS, np.float32), **{f"q{k}": nan.copy() for k in range(5)},
                          **{f"h{k}": np.zeros(TILE_BINS, np.float32) for k in range(DENSITY_BINS)}}
        elif c.kind == "boolean":
            per_col[i] = {"n": np.zeros(TILE_BINS, np.float32), "rate": nan.copy()}
        elif c.kind == "categorical":
            per_col[i] = {"n": np.zeros(TILE_BINS, np.float32)}
            for k in range(len(c.categories) + 1):
                per_col[i][f"s{k}"] = np.zeros(TILE_BINS, np.float32)

    names = [d[0] for d in cur.description] if rows else []
    for r in rows:
        rec = dict(zip(names, r))
        bi = rec["b"]
        if bi is None or not 0 <= bi < TILE_BINS:
            continue
        count[bi] = rec["n"]
        for i, c in enumerate(cols):
            if c.kind == "numeric":
                per_col[i]["n"][bi] = rec[f"n{i}"]
                qs = rec[f"q{i}"]
                if qs is not None:
                    for k in range(5):
                        per_col[i][f"q{k}"][bi] = qs[k]
            elif c.kind == "boolean":
                per_col[i]["n"][bi] = rec[f"n{i}"]
                if rec[f"r{i}"] is not None:
                    per_col[i]["rate"][bi] = rec[f"r{i}"]
            elif c.kind == "categorical":
                per_col[i]["n"][bi] = rec[f"n{i}"]

    # value density: rows per (time bin, value bin); values outside the display range count in the edge bins
    for i, c in enumerate(cols):
        if c.kind != "numeric" or c.lo is None or c.hi is None:
            continue
        v = f"{q(c.name)}::DOUBLE"
        tv = f"sign({v}) * ln(1 + abs({v}))" if c.log else v
        tl, th = (_slog(c.lo), _slog(c.hi)) if c.log else (c.lo, c.hi)
        if not th > tl:
            continue
        vb = f"least({DENSITY_BINS - 1}, greatest(0, CAST(floor(({tv} - {tl!r}) / {(th - tl) / DENSITY_BINS!r}) AS INTEGER)))"
        res = cur.execute(
            f"SELECT {b} AS b, {vb} AS vb, count(*) FROM {q(t.name)} WHERE {where} AND {q(c.name)} IS NOT NULL "
            f"AND isfinite({v}) GROUP BY 1, 2"
        ).fetchall()
        for bi, k, n in res:
            if 0 <= bi < TILE_BINS:
                per_col[i][f"h{k}"][bi] = n
        header_cols.setdefault("__density", {})[c.name] = [tl, th]

    # categorical shares: one grouped query per column
    for i, c in enumerate(cols):
        if c.kind != "categorical":
            continue
        k = len(c.categories)
        case = " ".join(f"WHEN {q(c.name)}::VARCHAR = ? THEN {j}" for j in range(k))
        res = cur.execute(
            f"SELECT {b} AS b, CASE {case} ELSE {k} END AS cat, count(*) FROM {q(t.name)} "
            f"WHERE {where} AND {q(c.name)} IS NOT NULL GROUP BY 1, 2",
            c.categories,
        ).fetchall()
        for bi, cat, n in res:
            if 0 <= bi < TILE_BINS:
                per_col[i][f"s{cat}"][bi] = n
        n = np.maximum(per_col[i]["n"], 1)
        for j in range(k + 1):
            per_col[i][f"s{j}"] /= n

    for i, c in enumerate(cols):
        if i not in per_col:
            continue
        fields = list(per_col[i].keys())
        header_cols[c.name] = {"kind": c.kind, "first": len(arrays), "fields": fields}
        arrays.extend(per_col[i][f] for f in fields)

    density = header_cols.pop("__density", {})
    header = {"table": t.name, "level": level, "tile": tile, "start_ms": lo, "bin_ms": w, "bins": TILE_BINS,
              "columns": header_cols, "density": {"bins": DENSITY_BINS, "range": density}}
    return pack(header, arrays)


def raw_tile(store: Store, t: TableInfo, start: float, end: float, limit: int) -> bytes:
    cur = store.cursor()
    n = cur.execute(f"SELECT count(*) FROM {q(t.name)} WHERE _x >= ? AND _x < ?", [start, end]).fetchone()[0]
    cols = [c for c in t.columns if c.role != "x" and c.kind in ("numeric", "boolean", "categorical")]
    if n > limit:
        return pack({"table": t.name, "n": int(n), "too_many": True, "columns": {}}, [])
    exprs = ["_x", "_rid"]
    params: list[Any] = []
    for c in cols:
        if c.kind == "numeric":
            exprs.append(f"{q(c.name)}::DOUBLE")
        elif c.kind == "boolean":
            exprs.append(f"{q(c.name)}::DOUBLE")
        else:
            k = len(c.categories)
            case = " ".join(f"WHEN {q(c.name)}::VARCHAR = ? THEN {j}" for j in range(k))
            params.extend(c.categories)
            exprs.append(f"CASE WHEN {q(c.name)} IS NULL THEN NULL {case} ELSE {k} END::DOUBLE")
    res = cur.execute(
        f"SELECT {', '.join(exprs)} FROM {q(t.name)} WHERE _x >= ? AND _x < ? ORDER BY _x",
        params + [start, end],
    ).fetchnumpy()
    keys = list(res.keys())
    x = np.asarray(res[keys[0]], dtype=np.float64)
    rid = np.asarray(res[keys[1]], dtype=np.float64)
    arrays = [x, rid]
    header_cols = {}
    for j, c in enumerate(cols):
        v = res[keys[j + 2]]
        arr = np.asarray(np.ma.filled(np.ma.asarray(v, dtype=np.float64), np.nan), dtype=np.float32)
        header_cols[c.name] = {"kind": c.kind, "index": len(arrays)}
        arrays.append(arr)
    return pack({"table": t.name, "n": int(len(x)), "too_many": False, "columns": header_cols}, arrays)
