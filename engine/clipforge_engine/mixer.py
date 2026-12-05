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
- **T5 (docs/05 §9.2):** a span with ``origin`` ("file" / "sfx") reads its imported file or made SFX
  (``clip`` = the asset id, ``srcIn`` seconds into it) through ``asset_decode``; an unknown id is silent.
  ``env`` = the volume line + duck as dB breakpoints (timeline frames, linear in dB between them, held
  past the ends): the per-sample gain is gain × 10^(dB/20) × the qsin fades, = app audio.gainAt. The duck
  is that computed envelope, never ``sidechaincompress``.
- **Blocks:** the mix is built and written in 10 s blocks (a 30-minute mix never sits in RAM; each
  block decodes only the excerpts it needs).
- **Loudness:** gain → aresample 176,400 → alimiter −2 dBFS → aresample 44,100 → AAC 192 k → measure;
  ≤ 4 passes; −14 ± 0.5 LUFS, true peak ≤ −1 dBTP.
"""

from __future__ import annotations

import math
import shutil
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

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

#: The mix is made and written this many seconds at a time.
BLOCK_S = 10

#: decode(audio_index, t0_s, dur_s) → (n, 2) float32 stereo at SR, first sample at t0.
Decode = Callable[[int, float, float], np.ndarray]
#: asset_decode(asset_id, t0_s, dur_s) → (n, 2) stereo at SR from t0, or None (unknown / missing: silence).
AssetDecode = Callable[[str, float, float], "np.ndarray | None"]


def sample_of(f: int, num: int, den: int) -> int:
    """The first sample of timeline frame f: round(f × den / num × SR), half up, in integers."""
    return (2 * f * den * SR + num) // (2 * num)


def env_db(env: list[dict[str, float]] | None, f: np.ndarray) -> np.ndarray:
    """An ASpan envelope's dB at timeline frames f (app audio.envDbAt: linear between breakpoints, held
    past the ends; 0 without one)."""
    if not env:
        return np.zeros(len(f), dtype=np.float64)
    fs = np.array([float(q["f"]) for q in env], dtype=np.float64)
    db = np.array([float(q["db"]) for q in env], dtype=np.float64)
    return np.interp(f, fs, db)


def span_gain(a: dict[str, Any], num: int, den: int, i0: int, i1: int, length: int) -> np.ndarray:
    """Per-sample gain (float64) of span samples [i0, i1) of a `length`-sample span: gain × env ×
    qsin fades × the 5 ms edge ramps."""
    i = np.arange(i0, i1, dtype=np.float64)
    fpos = i * num / (den * SR)            # frames since the span's f0
    span = a["f1"] - a["f0"]
    g = np.full(len(i), float(a["gain"]), dtype=np.float64)
    if a.get("env"):
        g *= 10.0 ** (env_db(a["env"], a["f0"] + fpos) / 20.0)
    if a.get("curve") == "qsin":
        fi, fo = int(a["fadeIn"]), int(a["fadeOut"])
        if fi > 0:
            g *= np.sin(np.clip(fpos / fi, 0.0, 1.0) * math.pi / 2)
        if fo > 0:
            g *= np.cos(np.clip((fpos - (span - fo)) / fo, 0.0, 1.0) * math.pi / 2)
    ramp = min(length // 2, int(round(EDGE_RAMP_S * SR)))
    if ramp > 0:
        head = i < ramp
        g[head] *= (i[head] + 0.5) / ramp
        tail = i >= length - ramp
        g[tail] *= (length - i[tail] - 0.5) / ramp
    return g


def span_envelope(a: dict[str, Any], num: int, den: int, length: int) -> np.ndarray:
    """Per-sample gain of a whole audio span (float64): gain × env × qsin fades × the 5 ms edge ramps."""
    return span_gain(a, num, den, 0, length, length)


def gain_at(a: dict[str, Any], f: float) -> float:
    """plan.ts `soundGain` (without the edge ramp): the span's gain at fractional timeline frame f."""
    g = float(a["gain"])
    if a.get("env"):
        g *= 10.0 ** (float(env_db(a["env"], np.array([f], dtype=np.float64))[0]) / 20.0)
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


def src_times(a: dict[str, Any], num: int, den: int, length: int, i0: int = 0) -> np.ndarray:
    """The VOD second each output sample i0 … i0 + length − 1 of a span reads (float64): along `src`
    (linear between frame edges) for a ramp, else srcIn + t·speed."""
    fpos = np.arange(i0, i0 + length, dtype=np.float64) * num / (den * SR)      # frames since f0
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


