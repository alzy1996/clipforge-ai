"""Model files under <data>/models/<name>/ (docs/02 §8): find, download, SHA-256 check.

- YAMNet is converted from Google's weights by tools/yamnet_to_onnx.py and ships with the app.
- Whisper (WORDS) is downloaded once at setup from one pinned Hugging Face revision, with HTTP
  Range resume; every file is checked by size + SHA-256 before it is used. Offline after that.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

from . import log
from .errors import EngineError
from .paths import Paths
from .util import atomic_write_json

_log = log.get("models")
_lock = threading.Lock()
_cache: dict[str, object] = {}

HF_BASE = "https://huggingface.co"
#: Network retries per file (resumes where it stopped) and the seconds before retry k (× k).
FETCH_RETRIES = 5
WHISPER_SEED = 1  # reproducible words: see load_whisper
FETCH_BACKOFF_S = 3.0
#: WORDS model (docs/02 §4.5): Whisper large-v3-turbo converted to CTranslate2 (FP16), MIT licence.
#: The repo was mobiuslabsgmbh/faster-whisper-large-v3-turbo (Hugging Face redirects the old name).
#: (size_bytes, sha256) per file; model.bin's hash = its LFS oid on the Hub.
WHISPER = {
    "name": "whisper-large-v3-turbo",
    "repo": "dropbox-dash/faster-whisper-large-v3-turbo",
    "revision": "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
    "licence": "MIT",
    "files": {
        "config.json": (2263, "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e"),
        "preprocessor_config.json": (340, "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"),
        "tokenizer.json": (2710337, "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd"),
        "vocabulary.json": (1068114, "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"),
        "model.bin": (1617884929, "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"),
    },
}
SPECS = {"whisper": WHISPER}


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


# --- Whisper ------------------------------------------------------------------------------------
def whisper_dir(paths: Paths) -> Path:
    env = os.environ.get("CLIPFORGE_WHISPER_DIR")
    return Path(env) if env else paths.models / WHISPER["name"]


def has_whisper(paths: Paths) -> bool:
    return (whisper_dir(paths) / "manifest.json").exists()


def _get(url: str, start: int, timeout: float):
    req = urllib.request.Request(url, headers={"Range": f"bytes={start}-", "User-Agent": "ClipForge-engine"})
    return urllib.request.urlopen(req, timeout=timeout)


def fetch(spec: dict, folder: Path, progress: Callable[[int, int], None] | None = None,
          check: Callable[[], None] | None = None, opener=_get, timeout: float = 60) -> Path:
    """Download every file of `spec` into `folder` (<name>.part + HTTP Range resume), check size and
    SHA-256, then write manifest.json. Files already present and correct are kept. Returns folder."""
    folder.mkdir(parents=True, exist_ok=True)
    total = sum(size for size, _ in spec["files"].values())
    done = 0
    for name, (size, sha) in spec["files"].items():
        dst = folder / name
        if dst.exists() and dst.stat().st_size == size and sha256_file(dst) == sha:
            done += size
            continue
        part = folder / f"{name}.part"
        url = f"{HF_BASE}/{spec['repo']}/resolve/{spec['revision']}/{name}"
        tries = 0
        while True:
            have = part.stat().st_size if part.exists() else 0
            if have > size:
                part.unlink()
                have = 0
            if have == size:
                break
            try:
                with opener(url, have, timeout) as r:
                    mode = "ab" if have and getattr(r, "status", 200) == 206 else "wb"
                    have = have if mode == "ab" else 0
                    with open(part, mode) as f:
                        for chunk in iter(lambda: r.read(1 << 20), b""):
                            f.write(chunk)
                            have += len(chunk)
                            if progress:
                                progress(done + have, total)
                            if check:
                                check()
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                tries += 1
                if tries > FETCH_RETRIES:
                    raise EngineError("MODEL_DOWNLOAD", {"model": spec["name"], "file": name}, detail=repr(e)) from e
                _log.warning("download %s: %r — retry %d/%d", name, e, tries, FETCH_RETRIES)
                time.sleep(FETCH_BACKOFF_S * tries)
        if sha256_file(part) != sha:
            part.unlink()
            raise EngineError("MODEL_DOWNLOAD", {"model": spec["name"], "file": name}, detail="SHA-256 mismatch")
        os.replace(part, dst)
        done += size
        _log.info("model %s: %s ok (%d bytes)", spec["name"], name, size)
    atomic_write_json(folder / "manifest.json", {
        "name": spec["name"], "repo": spec["repo"], "revision": spec["revision"], "licence": spec["licence"],
        "files": {n: {"size_bytes": s, "sha256": h} for n, (s, h) in spec["files"].items()}})
    return folder


def whisper_device() -> tuple[str, str, int]:
    """(device, compute_type, beam) — CUDA when ctranslate2 sees a GPU (int8_float16 if listed, else
    int8), otherwise CPU int8 (docs/02 §4.5). Beam: 5 on GPU, 1 on CPU."""
    import ctranslate2
    try:
        if ctranslate2.get_cuda_device_count() > 0:
            types = ctranslate2.get_supported_compute_types("cuda")
            return "cuda", "int8_float16" if "int8_float16" in types else "int8", 5
    except Exception:  # noqa: BLE001 — no CUDA runtime = CPU
        pass
    return "cpu", "int8", 1


def load_whisper(paths: Paths):
    """faster-whisper model from the verified folder, cached per process. MODEL_MISSING if absent."""
    folder = whisper_dir(paths)
    key = f"whisper:{folder}"
    with _lock:
        if key not in _cache:
            verify_manifest(folder)
            from faster_whisper import WhisperModel
            device, compute, _ = whisper_device()
            _cache[key] = WhisperModel(str(folder), device=device, compute_type=compute,
                                       cpu_threads=max(1, os.cpu_count() or 1))
            # Whisper's temperature fallback SAMPLES on hard windows: without a fixed seed two runs of the
            # same job gave different words (VOD #1 clip 9: "المترجم الى الهواء" vs "ترجمة نانسي قنقر").
            import ctranslate2
            ctranslate2.set_random_seed(WHISPER_SEED)
            _log.info("Whisper loaded from %s on %s/%s", folder, device, compute)
        return _cache[key]
