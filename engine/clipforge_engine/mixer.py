"""The montage's sound (docs/05 §8.8 "Audio once"): the plan's audio spans mixed sample-accurately in
numpy, then the measured loudness loop of stages/render.py on that one file → `audio.m4a`, which every
format stream-copies.

- **Tracks and gains:** `render.audio_plan(ctx)`, T2's real export mix (mic 0 dB + game −3 dB, or the one
  track), summed like `amix normalize=0`.
- **Decode:** stereo at 44,100 Hz from ``t0 = max(0, srcTime − 0.25)`` (written to the microsecond),
  sliced at ``round((srcTime − t0) × 44100)``. Not `media.decode_audio` (mono, millisecond start).
- **Placement:** frame f sits at ``round(f × den / num × 44100)`` samples (half up, in integers).
- **Gains:** the span's gain (the item volume) × its equal-power fades (`qsin`: fade in = sin(q·π/2),
  fade out = cos(q·π/2), q over the fade's frames, like plan.ts `soundGain`) × a 5 ms ramp at every span
  edge (no clicks).
- **Speed ≠ 1** (T4, docs/05 §9 "one sound rule"): a span with ``speed ≠ 1`` or a ramp (``src``: the VOD
  second at every frame edge) plays the **game-only track** varispeed (resampled along the time map,
  pitch follows speed, like film slow motion); the voice and the mixed track are muted. The game-only
  track exists only when INGEST found a separate mic track (render.audio_plan gives
  [(voice, 0 dB), (game, game dB)]); otherwise the span is silent.
- **Loudness:** gain → aresample 176,400 → alimiter −2 dBFS → aresample 44,100 → AAC 192 k → measure;
  ≤ 4 passes; −14 ± 0.5 LUFS, true peak ≤ −1 dBTP.
"""

from __future__ import annotations

import math
import shutil
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import log, media
from .errors import EngineError
from .procs import CancelToken

_log = log.get("mixer")
#: The montage's sample rate (docs/05 decision 19).
SR = 44100
#: Decode starts this long before a span's first sample, so the seek never lands late.
PRE_ROLL_S = 0.25
#: The ramp at every span edge (no clicks at a hard cut).
EDGE_RAMP_S = 0.005
#: A mix quieter than this (integrated LUFS) is silence: no loudness passes, and the QC does not ask
#: for −14 LUFS (render.loudness_loop uses the same floor).
SILENT_LUFS = -69.0

#: decode(audio_index, t0_s, dur_s) → (n, 2) float32 stereo at SR, first sample at t0.
Decode = Callable[[int, float, float], np.ndarray]


def sample_of(f: int, num: int, den: int) -> int:
    """The first sample of timeline frame f: round(f × den / num × SR), half up, in integers."""
    return (2 * f * den * SR + num) // (2 * num)


