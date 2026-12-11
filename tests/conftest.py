from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from silverhand_synth.generate import generate


@pytest.fixture(scope="session")
def data_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    d = tmp_path_factory.mktemp("data")
    generate(d, seed=7)
    os.environ["SILVERHAND_DATA"] = str(d)
    os.environ["SILVERHAND_CONTROL"] = str(d / "control.sqlite")
    return d


@pytest.fixture(scope="session")
def truth(data_dir: Path) -> dict:
    return json.loads((data_dir / "truth.json").read_text())
