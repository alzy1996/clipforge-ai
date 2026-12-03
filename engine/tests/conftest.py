"""Shared fixtures. Media fixtures are synthetic, made by ffmpeg on the fly — no real VODs in git."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from clipforge_engine.core import Core
from clipforge_engine.paths import Paths

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
needs_ffmpeg = pytest.mark.skipif(not HAVE_FFMPEG, reason="ffmpeg/ffprobe not on PATH")


@pytest.fixture()
def paths(tmp_path: Path) -> Paths:
    return Paths.make(tmp_path / "data")


@pytest.fixture()
def core(paths: Paths):
    c = Core(paths)
    yield c
    c.shutdown()


def ffmpeg(*args: str) -> None:
    r = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y", *args], capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode("utf-8", "replace"))


@pytest.fixture(scope="session")
def media_dir(tmp_path_factory) -> Path:
    return tmp_path_factory.mktemp("media")


@pytest.fixture(scope="session")
def hd2_like_vod(media_dir: Path) -> Path:
    """20 s, 1280×720, 30 fps, keyframe every 1 s, 3 audio tracks like VOD #1:
    track 0 = programme sound, track 1 = silent, track 2 = identical copy of track 0."""
    if not HAVE_FFMPEG:
        pytest.skip("ffmpeg missing")
    out = media_dir / "HELLDIVERS 2_04-12-2024_8-56-29-913.mp4"
    if not out.exists():
        ffmpeg("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=20",
               "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=20,volume=0.05,"
                                    "aformat=channel_layouts=stereo",
               "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
               "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "1:a", "-t", "20",
               "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0",
               "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", str(out))
    return out


@pytest.fixture(scope="session")
def yamnet_dir() -> Path:
    """Converted YAMNet (tools/yamnet_to_onnx.py). Tests that need it skip when it is missing."""
    d = os.environ.get("CLIPFORGE_YAMNET_DIR")
    if not d or not (Path(d) / "manifest.json").exists():
        pytest.skip("YAMNet not available: build it with tools/yamnet_to_onnx.py and set CLIPFORGE_YAMNET_DIR")
    return Path(d)
