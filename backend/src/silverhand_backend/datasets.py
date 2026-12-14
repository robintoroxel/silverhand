"""Datasets: one directory each, with its own silver tables, ground truth, control schema and scan results.

    data/<name>/raw, silver, clean      the tables
    data/<name>/meta.json, truth.json   column roles and time zone; planted anomalies
    data/<name>/dataset.json            title, description, size, what dominates (for the picker)
    data/<name>/control.sqlite          recorded anomalies and countermeasures
    data/<name>/scan.json               scan findings, dismissals, attachments

A request names its dataset in the X-Silverhand-Dataset header (or ?ds=); without one it gets the default:
SILVERHAND_DATASET, else "warehouse", else the first one. When SILVERHAND_DATA itself holds meta.json it is the
only dataset, "default" (the layout before datasets, and the tests' fixture).

Each dataset's Store copies its tables into DuckDB, so only the MAX_LOADED most recently used stay loaded.
Generations come from one counter shared by every Store (store.py), so caches keyed by generation never mix
two datasets up.
"""

from __future__ import annotations

import json
import os
import threading
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from silverhand import Control

from . import scan as scan_mod
from .store import Store

MAX_LOADED = int(os.environ.get("SILVERHAND_MAX_LOADED", "2"))

current: ContextVar[str | None] = ContextVar("silverhand_dataset", default=None)


class UnknownDataset(KeyError):
    pass


@dataclass
class Dataset:
    name: str
    dir: Path
    control_path: Path
    _store: Store | None = None
    _control: Control | None = None
    _scan: scan_mod.Scan | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def store(self) -> Store:
        with self.lock:
            if self._store is None:
                self._store = Store(self.dir)
            return self._store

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
        with self.lock:
            self._store = None

    @property
    def loaded(self) -> bool:
        return self._store is not None

    def reporting_tz(self) -> str:
        """Time zone for calendar cells: env SILVERHAND_TZ, else meta.json, else Europe/Berlin."""
        if os.environ.get("SILVERHAND_TZ"):
            return os.environ["SILVERHAND_TZ"]
        meta = self.dir / "meta.json"
        if meta.exists():
            return json.loads(meta.read_text()).get("reporting_tz", "Europe/Berlin")
        return "Europe/Berlin"

    def info(self) -> dict[str, Any]:
        p = self.dir / "dataset.json"
        d: dict[str, Any] = json.loads(p.read_text()) if p.exists() else {}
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

    def _dirs(self) -> dict[str, Path]:
        if (self.root / "meta.json").exists() or (self.root / "silver").exists():
            return {"default": self.root}
        if not self.root.exists():
            return {}
        return {p.name: p for p in sorted(self.root.iterdir()) if p.is_dir() and (p / "meta.json").exists()}

    def all(self) -> list[Dataset]:
        dirs = self._dirs()
        with self.lock:
            for name, d in dirs.items():
                if name not in self.known:
                    single = name == "default" and d == self.root
                    ctl = Path(self.control_env) if single and self.control_env else d / "control.sqlite"
                    self.known[name] = Dataset(name, d, ctl)
            return [self.known[n] for n in dirs]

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
            self.lru[name] = None
            self.lru.move_to_end(name)
            loaded = [n for n in self.lru if self.known[n].loaded and n != name]
            while len(loaded) >= MAX_LOADED:  # this one is (about to be) loaded too
                self.known[loaded.pop(0)].unload()
        return d