def span_source(a: dict[str, Any], i0: int, n: int, num: int, den: int, tracks: list[tuple[int, float]],
                decode: Decode, asset_decode: AssetDecode | None) -> np.ndarray | None:
    """Samples i0 … i0 + n − 1 of a span's source, before its gain (float64 (n, 2)); None = silent."""
    if a.get("origin") is not None:
        # An imported file or SFX: speed 1 only (check_plan), its own first audio stream at 0 dB.
        if asset_decode is None or is_varispeed(a):
            return None
        src = float(a["srcIn"]) + i0 / SR
        t0 = max(0.0, src - PRE_ROLL_S)
        off = int(round((src - t0) * SR))
        pcm = asset_decode(str(a["clip"]), t0, (off + n) / SR + 0.05)
        if pcm is None:
            return None
        seg = np.zeros((n, 2), dtype=np.float64)
        got = pcm[off:off + n]
        seg[:len(got)] = got
        return seg
    if is_varispeed(a):
        game = game_track(tracks)
        if game is None:
            return None                                     # voice and mix muted: silence
        times = src_times(a, num, den, n, i0)
        t0 = round(max(0.0, float(times.min()) - PRE_ROLL_S) * SR) / SR         # on the sample grid
        pcm = decode(game[0], t0, float(times.max()) - t0 + 0.05)
        return resample(pcm, t0, times) * (10.0 ** (game[1] / 20.0))
    if not tracks:
        return None
    src = float(a["srcIn"]) + i0 / SR
    t0 = max(0.0, src - PRE_ROLL_S)
    off = int(round((src - t0) * SR))
    dur = (off + n) / SR + 0.05
    seg = np.zeros((n, 2), dtype=np.float64)
    for index, db in tracks:
        pcm = decode(index, t0, dur)
        got = pcm[off:off + n]
        seg[:len(got)] += got.astype(np.float64) * (10.0 ** (db / 20.0))
    return seg


def mix_blocks(plan: dict[str, Any], tracks: list[tuple[int, float]], decode: Decode,
               check: Callable[[], None] | None = None, asset_decode: AssetDecode | None = None,
               block: int = BLOCK_S * SR) -> Iterator[np.ndarray]:
    """The plan's sound, `block` samples at a time ((≤ block, 2) float64, in order; the last one short).
    Only the spans that sound in a block are decoded for it."""
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    total = sample_of(plan["frames"], num, den)
    spans = []
    for a in plan["audio"]:
        s0, s1 = sample_of(a["f0"], num, den), sample_of(a["f1"], num, den)
        if s1 > s0:
            spans.append((s0, s1, a))
    spans.sort(key=lambda x: x[0])
    for b0 in range(0, total, block):
        b1 = min(total, b0 + block)
        out = np.zeros((b1 - b0, 2), dtype=np.float64)
        for s0, s1, a in spans:
            if s0 >= b1:
                break
            if s1 <= b0:
                continue
            if check is not None:
                check()
            i0, i1 = max(b0, s0) - s0, min(b1, s1) - s0
            seg = span_source(a, i0, i1 - i0, num, den, tracks, decode, asset_decode)
            if seg is None:
                continue
            out[s0 + i0 - b0:s0 + i1 - b0] += seg * span_gain(a, num, den, i0, i1, s1 - s0)[:, None]
        yield out


def mix(plan: dict[str, Any], tracks: list[tuple[int, float]], decode: Decode,
        check: Callable[[], None] | None = None, asset_decode: AssetDecode | None = None) -> np.ndarray:
    """The plan's sound as (samples, 2) float32 at SR, `sample_of(frames)` samples long (tests and short
    plans; exports stream `mix_blocks` to a file). `tracks` = [(audio index, dB)] from
    render.audio_plan; `decode` reads one track's excerpt. Varispeed spans use the game-only track
    alone (or nothing)."""
    parts = [b.astype(np.float32) for b in mix_blocks(plan, tracks, decode, check, asset_decode)]
    return np.concatenate(parts) if parts else np.zeros((0, 2), dtype=np.float32)


def mix_to_file(path: Path, plan: dict[str, Any], tracks: list[tuple[int, float]], decode: Decode,
                check: Callable[[], None] | None = None, asset_decode: AssetDecode | None = None) -> int:
    """`mix` written block by block as raw float32 LE stereo; returns the sample count."""
    n = 0
    with open(path, "wb") as fh:
        for b in mix_blocks(plan, tracks, decode, check, asset_decode):
            fh.write(np.ascontiguousarray(b, dtype="<f4").tobytes())
            n += len(b)
    return n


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
               work: Path, token: CancelToken, assets: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Mix the plan's sound (tracks from render.audio_plan; None = the recording has no sound) and run
    the loudness loop → {path: work/audio.m4a, silent, gain, passes …}. `assets` = {asset or SFX id:
    path of a file whose first audio stream is that sound} for the plan's `origin` spans (T5); an id it
    lacks plays silent (logged once)."""
    work.mkdir(parents=True, exist_ok=True)
    lost: set[str] = set()

    def decode(index: int, t0: float, dur: float) -> np.ndarray:
        return media.decode_audio_stereo(vod_path, token, index, t0, dur, SR)

    def asset_decode(asset_id: str, t0: float, dur: float) -> np.ndarray | None:
        path = (assets or {}).get(asset_id)
        if not path or not Path(path).is_file():
            if asset_id not in lost:
                lost.add(asset_id)
                _log.warning("montage sound %s has no file: silent", asset_id)
            return None
        return media.decode_audio_stereo(path, token, 0, t0, dur, SR)

    raw = work / "mix.f32"
    samples = mix_to_file(raw, plan, tracks or [], decode, token.check, asset_decode)
    try:
        res = loudness_loop(raw, work, a, token)
    finally:
        raw.unlink(missing_ok=True)
    res["samples"] = int(samples)
    if lost:
        res["lost"] = sorted(lost)
    return res
