"""T4 preview (docs/05 §9.1 "Preview"): proxy_game.m4a, the game-only track, only when INGEST found a
separate mic track. The ffmpeg run is captured, not executed."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from clipforge_engine import encoders
from clipforge_engine.stages import preview, render


class _Token:
    def __init__(self):
        self.args: list[list[str]] = []

    def run(self, args, timeout=None):
        self.args.append(list(args))
        for a in args:
            if a.endswith(".part"):
                Path(a).write_bytes(b"x")
        return SimpleNamespace(returncode=0, stderr=b"")


def _ctx(tmp_path: Path) -> SimpleNamespace:
    tuning = {"preview": {"pad_s": 2.0, "proxy_height": 540, "proxy_mbps": 2.0, "audio_kbps": 128},
              "render": {"encoders": ["h264_mf"], "gop_s": 2.0, "maxrate_x": 1.5, "bufsize_x": 2.0}}
    return SimpleNamespace(profile=SimpleNamespace(tuning=tuning), vod={"duration_s": 60.0, "path": "v.mkv",
                           "fps_num": 30, "fps_den": 1}, cache=tmp_path, paths=None, token=_Token())


def _make(monkeypatch, tmp_path, inputs):
    monkeypatch.setattr(encoders, "choose", lambda *a: "h264_mf")
    monkeypatch.setattr(encoders, "video_args", lambda *a: ["-c:v", "h264_mf"])
    monkeypatch.setattr(render, "audio_plan", lambda ctx: {"inputs": inputs, "rate": 48000})
    ctx = _ctx(tmp_path)
    info = preview.make_proxy(ctx, {"id": "c_1", "in_s": 10.0, "out_s": 20.0})
    return ctx, info


def test_a_separate_mic_track_gets_a_game_only_proxy(monkeypatch, tmp_path):
    ctx, info = _make(monkeypatch, tmp_path, [(1, 0.0), (0, -3.0)])
    args = ctx.token.args[0]
    i = args.index("0:a:0")                                    # the game track (audio index 0) on its own
    assert args[i - 1] == "-map" and args[i + 1] == "-vn" and args[-1].endswith(".part")
    assert info["game"] == "proxy_game.m4a" and info["v"] == preview.PROXY_V == 3
    assert preview.game_proxy_file(tmp_path, "c_1").exists()
    assert not list((tmp_path / "previews" / "c_1").glob("*.part"))
    assert json.loads((tmp_path / "previews" / "c_1" / "proxy.json").read_text())["game"] == "proxy_game.m4a"


def test_one_mixed_track_gets_none(monkeypatch, tmp_path):
    preview.game_proxy_file(tmp_path, "c_1").parent.mkdir(parents=True)
    preview.game_proxy_file(tmp_path, "c_1").write_bytes(b"old")
    ctx, info = _make(monkeypatch, tmp_path, [(0, 0.0)])
    assert info["game"] is None and "-vn" not in ctx.token.args[0]
    assert not preview.game_proxy_file(tmp_path, "c_1").exists()
    assert preview.game_index(None) is None and preview.game_index({"inputs": [(2, 0.0), (0, -3.0)]}) == 0
