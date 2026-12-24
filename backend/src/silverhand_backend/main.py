"""Silver Hand API."""

from __future__ import annotations

import base64
import json
import os
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from functools import lru_cache
from urllib.parse import parse_qs
from pathlib import Path
from typing import Any, Literal

import duckdb
import pandas as pd
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from silverhand import KINDS, Control, TransitionError, apply_countermeasures, describe
from silverhand.predicate import OPS

from . import classify as classify_mod
from . import issues as issues_mod
from . import stats
from . import keys as keys_mod
from . import relations as relations_mod
from . import loom as loom_mod
from . import shapes as shapes_mod
from . import datasets as datasets_mod
from . import sample as sample_mod
from . import segments as segments_mod
from . import duplicates as duplicates_mod
from . import valuefilter
from .datasets import Dataset, Registry
from .counts import count_cells, fine_cells, grain_cells, holds_until, plan as counts_plan
from .pages import dumps
from .store import BASE_MS, TILE_BINS, TOP_K, Store
from .tiles import TileCache, quantile_tile, raw_tile

DATA_ROOT = Path(os.environ.get("SILVERHAND_DATA", "data")).resolve()
FRONTEND_DIST = Path(os.environ.get("SILVERHAND_FRONTEND", Path(__file__).resolve().parents[3] / "frontend" / "dist"))


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    registry.watch(prepare)
    try:
        yield
    finally:
        registry.close()


app = FastAPI(title="Silver Hand", version="0.18.0", lifespan=lifespan)
registry = Registry(DATA_ROOT, os.environ.get("SILVERHAND_CONTROL"))


class DatasetMiddleware:
    """Sets the request's dataset (X-Silverhand-Dataset header, or ?ds=) for store() and control()."""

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


# ------------------------------------------------------------- saved page results
# What the pages load first. Each is computed once per version of the dataset and kept on disk (pages.py), so
# none of these touch the tables or the files when the result is there. `prepare` computes the missing ones in
# the background once a dataset is in use.
def _json(body: bytes) -> Response:
    return Response(content=body, media_type="application/json")


def _catalog(d: Dataset) -> bytes:
    version = d.version

    def make(s: Store) -> tuple[bytes, None]:
        return dumps({
            "dataset": d.name,
            "generation": int(version[:12], 16),  # the pages reload when it changes; fits a JavaScript number
            "origin_ms": s.origin_ms(),
            "base_ms": BASE_MS,
            "tile_bins": TILE_BINS,
            "top_k": TOP_K,
            "tables": [t.to_json() for t in s.tables.values()],
        }), None

    return d.page("catalog", make)


def _calendar(d: Dataset) -> bytes:
    tz = d.reporting_tz()
    return d.page("calendar", lambda s: (dumps({**counts_plan(s, tz), "tz": tz}), None))


def _counts(d: Dataset, table: str, grain: str) -> bytes:
    tz = d.reporting_tz()

    def make(s: Store) -> tuple[bytes, float | None]:
        t = s.table(table)
        until = holds_until(t, grain, tz)  # before counting: a period that ends meanwhile is counted again
        return dumps(count_cells(s, t, grain, tz)), until

    return d.page(f"counts {grain} {table}", make)


def _grain(d: Dataset, table: str, step: int) -> bytes:
    tz = d.reporting_tz()
    return d.page(f"grain {step} {table}", lambda s: (dumps(grain_cells(s, s.table(table), tz, step)), None))


def _loom(d: Dataset) -> bytes:
    tz = d.reporting_tz()
    return d.page("loom", lambda s: (dumps(loom_mod.loom(s, tz)), None))


def _shapes(d: Dataset) -> bytes:
    tz = d.reporting_tz()
    return d.page("shapes", lambda s: (dumps(shapes_mod.profile(s, tz)), None))


def _keys(d: Dataset) -> bytes:
    tz = d.reporting_tz()
    return d.page("keys", lambda s: (dumps(keys_mod.profile(s, tz)), None))


def _relations(d: Dataset) -> bytes:
    tz = d.reporting_tz()
    return d.page("relations", lambda s: (dumps(relations_mod.profile(s, tz)), None))


