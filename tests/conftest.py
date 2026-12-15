from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

import pytest

from silverhand_synth.generate import generate

# The app binds to SILVERHAND_DATA when silverhand_backend.main is first imported, which a test module may do
# while pytest collects. Point it at temporary data before any of them loads, so no test can reach ./data.
_TMP = tempfile.TemporaryDirectory(prefix="silverhand-tests-")
DATA = Path(_TMP.name).resolve() / "data"
DATA.mkdir()
os.environ["SILVERHAND_DATA"] = str(DATA)
os.environ["SILVERHAND_CONTROL"] = str(DATA / "control.sqlite")


@pytest.fixture(scope="session")
def data_dir() -> Path:
    generate(DATA, seed=7)
    from silverhand_backend import main

    assert main.DATA_ROOT == DATA, "the app under test must never run on real data"
    return DATA


@pytest.fixture(scope="session")
def truth(data_dir: Path) -> dict:
    return json.loads((data_dir / "truth.json").read_text())
