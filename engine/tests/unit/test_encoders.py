"""Encoder choice (docs/02 §12): the test encode uses the export's own video arguments.

Windows CI run 4: the old test (`-c:v h264_mf` and nothing else) passed h264_mf on the GPU-less runner,
and then every proxy and export failed on `-profile:v high`, which h264_mf does not take."""

from __future__ import annotations

import json
import subprocess
import sys

import pytest

from clipforge_engine import encoders, hardware, media
from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.procs import CancelToken
from clipforge_engine.profiles import Registry

from ..conftest import needs_ffmpeg

REN = Registry(DEFAULT_PROFILES_DIR).get("generic").tuning["render"]


def test_every_encoder_is_tested_with_the_arguments_an_export_uses():
    for name in REN["encoders"]:
        args = encoders.probe_args(name, REN)
        va = encoders.video_args(name, encoders.PROBE_BPS, encoders.PROBE_FPS, REN)
        i = args.index("-c:v")
        assert args[i:i + len(va)] == va, name
        assert args[-3:] == ["-f", "null", "-"]


def test_high_profile_is_spelled_the_way_each_encoder_takes_it():
    for name in REN["encoders"]:
        args = encoders.video_args(name, 8_000_000, 30.0, REN)
        assert args[args.index("-profile:v") + 1] == ("100" if name == "h264_mf" else "high"), name


class _FixedVersion:
    """Stands in for the CancelToken in build_key: a fixed `ffmpeg -version`."""

    def run(self, args, timeout=None, **kw):
        return subprocess.CompletedProcess(args, 0, b"ffmpeg version test\n", b"")


def test_the_cache_key_changes_when_the_test_arguments_change(monkeypatch):
    monkeypatch.setattr(hardware, "nvidia_gpus", lambda *a, **k: [])
    order = list(REN["encoders"])
    key = encoders.build_key(order, REN, _FixedVersion())
    assert key == encoders.build_key(order, dict(REN), _FixedVersion())
    assert key != encoders.build_key(order, {**REN, "x264_preset": "slow"}, _FixedVersion())
    monkeypatch.setattr(encoders, "PROFILE_HIGH", {})  # the run-4 arguments: an old cache is tested again
    assert key != encoders.build_key(order, REN, _FixedVersion())


def test_choose_takes_the_first_encoder_that_passes_and_caches_it(paths, monkeypatch):
    tried: list[str] = []

    def probe(name, cfg, token):
        tried.append(name)
        return name == "h264_mf"

    monkeypatch.setattr(encoders, "probe", probe)
    monkeypatch.setattr(encoders, "build_key", lambda order, cfg, token: "k1")
    assert encoders.choose(paths, REN, CancelToken()) == "h264_mf"
    assert tried == ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf"]
    saved = json.loads((paths.root / "encoders.json").read_text(encoding="utf-8"))
    assert saved["encoder"] == "h264_mf" and saved["tested"] == {n: n == "h264_mf" for n in tried}
    tried.clear()
    assert encoders.choose(paths, REN, CancelToken()) == "h264_mf" and tried == []  # cached
    monkeypatch.setattr(encoders, "build_key", lambda order, cfg, token: "k2")  # other ffmpeg, driver or args
    assert encoders.choose(paths, REN, CancelToken()) == "h264_mf"
    assert tried == ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf"]  # tested again


@needs_ffmpeg
def test_a_real_test_encode_passes_with_the_export_arguments(paths):
    """Whatever this ffmpeg has (libx264 on Linux CI, h264_mf on the Windows runner), the encoder it
    chooses takes the full export arguments."""
    name = encoders.choose(paths, REN, CancelToken())
    assert encoders.probe(name, REN, CancelToken())


@needs_ffmpeg
@pytest.mark.skipif(sys.platform != "win32", reason="Media Foundation is Windows only")
def test_h264_mf_takes_the_export_arguments_and_writes_high_profile(tmp_path):
    out = tmp_path / "mf.mp4"
    args = encoders.probe_args("h264_mf", REN)[:-3] + ["-f", "mp4", str(out)]
    r = CancelToken().run(args, timeout=60)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-600:]
    probe = media.ffprobe_json(str(out), CancelToken())
    v = next(s for s in probe["streams"] if s["codec_type"] == "video")
    assert (v["codec_name"], v.get("profile")) == ("h264", "High")
