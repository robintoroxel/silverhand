"""Silver Hand API."""

from __future__ import annotations

import base64
import json
import os
from functools import lru_cache
from urllib.parse import parse_qs
from pathlib import Path
from typing import Any

import pandas as pd
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from silverhand import KINDS, Control, TransitionError, apply_countermeasures, describe

from . import classify as classify_mod
from . import context as context_mod
from . import scan as scan_mod
from . import stats
from . import loom as loom_mod
from . import shapes as shapes_mod
from . import datasets as datasets_mod
from .datasets import Dataset, Registry
from .counts import count_cells, fine_cells, grain_cells, plan as counts_plan
from .store import BASE_MS, TILE_BINS, TOP_K, Store
from .tiles import TileCache, quantile_tile, raw_tile

DATA_ROOT = Path(os.environ.get("SILVERHAND_DATA", "data")).resolve()
FRONTEND_DIST = Path(os.environ.get("SILVERHAND_FRONTEND", Path(__file__).resolve().parents[3] / "frontend" / "dist"))

app = FastAPI(title="Silver Hand", version="0.3.0")
registry = Registry(DATA_ROOT, os.environ.get("SILVERHAND_CONTROL"))


class DatasetMiddleware:
    """Sets the request's dataset (X-Silverhand-Dataset header, or ?ds=) for store(), control() and scanner()."""

    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        name = None
        if scope["type"] == "http":
            name = dict(scope.get("headers") or []).get(b"x-silverhand-dataset", b"").decode() or None
            if name is None:
                qs = parse_qs((scope.get("query_string") or b"").decode())
                name = (qs.get("ds") or [None])[0]
            if name and name not in {d.name for d in registry.all()}:
                await JSONResponse({"detail": f"unknown dataset {name!r}"}, status_code=404)(scope, receive, send)
                return
        token = datasets_mod.current.set(name)
        try:
            await self.app(scope, receive, send)
        finally:
            datasets_mod.current.reset(token)


app.add_middleware(DatasetMiddleware)


def dataset() -> Dataset:
    try:
        return registry.get()
    except datasets_mod.UnknownDataset:
        raise HTTPException(404, "no dataset; run silverhand-synth")


def store() -> Store:
    return dataset().store


def control() -> Control:
    return dataset().control


cache = TileCache()


def _table(name: str):
    try:
        return store().table(name)
    except KeyError:
        raise HTTPException(404, f"unknown table {name!r}")


def _binary(data: bytes) -> Response:
    return Response(content=data, media_type="application/octet-stream", headers={"Cache-Control": "no-store"})


# ------------------------------------------------------------------- catalog
@app.get("/api/datasets")
def list_datasets() -> dict[str, Any]:
    """Every dataset under SILVERHAND_DATA, with what the picker shows, and the default."""
    return {"default": registry.default_name(), "datasets": [d.info() for d in registry.all()]}


@app.get("/api/catalog")
def catalog() -> dict[str, Any]:
    d = dataset()
    s = d.store
    s.refresh()
    return {
        "dataset": d.name,
        "generation": s.generation,
        "origin_ms": s.origin_ms(),
        "base_ms": BASE_MS,
        "tile_bins": TILE_BINS,
        "top_k": TOP_K,
        "tables": [t.to_json() for t in s.tables.values()],
    }


@app.get("/api/truth")
def truth() -> dict[str, Any]:
    p = dataset().dir / "truth.json"
    if not p.exists():
        raise HTTPException(404, "no truth.json; run silverhand-synth")
    return json.loads(p.read_text())


# --------------------------------------------------------------------- tiles
@app.get("/api/tiles/{table}")
def tiles(table: str, level: int = Query(ge=0, le=40), tile: int = Query()) -> Response:
    t = _table(table)
    key = ("q", store().generation, table, level, tile)
    data = cache.get(key)
    if data is None:
        data = quantile_tile(store(), t, level, tile)
        cache.put(key, data)
    return _binary(data)


@app.get("/api/raw/{table}")
def raw(table: str, start: float, end: float, limit: int = Query(60_000, le=250_000)) -> Response:
    t = _table(table)
    key = ("r", store().generation, table, start, end, limit)
    data = cache.get(key)
    if data is None:
        data = raw_tile(store(), t, start, end, limit)
        cache.put(key, data)
    return _binary(data)


@app.get("/api/sample/{table}")
def sample(table: str, start: float, end: float, first: str = "") -> dict[str, Any]:
    """Up to 10 example rows of a table in [start, end) (ms), the `first` columns (comma-separated) leading."""
    _table(table)
    return context_mod.window_sample(store(), table, start, end, [c for c in first.split(",") if c])


