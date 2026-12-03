"""PREVIEW (docs/02 §4.8), Phase 2 part: per ranked clip a 320×180 JPG at the anchor + a waveform.

- Thumbnail: the frame at the clip's anchor (clamped into the final span), 320×180.
- Waveform JSON: peak per 20 ms of the voice track (mic, else the mix) over [in − 10, out + 10].
- The 960×540 scrub proxy is made in Phase 4 with the Review screen that plays it (nothing reads
  it before then, so P2 does not spend the encode time).
Files: cache/<vod>/previews/<clip_id>/{thumb.jpg, wave.json}.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from .. import log, media
from ..errors import EngineError
from ..util import atomic_write_json
from . import common

_log = log.get("preview")
THUMB = (320, 180)
WAVE_RATE = 8000
WAVE_STEP_S = 0.02
PAD_S = 10.0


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


def run(ctx) -> str:
    name = f"preview_{ctx.job_id}.json"
    rows = common.ranked_clips(ctx)
    track = common.voice_track(ctx)
    duration = float(ctx.vod["duration_s"])
    out: dict[str, Any] = {"clips": {}}
    for k, r in enumerate(rows):
        t_in, t_out = common.final_span(r)
        d = ctx.cache / "previews" / r["id"]
        d.mkdir(parents=True, exist_ok=True)
        t_a = min(max(float(r["anchor_s"]), t_in), t_out)
        thumbnail(ctx, t_a, d / "thumb.jpg")
        entry: dict[str, Any] = {"thumb": f"previews/{r['id']}/thumb.jpg", "anchor_s": t_a}
        if track is not None:
            a, b = max(0.0, t_in - PAD_S), min(duration, t_out + PAD_S)
            pcm = media.decode_audio(ctx.vod["path"], ctx.token, track["index"], a, b - a, rate=WAVE_RATE)
            atomic_write_json(d / "wave.json", {"t0_s": a, "step_s": WAVE_STEP_S,
                                                "peaks": peaks(pcm, int(WAVE_RATE * WAVE_STEP_S))})
            entry["wave"] = f"previews/{r['id']}/wave.json"
        out["clips"][r["id"]] = entry
        ctx.progress(100.0 * (k + 1) / max(1, len(rows)))
    atomic_write_json(ctx.cache / name, out)
    return name
