#!/usr/bin/env python3
"""Build the Windows engine bundle that the installer ships (docs/02 §15, docs/04 step 5).

    python tools/win/build_bundle.py --out app/src-tauri/engine-dist --yamnet <dir> [--fonts <dir>]
    python tools/win/build_bundle.py --test-ffmpeg <dir>     # GPL ffmpeg for Windows CI tests only

Runs on Windows (CI) or Linux (local check of the same steps). Nothing it unpacks is executed here:
tools/win/smoke_bundle.py runs the bundle, on Windows only. Every download is pinned by URL, size and
SHA-256; a mismatch stops the build (upstream changed: re-pin on purpose, never skip the check).

Bundle layout (= <install dir>\\engine\\ through tauri.conf.json bundle.resources):
  python/          CPython 3.12 (python-build-standalone), pruned
    Lib/site-packages/   engine/requirements-win.lock (pip --require-hashes) + clipforge_engine
  ffmpeg/          BtbN LGPL shared build: clipforge-ffmpeg.exe, clipforge-ffprobe.exe + DLLs
  models/yamnet/   tools/yamnet_to_onnx.py output, checked against its manifest.json
  fonts/           tools/fetch_fonts.py output (SIL OFL), checked against its manifest.json
  profiles/        engine/profiles/*.json
  licenses/        licence texts + THIRD_PARTY_NOTICES.txt
  launch.json      how the app starts the engine (app/src-tauri/src/engine.rs + smoke_bundle.py read it)
  BUNDLE.json      pins, file count, size and longest path, for the build log
"""

from __future__ import annotations

import argparse
import email.parser
import hashlib
import json
import py_compile
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / "engine" / "requirements-win.lock"

#: CPython 3.12.16 + OpenSSL 3.5.9, install_only build (python.org stopped shipping 3.12 binaries at 3.12.10).
PYTHON = {
    "url": "https://github.com/astral-sh/python-build-standalone/releases/download/20261110/"
           "cpython-3.12.16%2B20261110-x86_64-pc-windows-msvc-install_only.tar.gz",
    "size": 47438699,
    "sha256": "e23fe5b16926de1d81661b1a97352e89fb167549c55a6825796ccd0f32ec7f1b",
    "label": "CPython 3.12.16 (python-build-standalone 20261110)",
}
#: LGPL v3 build (--enable-version3, no x264/x265): libass + nvenc/amf/qsv/mf. Month-end autobuild tag
#: (kept ~2 years). Source: FFmpeg commit 8dca1586f4 + BtbN/FFmpeg-Builds at the same tag.
FFMPEG = {
    "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/"
           "ffmpeg-n8.1.3-27-g8dca1586f4-win64-lgpl-shared-8.1.zip",
    "size": 80356594,
    "sha256": "5cef7bc48e513f3cee7c881e8b2999d835541edb1846c3e89443a67f8f8556ab",
    "label": "FFmpeg n8.1.3-27-g8dca1586f4 (BtbN win64 LGPL shared, autobuild-2026-10-31-12-59)",
    "source": ["https://github.com/FFmpeg/FFmpeg/tree/8dca1586f4",
               "https://github.com/BtbN/FFmpeg-Builds/tree/autobuild-2026-10-31-12-59"],
}
#: GPL static build of the same commit: Windows CI tests only (their fixtures use libx264). Never shipped.
FFMPEG_TEST = {
    "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/"
           "ffmpeg-n8.1.3-27-g8dca1586f4-win64-gpl-8.1.zip",
    "size": 194182300,
    "sha256": "401dffcf14c301082e1fc03b0bc876b92ea676bfc521fc56e80a1537d137034f",
}

#: How the app starts the engine. `python` and every `env_paths` value are relative to the bundle
#: folder. This is the only place it is written down: engine.rs and smoke_bundle.py read launch.json.
LAUNCH = {
    "python": "python/python.exe",
    "args": ["-I", "-u", "-X", "utf8", "-m", "clipforge_engine"],
    "data_dir_flag": "--data-dir",
    "env_paths": {
        "CLIPFORGE_FFMPEG": "ffmpeg/clipforge-ffmpeg.exe",
        "CLIPFORGE_FFPROBE": "ffmpeg/clipforge-ffprobe.exe",
        "CLIPFORGE_PROFILES": "profiles",
        "CLIPFORGE_FONTS": "fonts",
        "CLIPFORGE_YAMNET_DIR": "models/yamnet",
    },
}

