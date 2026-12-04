"""Model files under <data>/models/<name>/ (docs/02 §8): find, download, SHA-256 check.

- YAMNet is converted from Google's weights by tools/yamnet_to_onnx.py and ships with the app.
- Whisper (WORDS) is downloaded once at setup from one pinned Hugging Face revision, with HTTP
  Range resume; every file is checked by size + SHA-256 before it is used. Offline after that.
- Windows + NVIDIA: the cuBLAS DLLs Whisper needs on the GPU come from NVIDIA's official PyPI wheel
  (pinned URL + SHA-256), downloaded once and unpacked to <data>/models/<cuda folder>/ (docs/02 §7.1).
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import threading
import time
import zipfile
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
#: Whisper on the GPU needs about this much free VRAM (int8_float16, beam 5): verify on Sam's RTX 3070.
WHISPER_VRAM_MB = 2560

#: NVIDIA GPU library pack for Whisper on Windows (measured 2026-12-04 on the pinned wheels):
#: - CTranslate2 4.9.0's Windows build loads only nvcuda.dll (the driver) and cublas64_12.dll at run
#:   time: the CUDA runtime is static and it never calls cuDNN (0 references in ctranslate2.dll).
#: - cublas64_12.dll imports only cublasLt64_12.dll.
#: So the pack is those two DLLs, unpacked from NVIDIA's official wheel on PyPI (uploaded 2026-04-08).
CUDA = {
    "name": "nvidia-cublas-12.9.2.10",
    "licence": "NVIDIA CUDA Toolkit EULA (cuBLAS runtime files)",
    "wheel": {
        "url": "https://files.pythonhosted.org/packages/20/e2/fc9a0e985249d873150276d5afb02e39a66817fedbf1a385724393e505ed/"
               "nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl",
        "file": "nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl",
        "size": 553162896,
        "sha256": "623f43027d40d44ceadf0043f002bd25cf353e8f13ce90b9a87057019f560661",
    },
    "files": {
        "cublas64_12.dll": (102518272, "52ce5ba0ec5327d39be6021f0f9362d2ed4d64d7206f9b5afc06398d827b8e82"),
        "cublasLt64_12.dll": (668673536, "71705a7cf0923f4ab034d0d2620bbfc989ff669ac3d79f868b7a7c597ca559c5"),
    },
    "members": {
        "cublas64_12.dll": "nvidia/cublas/bin/cublas64_12.dll",
        "cublasLt64_12.dll": "nvidia/cublas/bin/cublasLt64_12.dll",
    },
}
SPECS = {"whisper": WHISPER, "cuda": CUDA}
#: Protocol names (models.status) → kind shown by the app.
KINDS = {"whisper": "model", "cuda": "gpu_lib"}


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


def download_file(url: str, part: Path, size: int, sha: str, label: tuple[str, str], base: int, total: int,
                  progress: Callable[[int, int], None] | None = None, check: Callable[[], None] | None = None,
                  opener=_get, timeout: float = 60) -> Path:
    """Download `url` into `part` with HTTP Range resume, then check size + SHA-256. Returns `part`
    (the caller renames it into place). `base` = bytes already done before this file (for progress)."""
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
                            progress(base + have, total)
                        if check:
                            check()
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            tries += 1
            if tries > FETCH_RETRIES:
                raise EngineError("MODEL_DOWNLOAD", {"model": label[0], "file": label[1]}, detail=repr(e)) from e
            _log.warning("download %s: %r — retry %d/%d", label[1], e, tries, FETCH_RETRIES)
            time.sleep(FETCH_BACKOFF_S * tries)
    if sha256_file(part) != sha:
        part.unlink()
        raise EngineError("MODEL_DOWNLOAD", {"model": label[0], "file": label[1]}, detail="SHA-256 mismatch")
    return part


def _write_manifest(spec: dict, folder: Path, source: dict) -> None:
    atomic_write_json(folder / "manifest.json", {
        "name": spec["name"], "licence": spec["licence"], **source,
        "files": {n: {"size_bytes": s, "sha256": h} for n, (s, h) in spec["files"].items()}})


def _file_ok(p: Path, size: int, sha: str) -> bool:
    return p.exists() and p.stat().st_size == size and sha256_file(p) == sha


def fetch(spec: dict, folder: Path, progress: Callable[[int, int], None] | None = None,
          check: Callable[[], None] | None = None, opener=_get, timeout: float = 60) -> Path:
    """Download every file of a Hugging Face `spec` into `folder` (<name>.part + HTTP Range resume),
    check size and SHA-256, then write manifest.json. Files already present and correct are kept."""
    folder.mkdir(parents=True, exist_ok=True)
    total = sum(size for size, _ in spec["files"].values())
    done = 0
    for name, (size, sha) in spec["files"].items():
        dst = folder / name
        if _file_ok(dst, size, sha):
            done += size
            continue
        url = f"{HF_BASE}/{spec['repo']}/resolve/{spec['revision']}/{name}"
        part = download_file(url, folder / f"{name}.part", size, sha, (spec["name"], name), done, total,
                             progress, check, opener, timeout)
        os.replace(part, dst)
        done += size
        _log.info("model %s: %s ok (%d bytes)", spec["name"], name, size)
    _write_manifest(spec, folder, {"repo": spec["repo"], "revision": spec["revision"]})
    return folder


def fetch_wheel(spec: dict, folder: Path, progress: Callable[[int, int], None] | None = None,
                check: Callable[[], None] | None = None, opener=_get, timeout: float = 60) -> Path:
    """Download the pinned wheel (Range resume + SHA-256), unpack only `spec['members']`, check each
    file's size + SHA-256, write manifest.json and delete the wheel."""
    folder.mkdir(parents=True, exist_ok=True)
    w = spec["wheel"]
    if all(_file_ok(folder / n, s, h) for n, (s, h) in spec["files"].items()):
        _write_manifest(spec, folder, {"source": w["url"]})
        return folder
    whl = folder / w["file"]
    if not _file_ok(whl, w["size"], w["sha256"]):
        part = download_file(w["url"], folder / f"{w['file']}.part", w["size"], w["sha256"],
                             (spec["name"], w["file"]), 0, w["size"], progress, check, opener, timeout)
        os.replace(part, whl)
    with zipfile.ZipFile(whl) as z:
        for name, (size, sha) in spec["files"].items():
            dst = folder / name
            if _file_ok(dst, size, sha):
                continue
            tmp = folder / f"{name}.part"
            with z.open(spec["members"][name]) as src, open(tmp, "wb") as out:
                for chunk in iter(lambda: src.read(1 << 20), b""):
                    out.write(chunk)
                    if check:
                        check()
            if not _file_ok(tmp, size, sha):
                tmp.unlink(missing_ok=True)
                raise EngineError("MODEL_DOWNLOAD", {"model": spec["name"], "file": name}, detail="unpacked file bad")
            os.replace(tmp, dst)
    whl.unlink(missing_ok=True)
    _write_manifest(spec, folder, {"source": w["url"]})
    _log.info("GPU library pack %s ready in %s", spec["name"], folder)
    return folder