def span_envelope(a: dict[str, Any], num: int, den: int, length: int) -> np.ndarray:
    """Per-sample gain of one audio span (float64): gain × qsin fades × the 5 ms edge ramps."""
    i = np.arange(length, dtype=np.float64)
    fpos = i * num / (den * SR)            # frames since the span's f0
    span = a["f1"] - a["f0"]
    g = np.full(length, float(a["gain"]), dtype=np.float64)
    if a.get("curve") == "qsin":
        fi, fo = int(a["fadeIn"]), int(a["fadeOut"])
        if fi > 0:
            g *= np.sin(np.clip(fpos / fi, 0.0, 1.0) * math.pi / 2)
        if fo > 0:
            g *= np.cos(np.clip((fpos - (span - fo)) / fo, 0.0, 1.0) * math.pi / 2)
    ramp = min(length // 2, int(round(EDGE_RAMP_S * SR)))
    if ramp > 0:
        r = (np.arange(ramp, dtype=np.float64) + 0.5) / ramp
        g[:ramp] *= r
        g[length - ramp:] *= r[::-1]
    return g


def gain_at(a: dict[str, Any], f: float) -> float:
    """plan.ts `soundGain` (without the edge ramp): the span's gain at fractional timeline frame f."""
    g = float(a["gain"])
    if a.get("curve") == "qsin":
        if a["fadeIn"] > 0 and f < a["f0"] + a["fadeIn"]:
            g *= math.sin(min(1.0, max(0.0, (f - a["f0"]) / a["fadeIn"])) * math.pi / 2)
        if a["fadeOut"] > 0 and f >= a["f1"] - a["fadeOut"]:
            g *= math.cos(min(1.0, max(0.0, (f - (a["f1"] - a["fadeOut"])) / a["fadeOut"])) * math.pi / 2)
    return g


def is_varispeed(a: dict[str, Any]) -> bool:
    """A span played at speed ≠ 1 somewhere (constant or ramp): voice and mix muted (timeMap.isVarispeed)."""
    return a.get("src") is not None or float(a.get("speed", 1.0)) != 1.0


def game_track(tracks: list[tuple[int, float]]) -> tuple[int, float] | None:
    """The game-only track of render.audio_plan's list: the second of [(voice), (game)]; None when the
    recording has one (mixed) track."""
    return tracks[1] if len(tracks) == 2 else None


def src_times(a: dict[str, Any], num: int, den: int, length: int) -> np.ndarray:
    """The VOD second each output sample of a span reads (float64): along `src` (linear between frame
    edges) for a ramp, else srcIn + t·speed."""
    fpos = np.arange(length, dtype=np.float64) * num / (den * SR)      # frames since f0
    if a.get("src") is not None:
        edges = np.asarray(a["src"], dtype=np.float64)
        return np.interp(fpos, np.arange(len(edges), dtype=np.float64), edges)
    return float(a["srcIn"]) + fpos * den / num * float(a.get("speed", 1.0))


def resample(pcm: np.ndarray, t0: float, times: np.ndarray) -> np.ndarray:
    """Linear interpolation of (n, 2) PCM whose first sample is at t0, at the given seconds (0 outside)."""
    pos = (times - t0) * SR
    idx = np.arange(len(pcm), dtype=np.float64)
    out = np.zeros((len(times), 2), dtype=np.float64)
    if len(pcm) == 0:
        return out
    for c in range(2):
        out[:, c] = np.interp(pos, idx, pcm[:, c].astype(np.float64), left=0.0, right=0.0)
    return out


def mix(plan: dict[str, Any], tracks: list[tuple[int, float]], decode: Decode,
        check: Callable[[], None] | None = None) -> np.ndarray:
    """The plan's sound as (samples, 2) float32 at SR, `sample_of(frames)` samples long. `tracks` =
    [(audio index, dB)] from render.audio_plan; `decode` reads one track's excerpt. Varispeed spans use
    the game-only track alone (or nothing)."""
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    total = sample_of(plan["frames"], num, den)
    out = np.zeros((total, 2), dtype=np.float64)
    for a in plan["audio"]:
        if check is not None:
            check()
        s0, s1 = sample_of(a["f0"], num, den), sample_of(a["f1"], num, den)
        length = s1 - s0
        if length <= 0:
            continue
        if is_varispeed(a):
            game = game_track(tracks)
            if game is None:
                continue                                    # voice and mix muted: silence
            times = src_times(a, num, den, length)
            t0 = round(max(0.0, float(times.min()) - PRE_ROLL_S) * SR) / SR     # on the sample grid
            pcm = decode(game[0], t0, float(times.max()) - t0 + 0.05)
            seg = resample(pcm, t0, times) * (10.0 ** (game[1] / 20.0))
            out[s0:s1] += seg * span_envelope(a, num, den, length)[:, None]
            continue
        src = float(a["srcIn"])
        t0 = max(0.0, src - PRE_ROLL_S)
        off = int(round((src - t0) * SR))
        dur = (off + length) / SR + 0.05
        seg = np.zeros((length, 2), dtype=np.float64)
        for index, db in tracks:
            pcm = decode(index, t0, dur)
            got = pcm[off:off + length]
            seg[:len(got)] += got.astype(np.float64) * (10.0 ** (db / 20.0))
        out[s0:s1] += seg * span_envelope(a, num, den, length)[:, None]
    return out.astype(np.float32)


def write_f32(path: Path, pcm: np.ndarray) -> None:
    path.write_bytes(np.ascontiguousarray(pcm, dtype="<f4").tobytes())


RAW_IN = ["-f", "f32le", "-ar", str(SR), "-ac", "2"]


def measure(path: Path, token: CancelToken) -> dict[str, float | None]:
    """Integrated loudness + true peak of the raw mix."""
    args = media.ffmpeg_base() + ["-v", "info", "-nostats", *RAW_IN, "-i", str(path),
                                  "-af", "ebur128=framelog=quiet:peak=true", "-f", "null", "-"]
    r = token.run(args, timeout=1800)
    err = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "montage_measure"}, detail=err[-500:])
    return media.parse_ebur128_summary(err)