#: Removed from the CPython tree: GUI toolkit, IDLE, CPython's own test suite and test modules,
#: installers, headers and debug symbols (*.pdb, 83 MB measured).
PRUNE = ["Lib/test", "Lib/idlelib", "Lib/tkinter", "Lib/turtledemo", "Lib/turtle.py", "Lib/ensurepip",
         "Lib/site-packages/pip", "Lib/site-packages/pip-*.dist-info", "tcl", "include", "libs", "Scripts",
         "DLLs/_tkinter.pyd", "DLLs/tcl86t.dll", "DLLs/tk86t.dll", "DLLs/_test*.pyd", "DLLs/_ctypes_test.pyd",
         "**/*.pdb"]

#: Longest install prefix the bundle meets: %LOCALAPPDATA%\ClipForge\engine\ for a 20-letter user name.
#: Windows (and NSIS) fail past MAX_PATH = 259 characters unless long paths are switched on.
INSTALL_PREFIX = "C:\\Users\\" + "u" * 20 + "\\AppData\\Local\\ClipForge\\engine\\"
MAX_PATH = 259


def log(msg: str) -> None:
    print(msg, flush=True)


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(spec: dict, cache: Path) -> Path:
    """Download into `cache` once (HTTP Range resume, 5 tries), then check size + SHA-256."""
    cache.mkdir(parents=True, exist_ok=True)
    dest = cache / spec["url"].rsplit("/", 1)[1].replace("%2B", "+")
    if dest.exists() and dest.stat().st_size == spec["size"] and sha256(dest) == spec["sha256"]:
        log(f"cached   {dest.name}")
        return dest
    part = dest.with_name(dest.name + ".part")
    for attempt in range(5):
        have = part.stat().st_size if part.exists() else 0
        headers = {"User-Agent": "clipforge-build"} | ({"Range": f"bytes={have}-"} if have else {})
        try:
            with urllib.request.urlopen(urllib.request.Request(spec["url"], headers=headers), timeout=120) as r:
                resumed = have > 0 and r.status == 206
                with open(part, "ab" if resumed else "wb") as f:
                    shutil.copyfileobj(r, f, 1 << 20)
            break
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            log(f"  retry {attempt + 1}/5 after: {e}")
            time.sleep(2 ** attempt)
    else:
        raise SystemExit(f"download failed: {spec['url']}")
    size, digest = part.stat().st_size, sha256(part)
    if size != spec["size"] or digest != spec["sha256"]:
        part.unlink()
        raise SystemExit(f"{dest.name}: got {size} B sha256 {digest}; pinned {spec['size']} B {spec['sha256']}")
    part.replace(dest)
    log(f"fetched  {dest.name} ({size:,} B, SHA-256 ok)")
    return dest


def remove(p: Path) -> None:
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p)
    elif p.exists() or p.is_symlink():
        p.unlink()


def unpack_python(tgz: Path, out: Path) -> Path:
    with tarfile.open(tgz) as t:
        t.extractall(out, filter="data")
    py = out / "python"
    if not (py / "python.exe").is_file() or not (py / "Lib" / "os.py").is_file():
        raise SystemExit("python-build-standalone archive: python/python.exe or Lib/os.py missing")
    for pattern in PRUNE:
        for p in py.glob(pattern):
            remove(p)
    for d in sorted(py.rglob("__pycache__"), reverse=True):
        remove(d)
    return py


def install_wheels(site: Path) -> None:
    """The locked wheels, exactly: hashes required, binaries only, no resolver, Windows tags."""
    cmd = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--no-input",
           "--no-deps", "--require-hashes", "--only-binary", ":all:", "--no-compile",
           "--platform", "win_amd64", "--python-version", "3.12", "--implementation", "cp",
           "--abi", "cp312", "--abi", "abi3", "--abi", "none",
           "--target", str(site), "-r", str(LOCK)]
    log("pip      " + " ".join(cmd[3:]))
    subprocess.run(cmd, check=True)
    remove(site / "bin")  # console-script launchers made for the build host; the app never uses them
    for d in sorted(site.rglob("__pycache__"), reverse=True):
        remove(d)


def copy_checked(src: Path, dst: Path, what: str) -> dict:
    """Copy the files listed in src/manifest.json after checking each one's size + SHA-256."""
    man = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
    dst.mkdir(parents=True, exist_ok=True)
    for name, meta in man["files"].items():
        p = src / name
        if not p.is_file() or p.stat().st_size != meta["size_bytes"] or sha256(p) != meta["sha256"]:
            raise SystemExit(f"{what}: {name} is missing or does not match {src / 'manifest.json'}")
        shutil.copy2(p, dst / name)
    shutil.copy2(src / "manifest.json", dst / "manifest.json")
    log(f"checked  {what}: {len(man['files'])} files")
    return man