# --- the app's model list (models.status / download, docs/02 §7.1) -------------------------------
def cuda_dir(paths: Paths) -> Path:
    return paths.models / CUDA["name"]


def folder_for(paths: Paths, name: str) -> Path:
    return whisper_dir(paths) if name == "whisper" else cuda_dir(paths)


def cuda_needed() -> bool:
    """The cuBLAS pack is needed on Windows with an NVIDIA GPU (Linux dev boxes use pip / system CUDA)."""
    from . import hardware
    return sys.platform == "win32" and bool(hardware.nvidia_gpus())


def download_size(name: str) -> int:
    spec = SPECS[name]
    return spec["wheel"]["size"] if "wheel" in spec else sum(s for s, _ in spec["files"].values())


def _quick_ready(folder: Path, spec: dict) -> bool:
    """manifest.json present + every file the right size (the full SHA-256 runs at download and load)."""
    if not (folder / "manifest.json").exists():
        return False
    return all((folder / n).exists() and (folder / n).stat().st_size == s for n, (s, _) in spec["files"].items())


def status_one(paths: Paths, name: str, needed: bool, downloading: bool) -> dict:
    spec = SPECS[name]
    folder = folder_for(paths, name)
    size = download_size(name)
    if _quick_ready(folder, spec):
        state, done = "ready", size
    else:
        if "wheel" in spec:
            w = folder / spec["wheel"]["file"]
            done = w.stat().st_size if w.exists() else 0
            part = folder / f"{spec['wheel']['file']}.part"
            done += part.stat().st_size if part.exists() else 0
        else:
            done = 0
            for n, (s, _) in spec["files"].items():
                f, part = folder / n, folder / f"{n}.part"
                done += s if (f.exists() and f.stat().st_size == s) else (part.stat().st_size if part.exists() else 0)
        broken = (folder / "manifest.json").exists()
        state = "broken" if broken else ("partial" if done > 0 else "missing")
    if downloading:
        state = "downloading"
    return {"name": name, "kind": KINDS[name], "size_bytes": size, "done_bytes": min(done, size),
            "state": state, "needed": needed}