def prepare(d: Dataset, wanted: Callable[[], bool]) -> None:
    """Everything the pages load first, in the order they are likely to be opened, then the tables themselves
    (details, proposals and the finest cells read them). Stops between two results when no longer wanted."""
    tables = [t["name"] for t in json.loads(_catalog(d))["tables"]]
    steps = {n: p["steps"] for n, p in json.loads(_calendar(d))["tables"].items()}
    jobs: list[Callable[[], Any]] = [lambda n=n: _counts(d, n, "day") for n in tables]
    jobs += [lambda: _loom(d)]
    jobs += [lambda n=n: _counts(d, n, "hour") for n in tables if steps.get(n)]  # others stop at days
    # the two grains the map look offers: the finest cells, and one level coarser
    jobs += [lambda n=n, s=s: _grain(d, n, s) for n in tables for s in steps.get(n, [])[-2:]]
    jobs += [lambda: _shapes(d), lambda: _keys(d), lambda: _relations(d), lambda: d.store]
    for job in jobs:
        if not wanted():
            return
        job()


def _or_404(table: str, f: Callable[[], bytes]) -> Response:
    try:
        return _json(f())
    except KeyError:
        raise HTTPException(404, f"unknown table {table!r}")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/loading")
def loading() -> dict[str, Any]:
    """How far the dataset's tables are in loading (null fields when they are not): for a page that waits on them.
    Never waits itself."""
    return {"loading": dataset().loading.snapshot()}


@app.get("/api/catalog")
def catalog() -> Response:
    return _json(_catalog(dataset()))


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
def sample(table: str, start: float, end: float, first: str = "", where: str = "",
           limit: int = Query(10, ge=1, le=50), cols: int = Query(9, ge=1, le=200)) -> dict[str, Any]:
    """Up to `limit` example rows of a table in [start, end) (ms), the `first` columns (comma-separated) leading,
    at most `cols` columns. `where`: predicate clauses as JSON, e.g. [{"column": "tenant", "op": "in", "values": [7]}]."""
    t = _table(table)
    clauses = _where(where, t)
    return sample_mod.window_sample(store(), table, start, end, [c for c in first.split(",") if c], clauses, limit, cols)


def _where(raw: str, t: Any) -> list[dict[str, Any]]:
    """Predicate clauses from a query parameter, on the table's own columns only."""
    if not raw:
        return []
    try:
        clauses = json.loads(raw)
    except ValueError as e:
        raise HTTPException(400, f"where: {e}") from e
    names = {c.name for c in t.columns}
    ok = isinstance(clauses, list) and all(
        isinstance(w, dict) and w.get("column") in names and w.get("op", "in") in OPS
        and (w.get("op", "in") not in ("in", "not_in") or isinstance(w.get("values"), list))
        for w in clauses)
    if not ok:
        raise HTTPException(400, "where: a list of clauses on the table's columns")
    return clauses


def reporting_tz() -> str:
    """Time zone for calendar cells: env SILVERHAND_TZ, else the dataset's meta.json, else Europe/Berlin."""
    return dataset().reporting_tz()


def _segment(table: str, where: str) -> Any:
    """The table, or with `where` (predicate clauses as JSON) its segment: a view of the rows that match."""
    t = _table(table)
    return segments_mod.view(store(), t, _where(where, t))


def _cached(key: tuple, make: Callable[[], Any]) -> Response:
    """A result computed on request (a segment's, which no page loads first), kept in memory per generation."""
    data = cache.get(key)
    if data is None:
        try:
            data = dumps(make())
        except ValueError as e:
            raise HTTPException(400, str(e))
        cache.put(key, data)
    return _json(data)