def unpack_ffmpeg(zp: Path, dst: Path, lic_dir: Path) -> None:
    """bin/*.dll + ffmpeg.exe / ffprobe.exe (renamed so Task Manager and PATH never mix them up) + LICENSE."""
    rename = {"ffmpeg.exe": "clipforge-ffmpeg.exe", "ffprobe.exe": "clipforge-ffprobe.exe"}
    dst.mkdir(parents=True, exist_ok=True)
    lic_dir.mkdir(parents=True, exist_ok=True)
    seen = set()
    with zipfile.ZipFile(zp) as z:
        for info in z.infolist():
            parts = info.filename.split("/")
            if info.is_dir() or len(parts) < 2:
                continue
            name = parts[-1]
            if len(parts) == 3 and parts[1] == "bin" and (name.lower().endswith(".dll") or name in rename):
                target = dst / rename.get(name, name)
            elif len(parts) == 2 and name == "LICENSE.txt":
                target = lic_dir / "LICENSE.txt"
            else:
                continue
            with z.open(info) as s, open(target, "wb") as d:
                shutil.copyfileobj(s, d)
            seen.add(name)
    missing = {"ffmpeg.exe", "ffprobe.exe", "LICENSE.txt"} - seen
    if missing:
        raise SystemExit(f"ffmpeg archive: {sorted(missing)} missing")
    (lic_dir / "SOURCE.txt").write_text(
        f"{FFMPEG['label']}\nLicence: GNU LGPL v3 or later (built with --enable-version3).\n"
        "Corresponding source:\n" + "".join(f"  {u}\n" for u in FFMPEG["source"]), encoding="utf-8")
    log(f"unpacked ffmpeg: {len(list(dst.glob('*.dll')))} DLLs")