def loud_chain(gain_db: float, a: dict[str, Any]) -> str:
    """render.loud_graph's chain on the mix: gain → 4× oversampled limiter → back to 44.1 kHz."""
    return (f"volume={gain_db:.3f}dB,aresample={SR * int(a['oversample'])},"
            f"alimiter=limit={a['limit']}:attack={a['attack_ms']}:release={a['release_ms']}:level=disabled,"
            f"aresample={SR}")


def encode(src: Path, dst: Path, gain_db: float, a: dict[str, Any], token: CancelToken) -> None:
    args = media.ffmpeg_base() + ["-v", "error", "-y", *RAW_IN, "-i", str(src), "-af", loud_chain(gain_db, a),
                                  "-c:a", "aac", "-b:a", f"{a['aac_kbps']}k", "-ac", "2", "-ar", str(SR), str(dst)]
    r = token.run(args, timeout=1800)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "montage_audio"}, detail=r.stderr.decode("utf-8", "replace")[-500:])


def loudness_loop(raw: Path, work: Path, a: dict[str, Any], token: CancelToken) -> dict[str, Any]:
    """render.loudness_loop on the mix file: the best pass is copied to work/audio.m4a."""
    from .stages import render
    dst = work / "audio.m4a"
    src = measure(raw, token)
    i_src = src.get("i")
    if i_src is None or i_src == float("-inf") or i_src < SILENT_LUFS:
        encode(raw, dst, 0.0, a, token)
        return {"source": src, "gain": 0.0, "passes": [], "silent": True, "path": str(dst)}
    passes: list[dict[str, Any]] = []
    gain = a["target_lufs"] - i_src
    for k in range(int(a["max_passes"])):
        token.check()
        out = work / f"aud_{k}.m4a"
        encode(raw, out, gain, a, token)
        m = media.loudness(str(out), token, true_peak=True)
        passes.append({"gain": round(gain, 3), "i": m.get("i"), "tp": m.get("tp"), "file": out.name})
        if m.get("i") is None:
            break
        if abs(m["i"] - a["target_lufs"]) <= a["aim_lu"] and (m.get("tp") or 0) <= a["tp_max_db"]:
            break
        gain = render.next_gain(passes, a)
    measured = [p for p in passes if p["i"] is not None]
    if not measured:
        raise EngineError("FFMPEG_FAILED", {"step": "montage_loudness"}, detail=str(passes))
    best = render.best_pass(measured, a)
    shutil.copyfile(work / best["file"], dst)
    for p in passes:
        (work / p["file"]).unlink(missing_ok=True)
    return {"source": src, "gain": best["gain"], "i": best["i"], "tp": best["tp"], "passes": passes,
            "silent": False, "path": str(dst)}


def make_audio(plan: dict[str, Any], vod_path: str, tracks: list[tuple[int, float]] | None, a: dict[str, Any],
               work: Path, token: CancelToken) -> dict[str, Any]:
    """Mix the plan's sound (tracks from render.audio_plan; None = the recording has no sound) and run
    the loudness loop → {path: work/audio.m4a, silent, gain, passes …}."""
    work.mkdir(parents=True, exist_ok=True)

    def decode(index: int, t0: float, dur: float) -> np.ndarray:
        return media.decode_audio_stereo(vod_path, token, index, t0, dur, SR)

    pcm = mix(plan, tracks or [], decode, token.check)
    raw = work / "mix.f32"
    write_f32(raw, pcm)
    try:
        res = loudness_loop(raw, work, a, token)
    finally:
        raw.unlink(missing_ok=True)
    res["samples"] = int(pcm.shape[0])
    return res
