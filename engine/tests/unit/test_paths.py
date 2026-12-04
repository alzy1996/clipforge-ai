"""Folder contract between the engine, the Tauri shell and the Windows bundle (docs/02 §8, §15).

The engine's Windows default must be the folder Tauri gives the app (app_local_data_dir =
%LOCALAPPDATA%\\<identifier>): the uninstaller's "delete app data" box removes exactly that folder,
and the program installs to %LOCALAPPDATA%\\<productName>, so the two must never be the same.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

from clipforge_engine import paths

ROOT = Path(__file__).resolve().parents[3]
TAURI_CONF = ROOT / "app" / "src-tauri" / "tauri.conf.json"
ENGINE_SRC = ROOT / "engine" / "clipforge_engine"

_spec = importlib.util.spec_from_file_location("build_bundle", ROOT / "tools" / "win" / "build_bundle.py")
build_bundle = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build_bundle)


def _as_windows(monkeypatch) -> None:
    monkeypatch.delenv("CLIPFORGE_HOME", raising=False)
    monkeypatch.setattr(sys, "platform", "win32")


def test_windows_default_is_the_app_data_folder(monkeypatch, tmp_path):
    _as_windows(monkeypatch)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert paths.default_root() == tmp_path / "com.tendigital.clipforge"


def test_windows_default_without_localappdata(monkeypatch, tmp_path):
    _as_windows(monkeypatch)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))  # Path.home() on Linux
    monkeypatch.setenv("USERPROFILE", str(tmp_path))  # Path.home() on Windows
    assert paths.default_root() == tmp_path / "AppData" / "Local" / paths.APP_ID


def test_clipforge_home_overrides_the_default(monkeypatch, tmp_path):
    _as_windows(monkeypatch)
    monkeypatch.setenv("CLIPFORGE_HOME", str(tmp_path / "custom"))
    assert paths.default_root() == tmp_path / "custom"


def test_tauri_identifier_and_install_folder():
    conf = json.loads(TAURI_CONF.read_text(encoding="utf-8"))
    assert conf["identifier"] == paths.APP_ID
    # Program folder (%LOCALAPPDATA%\<productName>) and data folder (%LOCALAPPDATA%\<identifier>) differ.
    assert conf["productName"] != conf["identifier"]
    assert conf["bundle"]["windows"]["nsis"]["installMode"] == "currentUser"


def test_asset_scope_is_the_engine_cache(tmp_path):
    """Thumbnails and proxies reach the UI through the asset protocol; nothing else may."""
    conf = json.loads(TAURI_CONF.read_text(encoding="utf-8"))
    p = paths.Paths.make(tmp_path / "data")
    rel = p.cache.relative_to(p.root).as_posix()
    assert conf["app"]["security"]["assetProtocol"]["scope"] == [f"$APPLOCALDATA/{rel}/**"]


def test_launch_contract_matches_the_engine(monkeypatch, tmp_path):
    """launch.json (written by build_bundle.py, read by the shell and the smoke test) only uses a
    switch and environment variables the engine really reads: set each one, see the engine use it."""
    from clipforge_engine import media, models

    launch = build_bundle.LAUNCH
    assert f'"{launch["data_dir_flag"]}"' in (ENGINE_SRC / "__main__.py").read_text(encoding="utf-8")
    assert launch["args"][-2:] == ["-m", "clipforge_engine"]

    resolvers = {
        "CLIPFORGE_FFMPEG": lambda p: Path(media.find_tool("ffmpeg")),
        "CLIPFORGE_FFPROBE": lambda p: Path(media.find_tool("ffprobe")),
        "CLIPFORGE_PROFILES": lambda p: p.profiles_dir,
        "CLIPFORGE_FONTS": lambda p: p.fonts_dir,
        "CLIPFORGE_YAMNET_DIR": lambda p: models.yamnet_dir(p),
    }
    # A new launch.json variable needs a resolver here, so this test keeps covering all of them.
    assert set(launch["env_paths"]) == set(resolvers)
    for name in resolvers:
        monkeypatch.setenv(name, str(tmp_path / "bundle" / name))
    p = paths.Paths.make(tmp_path / "data")
    for name, resolve in resolvers.items():
        assert resolve(p) == tmp_path / "bundle" / name, name