def reporting_tz() -> str:
    """Time zone for calendar cells: env SILVERHAND_TZ, else the dataset's meta.json, else Europe/Berlin."""
    return dataset().reporting_tz()


@app.get("/api/counts/{table}")
def counts(table: str, grain: str = Query("day", pattern="^(day|hour)$")) -> Response:
    """Row and non-null counts on a fixed day/hour grid with baseline, multiple, spikes and gaps."""
    t = _table(table)
    tz = reporting_tz()
    key = ("c", store().generation, table, grain, tz)
    data = cache.get(key)
    if data is None:
        data = json.dumps(count_cells(store(), t, grain, tz)).encode()
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


@app.get("/api/calendar")
def calendar() -> dict[str, Any]:
    """Levels of the Daily Counts calendar, decided by the data: top level, and per table the cell sizes below a day."""
    key = ("cal", store().generation)
    data = cache.get(key)
    if data is None:
        data = json.dumps({**counts_plan(store(), reporting_tz()), "tz": reporting_tz()}).encode()
        cache.put(key, data)
    return json.loads(data)


@app.get("/api/counts/{table}/fine")
def counts_fine(table: str, day: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"), step: int = 60) -> Response:
    """Rows per `step`-minute cell of one local day against the same weekday in the weeks around it."""
    t = _table(table)
    tz = reporting_tz()
    key = ("cf", store().generation, table, day, step, tz)
    data = cache.get(key)
    if data is None:
        try:
            data = json.dumps(fine_cells(store(), t, tz, day, step)).encode()
        except ValueError as e:
            raise HTTPException(400, str(e))
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


@app.get("/api/counts/{table}/grain")
def counts_grain(table: str, step: int = 60) -> Response:
    """Rows per `step`-minute cell of every day of the table's span, in one go (no baseline)."""
    t = _table(table)
    tz = reporting_tz()
    key = ("cg", store().generation, table, step, tz)
    data = cache.get(key)
    if data is None:
        try:
            data = json.dumps(grain_cells(store(), t, tz, step)).encode()
        except ValueError as e:
            raise HTTPException(400, str(e))
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


@app.get("/api/shapes")
def shapes() -> Response:
    """Value shapes per period for every column whose shape means something (Value Shapes page)."""
    tz = reporting_tz()
    key = ("shapes", store().generation, tz)
    data = cache.get(key)
    if data is None:
        data = json.dumps(shapes_mod.profile(store(), tz)).encode()
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


@app.get("/api/loom")
def loom() -> Response:
    """Rows per hour (or day) of every table on a weeks × weekdays grid, with the scan's baseline (Week Loom page)."""
    tz = reporting_tz()
    key = ("loom", store().generation, tz)
    data = cache.get(key)
    if data is None:
        data = json.dumps(loom_mod.loom(store(), tz)).encode()
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


# ------------------------------------------------------------------ analysis
class ContrastReq(BaseModel):
    predicate: dict[str, Any]
    pivot: str | None = None
    ref: str = "auto"  # auto | rest | around | weekly


class PcaReq(BaseModel):
    predicate: dict[str, Any]
    var_target: float = 0.9
    alpha: float = 0.01
    ref_len_factor: float = 1.0
    ref_min_rows: int = 500
    ref: str = "auto"


class ClassifyReq(BaseModel):
    predicate: dict[str, Any]
    alpha: float = 0.01
    ref_len_factor: float = 1.0
    ref: str = "auto"


def _known(pred: dict[str, Any]) -> list[dict[str, Any]]:
    """Predicates of recorded anomalies on this table: their rows never serve as the 'normal' reference."""
    out = []
    for a in control().list_anomalies():
        p = a.get("predicate")
        if isinstance(p, str):
            p = json.loads(p)
        if a.get("status") != "rejected" and isinstance(p, dict) and p.get("table") == pred.get("table") and p != pred:
            out.append(p)
    return out


def scanner() -> scan_mod.Scan:
    return dataset().scan


@app.get("/api/scan")
def scan_state() -> dict[str, Any]:
    """The last (or running) scan: progress, the current test, and the findings so far, by severity."""
    return scanner().snapshot()


@app.post("/api/scan")
def scan_start() -> dict[str, Any]:
    """Runs every generic test on every table in the background; poll GET /api/scan for progress."""
    st = store()
    st.refresh()
    scanner().start(st, reporting_tz())
    return scanner().snapshot()


class DismissIn(BaseModel):
    dismissed: bool = True
    comment: str = ""
    changed_by: str = "local"


@app.post("/api/scan/findings/{fid}")
def scan_dismiss(fid: str, body: DismissIn) -> dict[str, Any]:
    """Dismiss a finding as ordinary (a recorded decision, kept across reruns), or withdraw the dismissal."""
    rec = scanner().dismiss(fid, body.dismissed, comment=body.comment, by=body.changed_by)
    return {"id": fid, "dismissed": body.dismissed, "dismissal": rec}


class SoloIn(BaseModel):
    solo: bool = True


@app.post("/api/scan/findings/{fid}/solo")
def scan_solo(fid: str, body: SoloIn) -> dict[str, Any]:
    """Take a finding out of its automatic group (same table, same window), or put it back."""
    scanner().set_solo(fid, body.solo)
    return {"id": fid, "solo": body.solo}


@app.get("/api/scan/findings/{fid}/related")
def scan_related(fid: str) -> Response:
    """Measured relations to the findings on the same table that overlap it: shared rows, and each one's number
    with the other's rows left out next to its earlier weeks. Evidence only: no causes, no grouping."""
    snap = scanner().snapshot()
    f = next((f for f in snap["findings"] if f["id"] == fid), None)
    if f is None:
        raise HTTPException(404, f"no finding {fid}")
    st = store()
    tz = snap.get("tz") or reporting_tz()
    key = ("fr", st.generation, fid, tz, snap.get("started"))
    data = cache.get(key)
    if data is None:
        data = json.dumps({"id": fid, "relations": context_mod.finding_relations(st, f, snap["findings"], tz)}).encode()
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


class LinkIn(BaseModel):
    finding_ids: list[str]
    anomaly_id: str | None = None


@app.post("/api/scan/links")
def scan_link(body: LinkIn) -> dict[str, Any]:
    """Attach findings to a recorded anomaly (anomaly_id null detaches them)."""
    if body.anomaly_id:
        _get(body.anomaly_id)  # 404 for an unknown anomaly
    scanner().link(body.finding_ids, body.anomaly_id)
    return {"finding_ids": body.finding_ids, "anomaly_id": body.anomaly_id}


@app.get("/api/scan/findings/{fid}/context")
def scan_context(fid: str) -> Response:
    """What the finding's test measured around it, what is usual, earlier weeks, a breakdown and example rows."""
    f = next((f for f in scanner().snapshot()["findings"] if f["id"] == fid), None)
    if f is None:
        raise HTTPException(404, f"no finding {fid}")
    st = store()
    tz = scanner().snapshot().get("tz") or reporting_tz()
    key = ("fc", st.generation, fid, tz)
    data = cache.get(key)
    if data is None:
        data = json.dumps(context_mod.finding_context(st, f, tz)).encode()
        cache.put(key, data)
    return Response(content=data, media_type="application/json")


@app.post("/api/contrast")
def contrast(req: ContrastReq) -> dict[str, Any]:
    _table(req.predicate.get("table", ""))
    return stats.contrast(store(), req.predicate, req.pivot, req.ref, exclude=_known(req.predicate))


@app.post("/api/pca")
def pca(req: PcaReq) -> dict[str, Any]:
    _table(req.predicate.get("table", ""))
    return stats.pca(store(), req.predicate, var_target=req.var_target, alpha=req.alpha,
                     ref_len_factor=req.ref_len_factor, ref_min_rows=req.ref_min_rows, ref=req.ref,
                     exclude=_known(req.predicate))


@app.post("/api/classify")
def classify(req: ClassifyReq) -> dict[str, Any]:
    _table(req.predicate.get("table", ""))
    return classify_mod.classify(store(), req.predicate, alpha=req.alpha, ref_len_factor=req.ref_len_factor,
                                 ref=req.ref, exclude=_known(req.predicate))


# ----------------------------------------------------------------- anomalies
class CountermeasureIn(BaseModel):
    kind: str
    params: dict[str, Any] = {}


class AnomalyIn(BaseModel):
    table_name: str
    columns: list[str]
    predicate: dict[str, Any]
    title: str
    description: str = ""
    stats_snapshot: dict[str, Any] = {}
    thumbnail_png_b64: str | None = None
    countermeasure: CountermeasureIn | None = None


class AnomalyPatch(BaseModel):
    title: str | None = None
    description: str | None = None
    countermeasure: CountermeasureIn | None = None


class StatusIn(BaseModel):
    to: str
    comment: str = ""
    changed_by: str = "local"


def _decorate(a: dict[str, Any]) -> dict[str, Any]:
    a["predicate_text"] = describe(a["predicate"])
    return a


@app.get("/api/kinds")
def kinds() -> list[str]:
    return list(KINDS)


@app.get("/api/anomalies")
def list_anomalies(status: str | None = None) -> list[dict[str, Any]]:
    return [_decorate(a) for a in control().list_anomalies(status)]


@app.post("/api/anomalies")
def create_anomaly(body: AnomalyIn) -> dict[str, Any]:
    _table(body.table_name)
    thumb = None
    if body.thumbnail_png_b64:
        b64 = body.thumbnail_png_b64.split(",", 1)[-1]
        thumb = base64.b64decode(b64)
    try:
        a = control().create_anomaly(
            table_name=body.table_name, columns=body.columns, predicate=body.predicate, title=body.title,
            description=body.description, stats_snapshot=body.stats_snapshot, thumbnail=thumb,
            countermeasure=body.countermeasure.model_dump() if body.countermeasure else None,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _decorate(a)


def _get(aid: str) -> dict[str, Any]:
    try:
        return control().get_anomaly(aid)
    except KeyError:
        raise HTTPException(404, f"unknown anomaly {aid}")


@app.get("/api/anomalies/{aid}")
def get_anomaly(aid: str) -> dict[str, Any]:
    return _decorate(_get(aid))


@app.patch("/api/anomalies/{aid}")
def patch_anomaly(aid: str, body: AnomalyPatch) -> dict[str, Any]:
    _get(aid)
    try:
        if body.countermeasure:
            control().set_countermeasure(aid, body.countermeasure.kind, body.countermeasure.params)
        a = control().update_anomaly(aid, title=body.title, description=body.description)
    except (TransitionError, ValueError) as e:
        raise HTTPException(409, str(e))
    return _decorate(a)


@app.delete("/api/anomalies/{aid}")
def delete_anomaly(aid: str) -> dict[str, Any]:
    _get(aid)
    control().delete_anomaly(aid)
    return {"deleted": aid}


@app.post("/api/anomalies/{aid}/status")
def set_status(aid: str, body: StatusIn) -> dict[str, Any]:
    _get(aid)
    try:
        return _decorate(control().set_status(aid, body.to, comment=body.comment, changed_by=body.changed_by))
    except TransitionError as e:
        raise HTTPException(409, str(e))


@app.get("/api/anomalies/{aid}/thumbnail.png")
def thumbnail(aid: str) -> Response:
    data = control().thumbnail(aid)
    if not data:
        raise HTTPException(404, "no thumbnail")
    return Response(content=data, media_type="image/png")


@lru_cache(maxsize=8)
def _silver_df(path: Path, mtime: float) -> pd.DataFrame:
    return pd.read_parquet(path)


@app.post("/api/anomalies/{aid}/dryrun")
def dryrun(aid: str) -> dict[str, Any]:
    a = _get(aid)
    cm = control().countermeasure_for(aid)
    if cm is None:
        raise HTTPException(409, "anomaly has no countermeasure")
    path = dataset().dir / "silver" / f"{a['table_name']}.parquet"
    df = _silver_df(path, path.stat().st_mtime)
    try:
        out, report = apply_countermeasures(df, a["table_name"], [cm])
    except (KeyError, ValueError, TypeError) as e:
        raise HTTPException(400, f"countermeasure failed: {e}")
    return {
        "anomaly_id": aid,
        "kind": cm.kind,
        "version": cm.version,
        "rows_in": report.rows_in,
        "rows_out": report.rows_out,
        "rows_touched": report.total_touched(),
        "already_applied": int(df.get("_sh_applied", pd.Series(dtype=str)).fillna("").str.contains(cm.countermeasure_id, regex=False).sum()),
    }


# ------------------------------------------------------------------ frontend
if FRONTEND_DIST.exists():
    app.mount("/assets", StaticFiles(directory=FRONTEND_DIST / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str) -> Response:
        f = FRONTEND_DIST / path
        if path and f.is_file():
            return FileResponse(f)
        return FileResponse(FRONTEND_DIST / "index.html")
else:

    @app.get("/", include_in_schema=False)
    def root() -> JSONResponse:
        return JSONResponse({"msg": "Silver Hand API. Build the frontend (cd frontend && npm run build) or use the Vite dev server."})


def run() -> None:
    import uvicorn

    uvicorn.run("silverhand_backend.main:app", host=os.environ.get("HOST", "127.0.0.1"),
                port=int(os.environ.get("PORT", "8000")), reload=False)
