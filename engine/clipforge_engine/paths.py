"""Where the engine keeps its data (docs/02 §8 'Folders').

Windows: %LOCALAPPDATA%\\com.tendigital.clipforge = the app's own data folder (Tauri app-local-data,
passed as --data-dir; the uninstaller's "delete app data" box removes exactly this folder). The
program itself installs to %LOCALAPPDATA%\\ClipForge, so data never sits inside the program folder.
Linux (dev / CI): $XDG_DATA_HOME/ClipForge. `CLIPFORGE_HOME` or `--data-dir` override both.
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent
#: Game profiles ship next to the package (engine/profiles/). The Windows bundle keeps them in its own
#: folder and the app passes CLIPFORGE_PROFILES / CLIPFORGE_FONTS (tools/win/build_bundle.py → launch.json).
DEFAULT_PROFILES_DIR = ENGINE_DIR.parent / "profiles"
#: Fonts for burned-in captions (fetched by tools/fetch_fonts.py, git-ignored).
DEFAULT_FONTS_DIR = ENGINE_DIR.parent / "assets" / "fonts"


#: Must equal "identifier" in app/src-tauri/tauri.conf.json (tests/unit/test_paths.py checks it).
APP_ID = "com.tendigital.clipforge"


def default_root() -> Path:
    env = os.environ.get("CLIPFORGE_HOME")
    if env:
        return Path(env)
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / APP_ID
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "ClipForge"


@dataclass(frozen=True)
class Paths:
    root: Path
    profiles_dir: Path = DEFAULT_PROFILES_DIR
    fonts_dir: Path = DEFAULT_FONTS_DIR

    @classmethod
    def make(cls, root: str | os.PathLike | None = None, profiles_dir: str | os.PathLike | None = None) -> "Paths":
        p = cls(Path(root) if root else default_root(),
                Path(profiles_dir) if profiles_dir else Path(os.environ.get("CLIPFORGE_PROFILES") or DEFAULT_PROFILES_DIR),
                Path(os.environ.get("CLIPFORGE_FONTS") or DEFAULT_FONTS_DIR))
        for d in (p.root, p.models, p.cache, p.logs, p.marks.parent):
            d.mkdir(parents=True, exist_ok=True)
        return p

    @property
    def db(self) -> Path:
        return self.root / "clipforge.db"

    @property
    def models(self) -> Path:
        return self.root / "models"

    @property
    def cache(self) -> Path:
        return self.root / "cache"

    @property
    def logs(self) -> Path:
        return self.root / "logs"

    @property
    def marks(self) -> Path:
        return self.root / "marks" / "marks.jsonl"

    def cache_for(self, fingerprint: str) -> Path:
        """cache\\<fingerprint>\\ — the hex part of 'sha256:<hex>'."""
        return self.cache / fingerprint.split(":", 1)[-1]

    def poster_for(self, fingerprint: str) -> Path:
        """The recording's picture (stages/ingest.make_poster), made by `vod.add`."""
        return self.cache_for(fingerprint) / "poster.jpg"
