"""PREVIEW (docs/02 §4.8), Phase 2 part: per ranked clip a 320×180 JPG at the anchor + a waveform.

- Thumbnail: the frame at the clip's anchor (clamped into the final span), 320×180.
- Waveform JSON: peak per 20 ms of the voice track (mic, else the mix) over [in − 10, out + 10].
- Jobs started by the app (`options.proxies`) also get a 540p H.264 + AAC proxy per clip over
  [in − pad, out + pad] for the Review player (docs/02 §7.1): the app's web view can't play every
  VOD (MKV, HEVC, several audio tracks). Same encoder chain as RENDER, 1-s GOP for quick seeking.
  The command line skips it (nothing plays it there).
Files: cache/<vod>/previews/<clip_id>/{thumb.jpg, wave.json, proxy.mp4, proxy.json}.
"""

from __future__ import annotations

from typing import Any

import numpy as np

import json
import os
from pathlib import Path

from .. import encoders, log, media
from ..errors import EngineError
from ..util import atomic_write_json, new_id
from . import common, render

_log = log.get("preview")
THUMB = (320, 180)
WAVE_RATE = 8000
WAVE_STEP_S = 0.02
PAD_S = 10.0  # fallback when a profile has no tuning.preview.pad_s


def thumbnail(ctx, t: float, dst) -> None:
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-ss", f"{max(0.0, t):.3f}", "-i", ctx.vod["path"],
                                  "-frames:v", "1", "-vf", f"scale={THUMB[0]}:{THUMB[1]}:flags=lanczos",
                                  "-q:v", "3", str(dst)]
    r = ctx.token.run(args, timeout=120)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "thumbnail"}, detail=r.stderr.decode("utf-8", "replace")[-400:])


def peaks(pcm: np.ndarray, step: int) -> list[float]:
    n = pcm.size // step
    if n == 0:
        return []
    return [round(float(x), 3) for x in np.abs(pcm[:n * step]).reshape(n, step).max(axis=1)]


def proxy_files(cache: Path, clip_id: str) -> tuple[Path, Path]:
    d = cache / "previews" / clip_id
    return d / "proxy.mp4", d / "proxy.json"


def read_proxy(cache: Path, clip_id: str) -> dict[str, Any] | None:
    """The proxy's sidecar ({t0_s, duration_s, span, height, encoder}) when proxy.mp4 exists."""
    mp4, meta = proxy_files(cache, clip_id)
    if not (mp4.exists() and meta.exists()):
        return None
    try:
        return json.loads(meta.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def make_proxy(ctx, r: dict[str, Any]) -> dict[str, Any]:
    """540p proxy of one clip over [in − pad, out + pad]. Written to a temp name, then renamed, so a
    half-made proxy never replaces a good one (clip.preview may run beside the heavy lane)."""
    tun = ctx.profile.tuning["preview"]
    rcfg = ctx.profile.tuning["render"]
    t_in, t_out = common.final_span(r)
    duration = float(ctx.vod["duration_s"])
    a, b = max(0.0, t_in - float(tun["pad_s"])), min(duration, t_out + float(tun["pad_s"]))
    rate = common.fps(ctx)
    height = int(tun["proxy_height"])
    enc = encoders.choose(ctx.paths, list(rcfg["encoders"]), ctx.token)
    cfg = {**rcfg, "gop_s": 1.0}
    bps = int(float(tun["proxy_mbps"]) * 1_000_000)
    plan = render.audio_plan(ctx)
    graph = f"[0:v:0]scale=-2:{height}:flags=bilinear,setsar=1[v]"
    if plan is not None:
        graph += ";" + render.mix_graph(plan, "mx") + f";[mx]aresample={plan['rate']}[a]"
    mp4, meta = proxy_files(ctx.cache, r["id"])
    mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp = mp4.with_name(f"proxy.{new_id('t')}.part")
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", ctx.vod["path"],
                                  "-filter_complex", graph, "-map", "[v]"]
    if plan is not None:
        args += ["-map", "[a]", "-c:a", "aac", "-b:a", f"{int(tun['audio_kbps'])}k", "-ac", "2"]
    args += [*encoders.video_args(enc, bps, rate, cfg), "-fps_mode", "cfr", "-r", f"{rate:.6g}",
             "-movflags", "+faststart", "-f", "mp4", str(tmp)]
    try:
        res = ctx.token.run(args, timeout=1800)
        if res.returncode != 0:
            raise EngineError("FFMPEG_FAILED", {"step": "proxy"}, detail=res.stderr.decode("utf-8", "replace")[-600:])
        os.replace(tmp, mp4)
    finally:
        if tmp.exists():
            tmp.unlink()
    info = {"t0_s": round(a, 3), "duration_s": round(b - a, 3), "span": [t_in, t_out], "height": height,
            "encoder": enc}
    atomic_write_json(meta, info)
    return info


def run(ctx) -> str:
    name = f"preview_{ctx.job_id}.json"
    rows = common.ranked_clips(ctx)
    track = common.voice_track(ctx)
    duration = float(ctx.vod["duration_s"])
    pad = float(ctx.profile.tuning.get("preview", {}).get("pad_s", PAD_S))
    proxies = bool(ctx.options.get("proxies"))
    out: dict[str, Any] = {"clips": {}}
    for k, r in enumerate(rows):
        t_in, t_out = common.final_span(r)
        d = ctx.cache / "previews" / r["id"]
        d.mkdir(parents=True, exist_ok=True)
        t_a = min(max(float(r["anchor_s"]), t_in), t_out)
        thumbnail(ctx, t_a, d / "thumb.jpg")
        entry: dict[str, Any] = {"thumb": f"previews/{r['id']}/thumb.jpg", "anchor_s": t_a}
        if track is not None:
            a, b = max(0.0, t_in - pad), min(duration, t_out + pad)
            pcm = media.decode_audio(ctx.vod["path"], ctx.token, track["index"], a, b - a, rate=WAVE_RATE)
            atomic_write_json(d / "wave.json", {"t0_s": a, "step_s": WAVE_STEP_S,
                                                "peaks": peaks(pcm, int(WAVE_RATE * WAVE_STEP_S))})
            entry["wave"] = f"previews/{r['id']}/wave.json"
        if proxies:
            entry["proxy"] = {**make_proxy(ctx, r), "file": f"previews/{r['id']}/proxy.mp4"}
        out["clips"][r["id"]] = entry
        ctx.progress(100.0 * (k + 1) / max(1, len(rows)))
    atomic_write_json(ctx.cache / name, out)
    return name
