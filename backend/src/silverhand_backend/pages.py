"""Saved page results: what the pages load first, computed once per version of the data and kept on disk.

    data/<name>/cache/<version>/<result>.json      one JSON line {"until": ms | null}, then the response body

A dataset's version (datasets.py) covers its silver files, meta.json, the reporting time zone and this package's
code, so a result never outlives what it was computed from. A result that also depends on the clock (counts leave
out periods that have not ended) says until when it holds. Reading a saved result needs neither the tables in
memory nor a look at the silver files. The directory can be deleted at any time.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("uvicorn.error")

KEEP_VERSIONS = 3  # on disk: going back to the previous code or data finds its results again
_SUFFIX = ".json"


def code_version() -> str:
    """A hash of this package's source: results computed by other code are not reused."""
    h = hashlib.sha256()
    for p in sorted(Path(__file__).parent.glob("*.py")):
        h.update(p.name.encode() + b"\0" + p.read_bytes())
    return h.hexdigest()


class PageCache:
    """One dataset's results, in memory and on disk, for one version at a time."""

    def __init__(self, root: Path):
        self.root = root
        self.lock = threading.Lock()
        self.version: str | None = None
        self.mem: dict[str, tuple[float | None, bytes]] = {}
        self.busy: dict[tuple[str, str], threading.Lock] = {}

    def _path(self, version: str, key: str) -> Path:
        # keys hold table names: keep them readable, but never let them name another path
        safe = re.sub(r"[^A-Za-z0-9_-]+", "_", key)[:80]
        return self.root / version / f"{safe}-{hashlib.sha256(key.encode()).hexdigest()[:10]}{_SUFFIX}"

    def get(self, version: str, key: str) -> bytes | None:
        now = time.time() * 1000
        with self.lock:
            hit = self.mem.get(key) if version == self.version else None
        if hit is None:
            try:
                head, body = self._path(version, key).read_bytes().split(b"\n", 1)
                hit = (json.loads(head)["until"], body)
            except (OSError, ValueError, KeyError, TypeError):
                return None
            self._remember(version, key, hit)
        until, body = hit
        return body if until is None or now < until else None

    def _remember(self, version: str, key: str, hit: tuple[float | None, bytes]) -> None:
        with self.lock:
            if version == self.version:
                self.mem[key] = hit

    def put(self, version: str, key: str, body: bytes, until: float | None) -> None:
        self._remember(version, key, (until, body))
        p = self._path(version, key)
        tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_bytes(json.dumps({"until": until}).encode() + b"\n" + body)
            tmp.replace(p)
        except OSError as e:  # a read-only or full disk: the result is still in memory
            log.warning("could not save %s: %s", p, e)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass

    def get_or_make(self, version: str, key: str, make: Callable[[], tuple[bytes, float | None, bool]]) -> bytes:
        """The saved result, or make() → (body, valid until, whether to save it). Requests that ask for the same
        missing result at once wait for one computation instead of each running their own."""
        body = self.get(version, key)
        if body is not None:
            return body
        with self.lock:
            lock = self.busy.setdefault((version, key), threading.Lock())
        with lock:
            body = self.get(version, key)
            if body is None:
                body, until, save = make()
                if save:
                    self.put(version, key, body, until)
        with self.lock:
            self.busy.pop((version, key), None)
        return body

    def use(self, version: str) -> None:
        """Switch to a version: forget the others in memory, and all but the newest few on disk."""
        with self.lock:
            if version == self.version:
                return
            self.version = version
            self.mem.clear()
        try:
            if not self.root.is_dir():
                return
            if (self.root / version).is_dir():
                os.utime(self.root / version)
            old = sorted((p for p in self.root.iterdir() if p.is_dir() and p.name != version), key=lambda p: -p.stat().st_mtime)
            for p in old[KEEP_VERSIONS - 1 :]:
                shutil.rmtree(p, ignore_errors=True)
        except OSError as e:
            log.warning("could not tidy %s: %s", self.root, e)


def dumps(x: Any) -> bytes:
    return json.dumps(x, separators=(",", ":")).encode()