def compile_all(py: Path, out: Path) -> list[str]:
    """Pre-compile every .py as checked-hash .pyc: valid whatever file times the installer sets, and an
    edited .py is still picked up (its hash no longer matches). Returns the files that do not compile."""
    failed: list[str] = []
    for f in sorted((py / "Lib").rglob("*.py")):
        try:
            py_compile.compile(str(f), cfile=None, dfile=f.relative_to(out).as_posix(), doraise=True,
                               invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
        except py_compile.PyCompileError:
            failed.append(f.relative_to(out).as_posix())
    return failed


def dist_licences(site: Path) -> list[str]:
    rows = []
    for di in sorted(site.glob("*.dist-info")):
        meta = email.parser.Parser().parsestr((di / "METADATA").read_text(encoding="utf-8", errors="replace"))
        lic = meta.get("License-Expression") or ""
        if not lic:
            classifiers = [c.split("::")[-1].strip() for c in meta.get_all("Classifier") or [] if c.startswith("License ::")]
            lic = "; ".join(classifiers) or (meta.get("License") or "see dist-info").splitlines()[0][:80]
        rows.append(f"  {meta['Name']} {meta['Version']} — {lic}")
    return rows


def write_notices(out: Path, site: Path, yamnet: dict) -> None:
    lic = out / "licenses"
    lic.mkdir(parents=True, exist_ok=True)
    py_lic = sorted((out / "python").glob("LICENSE*"))
    for p in py_lic:
        shutil.copy2(p, lic / f"python-{p.name}")
    text = [
        "ClipForge engine bundle: third-party components",
        "",
        f"{PYTHON['label']} — PSF-2.0 (with OpenSSL, libffi, SQLite, zlib, bzip2, xz: see python/LICENSE*)",
        f"{FFMPEG['label']} — LGPL-3.0-or-later; ffmpeg/ holds the unmodified build; source: licenses/ffmpeg/",
        f"YAMNet (Google, AudioSet) — Apache-2.0 — weights {yamnet.get('source', '')}, converted to ONNX",
        "Caption fonts Montserrat, Cairo, Lalezar — SIL OFL 1.1 (fonts/OFL-*.txt)",
        "",
        "Python packages (licence texts in python/Lib/site-packages/<name>.dist-info/):",
        *dist_licences(site),
        "",
        "Downloaded by the app on first use (not in this installer): faster-whisper model (MIT),",
        "NVIDIA cuBLAS runtime DLLs from the nvidia-cublas-cu12 wheel (NVIDIA EULA).",
    ]
    (lic / "THIRD_PARTY_NOTICES.txt").write_text("\n".join(text) + "\n", encoding="utf-8")


def survey(out: Path) -> dict:
    files = [p for p in out.rglob("*") if p.is_file()]
    longest = max(files, key=lambda p: len(str(p.relative_to(out))))
    rel = str(longest.relative_to(out)).replace("/", "\\")
    return {"files": len(files), "bytes": sum(p.stat().st_size for p in files),
            "longest_path": rel, "longest_installed": len(INSTALL_PREFIX) + len(rel)}


def build(a: argparse.Namespace) -> int:
    if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 12):
        raise SystemExit("run with CPython 3.12: the .pyc files must match the bundled 3.12")
    t0 = time.time()
    out: Path = a.out.resolve()
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    py = unpack_python(fetch(PYTHON, a.cache), out)
    site = py / "Lib" / "site-packages"
    install_wheels(site)
    shutil.copytree(ROOT / "engine" / "clipforge_engine", site / "clipforge_engine",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    unpack_ffmpeg(fetch(FFMPEG, a.cache), out / "ffmpeg", out / "licenses" / "ffmpeg")
    yamnet = copy_checked(a.yamnet, out / "models" / "yamnet", "YAMNet")
    if a.fonts:
        copy_checked(a.fonts, out / "fonts", "fonts")
    else:
        subprocess.run([sys.executable, str(ROOT / "tools" / "fetch_fonts.py"), "--out", str(out / "fonts")],
                       check=True)
        copy_checked(out / "fonts", out / "fonts.check", "fonts")
        shutil.rmtree(out / "fonts.check")
    (out / "profiles").mkdir()
    for p in sorted((ROOT / "engine" / "profiles").glob("*.json")):
        shutil.copy2(p, out / "profiles" / p.name)
    write_notices(out, site, yamnet)
    failed = compile_all(py, out)
    (out / "launch.json").write_text(json.dumps(LAUNCH, indent=1) + "\n", encoding="utf-8")
    info = {"python": PYTHON["label"], "python_sha256": PYTHON["sha256"], "ffmpeg": FFMPEG["label"],
            "ffmpeg_sha256": FFMPEG["sha256"], "lock_sha256": sha256(LOCK),
            "engine_version": _engine_version(), "pyc_not_compiled": failed, **survey(out)}
    (out / "BUNDLE.json").write_text(json.dumps(info, indent=1) + "\n", encoding="utf-8")
    log(json.dumps({k: v for k, v in info.items() if k != "pyc_not_compiled"}, indent=1))
    log(f"pyc: {len(failed)} files do not compile as Python 3.12 (left as source): {failed[:8]}")
    if info["longest_installed"] > MAX_PATH:
        raise SystemExit(f"path too long once installed ({info['longest_installed']} > {MAX_PATH}): "
                         f"{info['longest_path']}")
    log(f"bundle ready in {time.time() - t0:.0f} s: {out}")
    return 0


def _engine_version() -> str:
    for line in (ROOT / "engine" / "clipforge_engine" / "__init__.py").read_text(encoding="utf-8").splitlines():
        if line.startswith("__version__"):
            return line.split("=", 1)[1].strip().strip("\"'")
    return "?"


def test_ffmpeg(a: argparse.Namespace) -> int:
    dst: Path = a.test_ffmpeg.resolve()
    dst.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(fetch(FFMPEG_TEST, a.cache)) as z:
        for info in z.infolist():
            parts = info.filename.split("/")
            if len(parts) == 3 and parts[1] == "bin" and parts[2] in ("ffmpeg.exe", "ffprobe.exe"):
                with z.open(info) as s, open(dst / parts[2], "wb") as d:
                    shutil.copyfileobj(s, d)
    if not ((dst / "ffmpeg.exe").is_file() and (dst / "ffprobe.exe").is_file()):
        raise SystemExit("GPL test ffmpeg: ffmpeg.exe / ffprobe.exe missing in the archive")
    log(f"test ffmpeg (GPL, CI only) ready: {dst}")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, help="bundle folder to (re)create")
    ap.add_argument("--yamnet", type=Path, help="folder made by tools/yamnet_to_onnx.py (has manifest.json)")
    ap.add_argument("--fonts", type=Path, help="folder made by tools/fetch_fonts.py (default: fetch now)")
    ap.add_argument("--cache", type=Path, default=ROOT / ".wincache", help="download cache")
    ap.add_argument("--test-ffmpeg", type=Path, help="unpack the GPL test ffmpeg here instead of building")
    a = ap.parse_args(argv)
    if a.test_ffmpeg:
        return test_ffmpeg(a)
    if not (a.out and a.yamnet):
        ap.error("--out and --yamnet are required to build the bundle")
    return build(a)


if __name__ == "__main__":
    sys.exit(main())