def status(paths: Paths, downloading: set[str] | frozenset[str] = frozenset()) -> dict:
    rows = [status_one(paths, "whisper", True, "whisper" in downloading),
            status_one(paths, "cuda", cuda_needed(), "cuda" in downloading)]
    return {"models": rows, "ready": all(r["state"] == "ready" for r in rows if r["needed"])}


def download(paths: Paths, name: str, progress: Callable[[int, int], None] | None = None,
             check: Callable[[], None] | None = None) -> Path:
    if name == "whisper":
        return fetch(WHISPER, whisper_dir(paths), progress, check)
    if name == "cuda":
        return fetch_wheel(CUDA, cuda_dir(paths), progress, check)
    raise EngineError("BAD_ARGS", {"arg": "name"})


_dll_lock = threading.Lock()
_dll_dirs: dict[str, object] = {}


def prepare_cuda_dlls(paths: Paths) -> bool:
    """Windows: make the cuBLAS pack findable BEFORE ctranslate2 is imported. CTranslate2 loads
    cublas64_12.dll by name at run time, so the folder goes on PATH too (os.add_dll_directory alone
    only covers DLLs that Python's own loader resolves). Returns True when the pack is in place."""
    if sys.platform != "win32":
        return False
    folder = cuda_dir(paths)
    if not _quick_ready(folder, CUDA):
        return False
    with _dll_lock:
        key = str(folder)
        if key not in _dll_dirs:
            _dll_dirs[key] = os.add_dll_directory(key)
            os.environ["PATH"] = key + os.pathsep + os.environ.get("PATH", "")
            _log.info("cuBLAS pack on the DLL path: %s", key)
    return True


def whisper_loaded(paths: Paths) -> bool:
    return f"whisper:{whisper_dir(paths)}" in _cache


def whisper_device(paths: Paths | None = None) -> tuple[str, str, int]:
    """(device, compute_type, beam) — CUDA when ctranslate2 sees a GPU (int8_float16 if listed, else
    int8), otherwise CPU int8 (docs/02 §4.5). Beam: 5 on GPU, 1 on CPU.
    On Windows the GPU path also needs the cuBLAS pack: without it → CPU (never a crash mid-job)."""
    if sys.platform == "win32" and (paths is None or not prepare_cuda_dlls(paths)):
        return "cpu", "int8", 1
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
            device, compute, _ = whisper_device(paths)
            _cache[key] = WhisperModel(str(folder), device=device, compute_type=compute,
                                       cpu_threads=max(1, os.cpu_count() or 1))
            # Whisper's temperature fallback SAMPLES on hard windows: without a fixed seed two runs of the
            # same job gave different words (VOD #1 clip 9: "المترجم الى الهواء" vs "ترجمة نانسي قنقر").
            import ctranslate2
            ctranslate2.set_random_seed(WHISPER_SEED)
            _log.info("Whisper loaded from %s on %s/%s", folder, device, compute)
        return _cache[key]
