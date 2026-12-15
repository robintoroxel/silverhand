"""Datasets: one directory each, with its own silver tables, ground truth, control schema and scan results.

    data/<name>/raw, silver, clean      the tables
    data/<name>/meta.json, truth.json   column roles and time zone; planted anomalies
    data/<name>/dataset.json            title, description, size, what dominates (for the picker)
    data/<name>/control.sqlite          recorded anomalies and countermeasures
    data/<name>/scan.json               scan findings, dismissals, attachments
    data/<name>/cache/                  saved page results (pages.py)

A request names its dataset in the X-Silverhand-Dataset header (or ?ds=); without one it gets the default:
SILVERHAND_DATASET, else "warehouse", else the first one. When SILVERHAND_DATA itself holds meta.json it is the
only dataset, "default" (the layout before datasets, and the tests' fixture).

Each dataset's Store copies its tables into DuckDB, so only the MAX_LOADED most recently used stay loaded.
Generations come from one counter shared by every Store (store.py), so caches keyed by generation never mix
two datasets up.

Requests never look at the files: Registry.watch() starts a thread that does, every SILVERHAND_WATCH seconds
(default 2), and publishes a new version of a dataset once its tables are reloaded. A second thread then computes
the page results that are missing and loads the tables, for the datasets in use. Without watch() (tests, scripts)
every Registry.get() checks the files itself and nothing runs in the background.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from silverhand import Control

from . import scan as scan_mod
from .pages import PageCache, code_version
from .store import Store, signature

MAX_LOADED = int(os.environ.get("SILVERHAND_MAX_LOADED", "2"))
WATCH_SECONDS = float(os.environ.get("SILVERHAND_WATCH", "2"))

log = logging.getLogger("uvicorn.error")
_CODE = code_version()

current: ContextVar[str | None] = ContextVar("silverhand_dataset", default=None)


class UnknownDataset(KeyError):
    pass


@dataclass(eq=False)
class Dataset:
    name: str
    dir: Path
    control_path: Path
    _store: Store | None = None
    _control: Control | None = None
    _scan: scan_mod.Scan | None = None
    before_load: Callable[[Dataset], None] | None = None  # makes room among the loaded datasets
    lock: threading.Lock = field(default_factory=threading.Lock)
    load_lock: threading.Lock = field(default_factory=threading.Lock)  # held while the tables load, which can take long
    check_lock: threading.Lock = field(default_factory=threading.Lock)
    published: tuple[str, tuple | None] = ("", None)  # the version, and the files behind it
    _describe: tuple[tuple, dict[str, Any], str] | None = None  # files' stamps, dataset.json, time zone

    def __post_init__(self) -> None:
        self.pages = PageCache(self.dir / "cache")

    @property
    def version(self) -> str:
        return self.published[0]

    @property
    def store(self) -> Store:
        s = self._store
        if s is not None:
            return s
        if self.before_load:
            self.before_load(self)
        with self.load_lock:
            if self._store is None:
                self._store = Store(self.dir)
            return self._store

    def check(self) -> bool:
        """Look at the files. When they changed, reload the tables (if loaded) and only then publish the new
        version: until that moment the pages keep the previous one. Returns True for a new version."""
        with self.check_lock:
            self.read_description()
            sig = signature(self.dir)
            s = self._store
            if s is not None and s.signature != sig:
                s.refresh()
            # the time zone is part of it: it comes from meta.json or the environment
            version = hashlib.sha256(repr((sig, self.reporting_tz(), _CODE)).encode()).hexdigest()[:16]
            if version == self.version:
                return False
            self.pages.use(version)
            self.published = (version, sig)
            return True

    def page(self, key: str, make: Callable[[Store], tuple[bytes, float | None]]) -> bytes:
        """A page result of the current version: saved, or computed by make(store) → (body, valid until)."""
        version, sig = self.published

        def compute() -> tuple[bytes, float | None, bool]:
            st = self.store
            if st.signature != sig:
                st.refresh()  # loaded from files older than this version
            gen = st.generation
            body, until = make(st)
            # the files may have changed while it ran: then it belongs to no version
            return body, until, st.signature == sig and st.generation == gen

        return self.pages.get_or_make(version, key, compute)

    @property
    def control(self) -> Control:
        with self.lock:
            if self._control is None:
                self._control = Control(self.control_path)
            return self._control

    @property
    def scan(self) -> scan_mod.Scan:
        with self.lock:
            if self._scan is None:
                self._scan = scan_mod.Scan(self.dir / "scan.json")
            return self._scan

    def unload(self) -> None:
        """Drop the DuckDB copy of the tables (a running scan keeps its own reference until it ends)."""
        with self.load_lock:
            self._store = None

    @property
    def loaded(self) -> bool:
        return self._store is not None

    def describe(self) -> tuple[dict[str, Any], str]:
        """dataset.json and the time zone in meta.json, as of the last check()."""
        return self._describe[1:] if self._describe else self.read_description()

    def read_description(self) -> tuple[dict[str, Any], str]:
        def stamp(p: Path) -> tuple[int, int] | None:
            return (p.stat().st_mtime_ns, p.stat().st_size) if p.exists() else None

        info, meta = self.dir / "dataset.json", self.dir / "meta.json"
        stamps = (stamp(info), stamp(meta))
        if self._describe is None or self._describe[0] != stamps:
            d = json.loads(info.read_text()) if stamps[0] else {}
            tz = json.loads(meta.read_text()).get("reporting_tz", "Europe/Berlin") if stamps[1] else "Europe/Berlin"
            self._describe = (stamps, d, tz)
        return self._describe[1:]

    def reporting_tz(self) -> str:
        """Time zone for calendar cells: env SILVERHAND_TZ, else meta.json, else Europe/Berlin."""
        return os.environ.get("SILVERHAND_TZ") or self.describe()[1]

    def info(self) -> dict[str, Any]:
        d = self.describe()[0]
        return {"name": self.name, "title": d.get("title", self.name), "description": d.get("description", ""),
                "dominant": d.get("dominant", []), "rows": d.get("rows"), "tables": d.get("tables"),
                "span": d.get("span"), "tz": self.reporting_tz(), "loaded": self.loaded}


class Registry:
    def __init__(self, root: Path, control_env: str | None = None):
        self.root = root
        self.control_env = control_env
        self.lock = threading.Lock()
        self.known: dict[str, Dataset] = {}
        self.lru: OrderedDict[str, None] = OrderedDict()
        self.present: list[str] | None = None  # names of the datasets on disk, as of the last look
        self.watching = False
        self._stop = threading.Event()
        self._wake = threading.Event()

    def _dirs(self) -> dict[str, Path]:
        if (self.root / "meta.json").exists() or (self.root / "silver").exists():
            return {"default": self.root}
        if not self.root.exists():
            return {}
        return {p.name: p for p in sorted(self.root.iterdir()) if p.is_dir() and (p / "meta.json").exists()}

    def look(self) -> None:
        """Find the datasets on disk."""
        dirs = self._dirs()
        with self.lock:
            for name, d in dirs.items():
                if name not in self.known:
                    single = name == "default" and d == self.root
                    ctl = Path(self.control_env) if single and self.control_env else d / "control.sqlite"
                    self.known[name] = Dataset(name, d, ctl, before_load=self._make_room)
            self.present = list(dirs)

    def all(self) -> list[Dataset]:
        if self.present is None or not self.watching:
            self.look()
        with self.lock:
            return [self.known[n] for n in self.present or []]

    def default_name(self) -> str | None:
        names = [d.name for d in self.all()]
        want = os.environ.get("SILVERHAND_DATASET")
        for n in (want, "warehouse"):
            if n and n in names:
                return n
        return names[0] if names else None

    def get(self, name: str | None = None) -> Dataset:
        name = name or current.get() or self.default_name()
        ds = {d.name: d for d in self.all()}
        if name not in ds:
            raise UnknownDataset(name)
        d = ds[name]
        with self.lock:
            switched = next(reversed(self.lru), None) != name
            self.lru[name] = None
            self.lru.move_to_end(name)
        if not d.version or not self.watching:
            d.check()
        if switched:
            self._wake.set()
        return d

    def _make_room(self, d: Dataset) -> None:
        """Before d's tables load: unload the least recently used others, so at most MAX_LOADED stay in memory."""
        with self.lock:
            loaded = [self.known[n] for n in self.lru if n != d.name and self.known[n].loaded]
        for other in loaded[: max(0, len(loaded) - MAX_LOADED + 1)]:
            other.unload()

    # -------------------------------------------------------------- background
    def watch(self, warm: Callable[[Dataset, Callable[[], bool]], None] | None = None) -> None:
        """Keep an eye on the files from now on, and run warm(dataset, still_wanted) for the datasets in use
        whenever they are first used or their data changed."""
        if self.watching:
            return
        self.look()
        self.watching = True
        self._stop.clear()
        threading.Thread(target=self._watch, daemon=True, name="silverhand-watch").start()
        if warm:
            threading.Thread(target=self._warm, args=(warm,), daemon=True, name="silverhand-warm").start()

    def close(self) -> None:
        self.watching = False
        self._stop.set()
        self._wake.set()

    def _in_use(self) -> list[Dataset]:
        """The most recently used datasets, newest first: as many as may stay loaded."""
        with self.lock:
            return [self.known[n] for n in reversed(self.lru) if n in (self.present or [])][:MAX_LOADED]

    def _watch(self) -> None:
        failed: dict[str, str] = {}

        def attempt(name: str, f: Callable[[], Any]) -> Any:
            try:
                r = f()
                failed.pop(name, None)
                return r
            except Exception as e:  # noqa: BLE001 — e.g. a file that is still being written: try again next time
                msg = f"{type(e).__name__}: {e}"
                if failed.get(name) != msg:
                    log.warning("checking %s failed, keeping the previous state: %s", name, msg)
                failed[name] = msg

        while not self._stop.wait(WATCH_SECONDS):
            attempt("the datasets", self.look)
            with self.lock:
                used = [self.known[n] for n in self.lru if n in (self.present or [])]
            for d in used:
                if attempt(d.name, d.check):
                    log.info("%s: data changed, version %s", d.name, d.version)
                    self._wake.set()

    def _warm(self, warm: Callable[[Dataset, Callable[[], bool]], None]) -> None:
        done: dict[str, str] = {}  # dataset -> version that is complete
        while not self._stop.is_set():
            todo = next((d for d in self._in_use() if d.version and done.get(d.name) != d.version), None)
            if todo is None:
                self._wake.wait()
                self._wake.clear()
                continue
            version = todo.version
            try:  # leave off when the data changed again, or when other datasets are in use by now
                warm(todo, lambda: not self._stop.is_set() and todo.version == version and todo in self._in_use())
            except Exception as e:  # noqa: BLE001 — a request for the same result reports it to the page
                log.warning("preparing %s failed: %s: %s", todo.name, type(e).__name__, e)
            if todo.version == version and todo in self._in_use():
                done[todo.name] = version
