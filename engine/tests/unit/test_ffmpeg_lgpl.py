"""The shipped ffmpeg is LGPL (docs/02 §15: no --enable-gpl), but the dev and CI ffmpeg is GPL, so a GPL-only
filter passes every Linux test and fails that stage on the user's PC. P2's layout C used boxblur and eq; the
Windows smoke test caught boxblur. These tests keep every GPL-only filter out of the engine's graphs."""

from __future__ import annotations

import ast
import re
import subprocess
from pathlib import Path

import clipforge_engine
from clipforge_engine import media
from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.procs import CancelToken
from clipforge_engine.profiles import Registry
from clipforge_engine.stages import render as R

from ..conftest import needs_ffmpeg

#: Every `<name>_filter_deps="gpl"` in FFmpeg's configure at the pinned build (n8.1.3-27-g8dca1586f4).
GPL_ONLY = frozenset({
    "blackframe", "boxblur", "boxblur_opencl", "colormatrix", "cover_rect", "cropdetect", "delogo", "eq",
    "find_rect", "fspp", "histeq", "hqdn3d", "interlace", "kerndeint", "mcdeint", "mpdecimate", "mptestsrc",
    "nnedi", "owdenoise", "perspective", "phase", "pp7", "pullup", "repeatfields", "sab", "signature",
    "smartblur", "spp", "stereo3d", "super2xsai", "tinterlace", "uspp", "vaguedenoiser"})
#: A name where a filtergraph puts a filter: at the start or after , ; ] or a space, before = , ; [ or the end.
FILTER_AT = re.compile(r"(?:^|[,;\]\s])([a-z][a-z0-9_]+)(?=[=,;\[]|$)")
VERT = Registry(DEFAULT_PROFILES_DIR).get("generic").tuning["render"]["vertical"]


def _filters_in(s: str) -> set[str]:
    """Filter names in a filtergraph string. A lone word ("phase", "format") is a key, not a graph."""
    if not re.search(r"[=,;\[]", s):
        return set()
    return {m.group(1) for m in FILTER_AT.finditer(s)}


def _strings(path: Path):
    """Every string literal in a module, f-string pieces included."""
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            yield node.value
        elif isinstance(node, ast.JoinedStr):
            yield from (v.value for v in node.values if isinstance(v, ast.Constant) and isinstance(v.value, str))


def test_no_engine_string_names_a_gpl_only_filter():
    root = Path(clipforge_engine.__file__).parent
    hits = sorted(f"{p.relative_to(root)}: {name}" for p in root.rglob("*.py") for s in _strings(p)
                  for name in _filters_in(s) & GPL_ONLY)
    assert hits == []


def test_every_export_graph_is_lgpl_and_layout_c_keeps_its_look():
    for fmt in ("16x9", "9x16"):
        for layout in ("A", "C"):
            graph, _, _ = R.video_chain(fmt, layout, 1280, 720, 0.5, VERT)
            used = _filters_in(graph)
            assert used and not used & GPL_ONLY, (fmt, layout, sorted(used & GPL_ONLY))
    graph, *_ = R.video_chain("9x16", "C", 1280, 720, 0.5, VERT)
    r, rc = int(VERT["c_blur_radius"]), max(1, int(VERT["c_blur_radius"]) // 2)
    # boxblur power 2 = two box passes per plane (luma r, chroma r / 2); the darken comes off the luma only
    assert graph.count(f"avgblur=sizeX={r}:planes=1") == 2 and graph.count(f"avgblur=sizeX={rc}:planes=6") == 2
    assert f"lutyuv=y='clip(val-{round(255 * VERT['c_darken'])},0,255)'" in graph


@needs_ffmpeg
def test_layout_c_graph_runs_in_ffmpeg(tmp_path):
    graph, ow, oh = R.video_chain("9x16", "C", 1280, 720, 0.5, VERT)
    out = tmp_path / "c.png"
    r = subprocess.run(media.ffmpeg_base() + ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=1",
                                              "-filter_complex", graph.replace("[vb]", "[v]"), "-map", "[v]",
                                              "-frames:v", "1", "-y", str(out)], capture_output=True)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-400:]
    probe = media.ffprobe_json(str(out), CancelToken())
    v = next(s for s in probe["streams"] if s["codec_type"] == "video")
    assert (v["width"], v["height"]) == (ow, oh)



def test_montage_filters_are_lgpl_and_in_the_bundle_smoke_list():
    """T3 (docs/05 §8.8): every filter the montage graph, its chunks, the sprite overlay and the mixer
    use is LGPL and checked on the shipped ffmpeg by tools/win/smoke_bundle.py."""
    import importlib.util
    import json as _json

    from clipforge_engine import mixer, timeline
    from clipforge_engine.core import load_catalog
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("smoke_bundle", root / "tools" / "win" / "smoke_bundle.py")
    smoke = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(smoke)
    cat = load_catalog()
    used: set[str] = set()
    for kind in timeline.kinds_by_id(cat).values():
        used |= _filters_in(timeline.chunk_graph(kind, 4, 30, 1, 640, 360, catalog=cat, tag="t1"))
    lay = {"clip": "c", "srcIn": 1.0, "speed": 1.5, "crop": {"x": 0, "y": 0, "w": 640, "h": 360}}
    part = timeline.layer_part(lay, 8, 0, 30, 1)
    used |= _filters_in(timeline.pick_chain(part, 1080, 1920, 30, 1, "5:5:0.6:5:5:0.0", True))
    used |= _filters_in(timeline.pick_chain(part, 1080, 1920, 30, 1, None, False))
    used |= _filters_in(timeline.black_chain(4, 64, 64, 30, 1))
    a = {"oversample": 4, "limit": 0.79, "attack_ms": 5, "release_ms": 50}
    used |= _filters_in(mixer.loud_chain(-1.0, a)) | {"ebur128"}
    used |= {"overlay", "concat", "fps", "scale", "format"}            # build_video's own tail
    assert not used & GPL_ONLY
    assert used <= smoke.FILTERS, sorted(used - smoke.FILTERS)
    assert set(cat["filters"]["lgpl_new"]) <= smoke.FILTERS and set(cat["filters"]["lgpl_proven"]) <= smoke.FILTERS
    assert set(cat["filters"]["demuxers_new"]) <= smoke.DEMUXERS
    assert set(cat["filters"]["decoders_new"]) <= smoke.DECODERS
    assert set(cat["filters"]["gpl_forbidden"]) <= GPL_ONLY | {"cover_rect"}
    assert _json.loads(smoke.CATALOG.read_text(encoding="utf-8"))["schema"] == cat["schema"]


def test_smoke_reads_xfade_names_from_ffmpeg_help():
    import importlib.util
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("smoke_bundle", root / "tools" / "win" / "smoke_bundle.py")
    smoke = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(smoke)
    text = ("xfade AVOptions:\n   transition        <int>        ..FV....... set cross fade transition (default fade)\n"
            "     custom          -1           ..FV....... custom transition\n"
            "     fade            0            ..FV....... fade transition\n"
            "     wipeleft        1            ..FV....... wipeleft transition\n"
            "   duration          <duration>   ..FV....... set cross fade duration (default 1)\n")
    cls = next(v for v in vars(smoke).values() if isinstance(v, type) and hasattr(v, "xfade_names"))
    assert cls.xfade_names(text) == {"custom", "fade", "wipeleft"}