@app.get("/api/duplicates/{table}")
def duplicates(table: str, key: str | None = None, where: str = "", pattern: str | None = Query(None, pattern="^([01]*|rest)$"),
               on: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"), limit: int = Query(duplicates_mod.GROUPS, ge=1, le=duplicates_mod.MAX_GROUPS)) -> Response:
    """The rows that share the values of the `key` columns (a JSON list; left out: the table's recorded key), sorted by
    which other columns differ among them. `pattern` and `on` (a bar's first day) keep to some of them; `where`: a segment."""
    t = _segment(table, where)
    names = [c.name for c in t.columns]
    try:
        cols = list(t.key) if key is None else json.loads(key)
    except ValueError as e:
        raise HTTPException(400, f"key: {e}") from e
    if not isinstance(cols, list) or any(c not in names for c in cols):
        raise HTTPException(400, "key: a list of the table's columns")
    cols = [c for c in names if c in cols]  # the order they are picked in makes no difference
    tz = reporting_tz()
    out = _cached(("dup", store().generation, t.name, tuple(cols), tz, pattern, on, limit),
                  lambda: {**duplicates_mod.look(store(), t, cols, tz, pattern, on, limit), "table": table})
    return out


@app.get("/api/duplicates/{table}/columns")
def duplicate_columns(table: str, where: str = "") -> Response:
    """Per column that hardly repeats, the number of rows that repeat a value (0: unique) and of empty ones. `where`: a segment."""
    t = _segment(table, where)
    return _cached(("dupcols", store().generation, t.name), lambda: {"table": table, "columns": duplicates_mod.columns(store(), t)})


@app.get("/api/segments/{table}")
def segments(table: str) -> dict[str, Any]:
    """The columns a table can be split by (2 to 100 distinct values, not its time or key), with their top values."""
    return {"table": table, "columns": segments_mod.splits(store(), _table(table))}


@app.get("/api/counts/{table}")
def counts(table: str, grain: str = Query("day", pattern="^(day|hour)$"), where: str = "") -> Response:
    """Row and non-null counts on a fixed day/hour grid with baseline, multiple, spikes and gaps. `where`: only the
    rows of a segment (predicate clauses as JSON), on the table's own grid."""
    if not where:
        return _or_404(table, lambda: _counts(dataset(), table, grain))
    t = _segment(table, where)
    tz = reporting_tz()
    return _cached(("cs", store().generation, t.name, grain, tz), lambda: {**count_cells(store(), t, grain, tz), "table": table})


@app.get("/api/calendar")
def calendar() -> Response:
    """Levels of the Daily Counts calendar, decided by the data: top level, and per table the cell sizes below a day."""
    return _json(_calendar(dataset()))


@app.get("/api/counts/{table}/fine")
def counts_fine(table: str, day: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"), step: int = 60, where: str = "") -> Response:
    """Rows per `step`-minute cell of one local day against the same weekday in the weeks around it."""
    t = _segment(table, where)
    table = t.name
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
def counts_grain(table: str, step: int = 60, where: str = "") -> Response:
    """Rows per `step`-minute cell of every day of the table's span, in one go (no baseline)."""
    if not where:
        return _or_404(table, lambda: _grain(dataset(), table, step))
    t = _segment(table, where)
    tz = reporting_tz()
    return _cached(("gs", store().generation, t.name, step, tz), lambda: {**grain_cells(store(), t, tz, step), "table": table})


@app.get("/api/shapes")
def shapes() -> Response:
    """Value shapes per period for every column whose shape means something (Value Shapes page)."""
    return _json(_shapes(dataset()))


@app.get("/api/keys")
def keys() -> Response:
    """Every key column over time: rows and rows that break its rule per cell, its ranges, and how it is numbered (Keys page)."""
    return _json(_keys(dataset()))


@app.get("/api/relations")
def relations() -> Response:
    """Rules between two columns that nearly every row follows, and when, how and where rows break them (Relations page)."""
    return _json(_relations(dataset()))


@app.get("/api/relations/{table}/rows")
def relation_rows(table: str, a: str, b: str, kind: str = Query(pattern="^(order|lookup)$"), by_day: bool = False,
                  on: str = Query(pattern=r"^\d{4}-\d{2}-\d{2}$")) -> Response:
    """Example rows of one bar (`on`: its first day) for a rule of GET /api/relations: some that break it and some that follow it."""
    t = _table(table)
    kinds = {c.name: c.kind for c in t.columns}
    if a not in kinds or b not in kinds or a == b or (kind == "order" and {kinds[a], kinds[b]} != {"timestamp"}):
        raise HTTPException(400, "a, b: two columns of the table (of an order, two times)")
    tz = reporting_tz()
    return _cached(("relrows", store().generation, table, kind, a, b, by_day, on, tz),
                   lambda: relations_mod.rows(store(), t, kind, a, b, by_day, tz, on))


class VerdictIn(BaseModel):
    subject: str  # table.column
    target: str  # the table.column it was found to refer to
    verdict: Literal["confirmed", "rejected"] | None  # null takes it back


@app.get("/api/keys/verdicts")
def key_verdicts() -> list[dict[str, Any]]:
    """What people said about the learned references. Kept apart from GET /api/keys, which depends on the data alone."""
    return control().learned_rules("reference")


@app.post("/api/keys/verdicts")
def set_key_verdict(body: VerdictIn) -> list[dict[str, Any]]:
    control().judge_rule("reference", body.subject, body.target, body.verdict)
    return control().learned_rules("reference")


@app.get("/api/loom")
def loom() -> Response:
    """Rows per hour (or day) of every table on a weeks × weekdays grid, with the baseline of each slot (Weekday Patterns page)."""
    return _json(_loom(dataset()))


@app.get("/api/loom/{table}")
def loom_table(table: str, where: str = "") -> Response:
    """One table, or with `where` one segment of it, on the grid of GET /api/loom."""
    t = _segment(table, where)
    tz = reporting_tz()

    def make() -> dict[str, Any]:
        out = loom_mod.loom(store(), tz, [t])
        for x in out["tables"]:
            x["name"] = table
        return out

    return _cached(("ls", store().generation, t.name, tz), make)


@app.get("/api/shapes/{table}")
def shapes_table(table: str, where: str = "") -> Response:
    """One table's columns, or with `where` one segment's, on the period grid of GET /api/shapes."""
    t = _segment(table, where)
    tz = reporting_tz()

    def make() -> dict[str, Any]:
        out = shapes_mod.profile(store(), tz, [t])
        for c in out["columns"]:
            c["table"] = table
        return out

    return _cached(("ss", store().generation, t.name, tz), make)


@app.get("/api/values/{table}/{column}")
def value_histogram(table: str, column: str) -> Response:
    """A number column's values for the value filter: rows per bin of an axis that keeps the usual range readable and
    the extremes visible, nulls, and the most frequent values."""
    t = _table(table)
    tz = reporting_tz()
    try:
        valuefilter.number(t, column)
    except KeyError:
        raise HTTPException(404, f"unknown column {column!r}")
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _cached(("vh", store().generation, table, column, tz), lambda: valuefilter.histogram(store(), t, column, tz))


@app.get("/api/values/{table}/{column}/nearest")
def value_nearest(table: str, column: str, v: float) -> dict[str, Any]:
    """The column's value closest to v: where a notch dragged to v lands."""
    t = _table(table)
    try:
        return {"value": valuefilter.nearest(store(), t, column, v)}
    except KeyError:
        raise HTTPException(404, f"unknown column {column!r}")
    except ValueError as e:
        raise HTTPException(400, str(e))


class PreviewReq(BaseModel):
    table: str
    column: str
    bands: list[dict[str, Any]]
    focus: int | None = None


@app.post("/api/values/preview")
def value_preview(req: PreviewReq) -> dict[str, Any]:
    """What bands of conditions on a number column would set to NULL, and the rows at the edges of the band in focus.
    Each band's predicate is the one its rule gets."""
    t = _table(req.table)
    try:
        return valuefilter.preview(store(), t, req.column, req.bands, req.focus, reporting_tz())
    except KeyError:
        raise HTTPException(404, f"unknown column {req.column!r}")
    except ValueError as e:
        raise HTTPException(400, str(e))


# ------------------------------------------------------------------ analysis
class ContrastReq(BaseModel):
    predicate: dict[str, Any]
    pivot: str | None = None
    ref: str = "auto"  # auto | rest | around | weekly | earlier | prev | window
    ref_win: tuple[float, float] | None = None  # ms, for ref="window"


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
    """Predicates of recorded anomalies on this table: their rows never serve as the 'normal' reference.

    A proposal filed as an issue that was closed without a rule (not an anomaly, or closed otherwise) is ordinary
    again: its rows count. What GitHub said is taken from the last listing, never asked for here.
    """
    gh = issues_mod.client()
    done = issues_mod.known_statuses(gh.repo, dataset().name, gh.settings) if gh else {}
    out = []
    for a in control().list_anomalies():
        p = a.get("predicate")
        if isinstance(p, str):
            p = json.loads(p)
        issue = ((a.get("stats_snapshot") or {}).get("github") or {}).get("issue_number")
        if issue is not None and done.get(issue) in ("dismissed", "closed"):
            continue
        if a.get("status") != "rejected" and isinstance(p, dict) and p.get("table") == pred.get("table") and p != pred:
            out.append(p)
    return out


@app.post("/api/contrast")
def contrast(req: ContrastReq) -> dict[str, Any]:
    _table(req.predicate.get("table", ""))
    return stats.contrast(store(), req.predicate, req.pivot, req.ref, exclude=_known(req.predicate), ref_win=req.ref_win)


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
    scope: str | None = None  # standing | one-off; from the predicate when left out
    page_url: str | None = None  # the page it was proposed from, linked in the issue
    # several rules proposed together, {"title", "predicate"} each; predicate is then what they share
    parts: list[dict[str, Any]] | None = None
    symptom: str | None = None  # what it looks like, a key of issues.SYMPTOMS
    possible_cause: str = ""  # a guess, if there is one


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


@app.get("/api/symptoms")
def symptoms() -> dict[str, str]:
    """What a finding can look like, for the dialog."""
    return issues_mod.SYMPTOMS


@app.get("/api/anomalies")
def list_anomalies(status: str | None = None) -> list[dict[str, Any]]:
    return [_decorate(a) for a in control().list_anomalies(status)]


@app.post("/api/anomalies")
def create_anomaly(body: AnomalyIn) -> dict[str, Any]:
    t = _table(body.table_name)
    thumb = None
    if body.thumbnail_png_b64:
        b64 = body.thumbnail_png_b64.split(",", 1)[-1]
        thumb = base64.b64decode(b64)
    cm = body.countermeasure.model_dump() if body.countermeasure else None
    snapshot = dict(body.stats_snapshot)
    if body.symptom is not None and body.symptom not in issues_mod.SYMPTOMS:
        raise HTTPException(400, f"symptom must be one of {', '.join(issues_mod.SYMPTOMS)}, not {body.symptom!r}")
    if body.symptom:
        snapshot["symptom"] = body.symptom
    if body.possible_cause.strip():
        snapshot["possible_cause"] = body.possible_cause.strip()
    if body.parts is not None:
        if len(body.parts) < 2 or cm is None:
            raise HTTPException(400, "parts: two or more rules, with a countermeasure")
        if not all(isinstance(x.get("title"), str) and isinstance(x.get("predicate"), dict) for x in body.parts):
            raise HTTPException(400, "parts: a title and a predicate each")
        snapshot["rules"] = [{"title": x["title"], "predicate": x["predicate"]} for x in body.parts]
    filed = None
    gh = issues_mod.client()
    if gh is not None:
        # with a rules repo the proposal is an issue there (and its rule a pull request); the local record
        # below keeps its window out of the reference of contrast and PCA, as before
        scope = body.scope or issues_mod.default_scope(body.predicate)
        if scope not in ("standing", "one-off"):
            raise HTTPException(400, f"scope must be standing or one-off, not {scope!r}")
        try:
            # what it covers in silver now, counted the way silverhand.apply counts rows touched
            imp = issues_mod.impact(lambda sql: int(store().df(sql).iloc[0, 0]), t.name, [c.name for c in t.columns],
                                    body.predicate, cm, body.parts)
        except duckdb.Error as e:
            raise HTTPException(400, f"the predicate or countermeasure does not fit {t.name}: {e}")
        try:
            filed = issues_mod.file_proposal(
                gh, dataset=dataset().name, table=body.table_name, title=body.title, description=body.description,
                columns=body.columns, predicate=body.predicate, scope=scope, snapshot=body.stats_snapshot,
                page_url=body.page_url, countermeasure=cm, impact=imp, parts=body.parts,
                symptom=body.symptom, possible_cause=body.possible_cause,
            ).as_dict()
        except ValueError as e:
            raise HTTPException(400, str(e))
        except issues_mod.GitHubError as e:
            raise HTTPException(502, str(e))
        finally:
            issues_mod.forget(gh)  # an issue may exist even when a later step failed
        issues_mod.forget(gh, dataset().name, filed["issue_number"])
        snapshot["github"] = {"repo": gh.repo, **filed}
    try:
        a = control().create_anomaly(
            table_name=body.table_name, columns=body.columns, predicate=body.predicate, title=body.title,
            description=body.description, stats_snapshot=snapshot, thumbnail=thumb, countermeasure=cm,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {**_decorate(a), "github": filed}


@app.get("/api/proposals")
def list_proposals(fresh: bool = False) -> dict[str, Any]:
    """Every proposal of this dataset in the rules repo, with its status and the time it covers (ms, for the
    marks on the pages). Empty without a rules repo; GitHub's error, if any, is passed on."""
    gh = issues_mod.client()
    if gh is None:
        return {"repo": None, "proposals": []}
    try:
        ps = issues_mod.proposals(gh, dataset().name, fresh=fresh)
    except issues_mod.GitHubError as e:
        return {"repo": gh.repo, "proposals": [], "error": str(e)}
    try:  # each table's time column, from the saved catalog: no need to load the tables
        xs = {t["name"]: t.get("x") for t in json.loads(_catalog(dataset()))["tables"]}
    except (KeyError, ValueError, HTTPException):
        xs = {}
    out = []
    for p in ps:
        start, end = issues_mod.window(p["predicate"], xs.get(p["table"]))
        out.append({**p, "start": start, "end": end})
    return {"repo": gh.repo, "proposals": out}


@app.get("/api/issues")
def list_issues(table: str) -> dict[str, Any]:
    """Where proposals go, and the open ones on this table (none without a rules repo)."""
    _table(table)
    gh = issues_mod.client()
    if gh is None:
        return {"repo": None, "open": []}
    try:
        return {"repo": gh.repo, "open": issues_mod.open_issues(gh, dataset().name, table)}
    except issues_mod.GitHubError as e:
        return {"repo": gh.repo, "open": [], "error": str(e)}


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
