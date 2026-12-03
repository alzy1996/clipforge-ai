"""Model files under <data>/models/<name>/ (docs/02 §8). P2: find + SHA-256 check.

Download + HTTP Range resume for the Whisper weights land with WORDS (P2 step 6).
YAMNet is converted from Google's weights by tools/yamnet_to_onnx.py and ships with the app.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
from pathlib import Path

from . import log
from .errors import EngineError
from .paths import Paths

_log = log.get("models")
_lock = threading.Lock()
_cache: dict[str, object] = {}


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def yamnet_dir(paths: Paths) -> Path:
    env = os.environ.get("CLIPFORGE_YAMNET_DIR")
    return Path(env) if env else paths.models / "yamnet"


def verify_manifest(folder: Path) -> None:
    """Every file listed in manifest.json must exist with the listed SHA-256."""
    mf = folder / "manifest.json"
    if not mf.exists():
        raise EngineError("MODEL_MISSING", {"model": folder.name}, detail="manifest.json missing")
    files = json.loads(mf.read_text(encoding="utf-8"))["files"]
    for name, meta in files.items():
        p = folder / name
        if not p.exists():
            raise EngineError("MODEL_MISSING", {"model": folder.name}, detail=f"{name} missing")
        if p.stat().st_size != meta["size_bytes"] or sha256_file(p) != meta["sha256"]:
            raise EngineError("MODEL_MISSING", {"model": folder.name}, detail=f"{name} corrupt (SHA-256 mismatch)")


def load_yamnet(paths: Paths):
    """The YAMNet model, verified once per process and cached."""
    from . import yamnet
    folder = yamnet_dir(paths)
    key = f"yamnet:{folder}"
    with _lock:
        if key not in _cache:
            verify_manifest(folder)
            _cache[key] = yamnet.Model(folder / "yamnet.onnx", folder / "yamnet_class_map.csv")
            _log.info("YAMNet loaded from %s", folder)
        return _cache[key]


def has_yamnet(paths: Paths) -> bool:
    return (yamnet_dir(paths) / "manifest.json").exists()
