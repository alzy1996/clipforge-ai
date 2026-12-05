"""Imported files (music, own videos, images) and the scan's speech / loudness for the editor (docs/05 §9.2).

asset.import {path}: ffprobe → one of three kinds, then the engine's own copies under cache/assets/<id>/:
- video → proxy.mp4: 540p (never upscaled) H.264 + 44.1 kHz stereo AAC, CFR, 1-s GOP (the clip proxy's
  chain), plus wave.json and the sound's ebur128 integrated loudness when it has sound;
- image → image.png (when the picture has alpha) or image.jpg, longest side ≤ 4,096 px;
- audio → audio.m4a: 44.1 kHz stereo AAC 192 kb/s, plus wave.json (peak every 20 ms) and ebur128 I.
  T6: an audio file also gets beats.json (beats.py: beat times in seconds into the file + BPM), detected
  once here and sent on its asset.list row as `beats` / `bpm` (null for other kinds or when unknown).
Only codecs and containers the shipped LGPL ffmpeg is smoke-checked for are accepted (tools/win/
smoke_bundle.py): H.264 / HEVC / AV1 video; PNG / JPEG images; AAC, MP3, FLAC, PCM s16 / s24 / f32,
Vorbis, Opus sound; in MP4 / MOV, MKV, MP3, WAV, FLAC, Ogg, or a single image. WebP stays out until the
smoke test proves libwebp. Anything else is ASSET_UNREADABLE {reason}.

job.speech / job.loudness read HEAR's hear.npz (no decode of the recording):
- speech spans = hops whose YAMNet speech score on the voice track (the mic when there is one, else the
  mix) is ≥ the profile's `tuning.speech.threshold`, each hop covering its centre ± hop / 2, merged across
  gaps ≤ merge_gap_s, spans shorter than min_s dropped;
- loudness = BS.1770 integrated loudness rebuilt from HEAR's momentary loudness M(t) of the primary
  track (the mix, else the game track): M is the 400 ms block loudness every 100 ms, exactly the gating
  blocks of BS.1770 (75 % overlap), so the absolute (−70) and relative (−10 LU) gates are applied to them.
  Without hear.npz: INGEST's sampled track loudness.
"""

from __future__ import annotations

import json
import math
import os
import shutil
from pathlib import Path
from typing import Any

import numpy as np

from . import beats as beats_mod
from . import encoders, log, media
from .errors import EngineError
from .procs import CancelToken
from .util import atomic_write_json, new_id

_log = log.get("assets")

VIDEO_CODECS = frozenset({"h264", "hevc", "av1"})
IMAGE_CODECS = frozenset({"png", "mjpeg"})
AUDIO_CODECS = frozenset({"aac", "mp3", "flac", "pcm_s16le", "pcm_s24le", "pcm_f32le", "vorbis", "opus"})
#: ffprobe format_name parts (comma-separated there) the bundle's demuxers cover.
CONTAINERS = frozenset({"mov", "mp4", "matroska", "mp3", "wav", "flac", "ogg", "image2", "png_pipe", "jpeg_pipe"})
IMAGE_CONTAINERS = frozenset({"image2", "png_pipe", "jpeg_pipe"})
IMAGE_MAX_PX = 4096
PROXY_HEIGHT = 540
AUDIO_RATE = 44100
AUDIO_KBPS = 192
WAVE_RATE = 8000
WAVE_STEP_S = 0.02
PROXY_NAMES = {"video": "proxy.mp4", "audio": "audio.m4a"}
#: job.speech defaults when the profile has no tuning.speech block.
SPEECH_DEFAULTS = {"threshold": 0.5, "merge_gap_s": 0.5, "min_s": 0.3}


# --- probe → kind ---------------------------------------------------------------------------------
def _unreadable(reason: str, detail: str = "") -> EngineError:
    return EngineError("ASSET_UNREADABLE", {"reason": reason}, detail=detail)


def _num(x: Any) -> float | None:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def classify(probe: dict[str, Any]) -> dict[str, Any]:
    """ffprobe JSON → {kind, v (stream or None), a (audio stream or None), a_index, duration_s, width,
    height, fps_num, fps_den, has_audio}. Raises ASSET_UNREADABLE {reason: format | codec | empty}."""
    fmt = probe.get("format") or {}
    parts = set(str(fmt.get("format_name") or "").split(","))
    if not parts & CONTAINERS:
        raise _unreadable("format", str(fmt.get("format_name")))
    streams = probe.get("streams") or []
    pics = [s for s in streams if s.get("codec_type") == "video"
            and not (s.get("disposition") or {}).get("attached_pic")]
    auds = [s for s in streams if s.get("codec_type") == "audio"]
    a_ok = [s for s in auds if s.get("codec_name") in AUDIO_CODECS]
    a = a_ok[0] if a_ok else None
    a_index = auds.index(a) if a is not None else None
    duration = _num(fmt.get("duration"))
    if pics:
        v = pics[0]
        image = bool(parts & IMAGE_CONTAINERS)
        codec = v.get("codec_name")
        if (image and codec not in IMAGE_CODECS) or (not image and codec not in VIDEO_CODECS):
            raise _unreadable("codec", str(codec))
        w, h = int(v.get("width") or 0), int(v.get("height") or 0)
        if w <= 0 or h <= 0:
            raise _unreadable("empty", "no picture size")
        if image:
            return {"kind": "image", "v": v, "a": None, "a_index": None, "duration_s": 0.0, "width": w, "height": h,
                    "fps_num": None, "fps_den": None, "has_audio": False}
        rate = media.parse_rate(v.get("avg_frame_rate")) or media.parse_rate(v.get("r_frame_rate")) or (30, 1)
        duration = duration if duration is not None else _num(v.get("duration"))
        if not duration or duration <= 0:
            raise _unreadable("empty", "no duration")
        return {"kind": "video", "v": v, "a": a, "a_index": a_index, "duration_s": duration, "width": w, "height": h,
                "fps_num": rate[0], "fps_den": rate[1], "has_audio": a is not None}
    if not auds:
        raise _unreadable("empty", "no picture and no sound")
    if a is None:
        raise _unreadable("codec", str(auds[0].get("codec_name")))
    duration = duration if duration is not None else _num(a.get("duration"))
    if not duration or duration <= 0:
        raise _unreadable("empty", "no duration")
    return {"kind": "audio", "v": None, "a": a, "a_index": a_index, "duration_s": duration, "width": None,
            "height": None, "fps_num": None, "fps_den": None, "has_audio": True}


def fit_image(w: int, h: int, max_px: int = IMAGE_MAX_PX) -> tuple[int, int]:
    """Size with the longest side ≤ max_px, aspect kept (rounded, never 0)."""
    s = min(1.0, max_px / max(w, h))
    return max(1, round(w * s)), max(1, round(h * s))


def has_alpha(pix_fmt: str | None) -> bool:
    p = (pix_fmt or "").lower()
    return p.startswith(("rgba", "bgra", "argb", "abgr", "ya", "yuva", "gbrap")) or p in ("pal8", "la")


def proxy_height(h: int) -> int:
    """540 or the source's own height when smaller (never upscaled), even."""
    return max(2, min(PROXY_HEIGHT, h) // 2 * 2)


# --- proxies ----------------------------------------------------------------------------------------
def _run(args: list[str], token: CancelToken, step: str, timeout: float = 3600) -> bytes:
    r = token.run(args, timeout=timeout)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": step}, detail=r.stderr.decode("utf-8", "replace")[-600:])
    return r.stdout


def lufs_value(i: float | None) -> float | None:
    """ebur128 I → LUFS, None for silence (−inf, or below the −70 absolute gate)."""
    return round(i, 2) if i is not None and math.isfinite(i) and i > -70 else None


def peaks(pcm: np.ndarray, step: int) -> list[float]:
    """Peak per `step` samples, the last partial step included (the clip wave.json format)."""
    if pcm.size == 0:
        return []
    n = -(-pcm.size // step)
    pad = np.zeros(n * step, np.float32)
    pad[:pcm.size] = np.abs(pcm)
    return [round(float(x), 3) for x in pad.reshape(n, step).max(axis=1)]


def sound_pass(src: str, a_index: int, token: CancelToken, enc_out: Path | None) -> tuple[np.ndarray, float | None]:
    """One decode of a sound track: (8 kHz mono peaks PCM, integrated LUFS); with `enc_out` it also writes
    the 44.1 kHz stereo AAC proxy from the same decode."""
    graph = (f"[0:a:{a_index}]aresample={AUDIO_RATE},aformat=channel_layouts=stereo,asplit=3[e][l][p];"
             f"[l]ebur128=framelog=quiet[lo];[p]aresample={WAVE_RATE},aformat=sample_fmts=flt:channel_layouts=mono[po]")
    args = media.ffmpeg_base() + ["-v", "info", "-nostats", "-y", "-i", src, "-filter_complex", graph]
    if enc_out is not None:
        args += ["-map", "[e]", "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-ar", str(AUDIO_RATE), "-ac", "2",
                 "-movflags", "+faststart", "-f", "mp4", str(enc_out)]
    else:
        args += ["-map", "[e]", "-f", "null", "-"]
    args += ["-map", "[lo]", "-f", "null", "-", "-map", "[po]", "-f", "f32le", "pipe:1"]
    r = token.run(args, timeout=3600)
    err = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "asset_audio"}, detail=err[-600:])
    pcm = np.frombuffer(r.stdout, dtype="<f4").copy()
    return pcm, lufs_value(media.parse_ebur128_summary(err).get("i"))


def make_video_proxy(src: str, info: dict[str, Any], dst: Path, enc: str, rcfg: dict[str, Any],
                     token: CancelToken, mbps: float = 2.0) -> None:
    rate = info["fps_num"] / info["fps_den"]
    h = proxy_height(info["height"])
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-i", src, "-map", "0:v:0",
                                  "-vf", f"scale=-2:{h}:flags=bilinear,setsar=1"]
    if info["has_audio"]:
        args += ["-map", f"0:a:{info['a_index']}", "-c:a", "aac", "-b:a", "128k", "-ar", str(AUDIO_RATE), "-ac", "2"]
    args += [*encoders.video_args(enc, int(mbps * 1_000_000), rate, {**rcfg, "gop_s": 1.0}),
             "-fps_mode", "cfr", "-r", f"{rate:.6g}", "-movflags", "+faststart", "-f", "mp4", str(dst)]
    _run(args, token, "asset_proxy")


def make_image(src: str, info: dict[str, Any], dst: Path, token: CancelToken) -> None:
    w, h = fit_image(info["width"], info["height"])
    alpha = dst.suffix == ".png"
    vf = f"scale={w}:{h}:flags=lanczos,format={'rgba' if alpha else 'yuvj444p'}"
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-i", src, "-map", "0:v:0", "-frames:v", "1", "-vf", vf]
    args += ["-c:v", "png"] if alpha else ["-c:v", "mjpeg", "-q:v", "2"]
    _run(args + ["-f", "image2", "-update", "1", str(dst)], token, "asset_image", timeout=300)


# --- the store --------------------------------------------------------------------------------------
def folder(cache: Path, asset_id: str) -> Path:
    return cache / "assets" / asset_id


def row_out(r: dict[str, Any], cache: Path) -> dict[str, Any]:
    """An assets row as asset.list sends it. missing = the user's file or the engine's copy is gone."""
    d = folder(cache, r["id"])
    proxy, wave = d / r["proxy_name"], d / "wave.json"
    gone = not Path(r["path"]).is_file()
    return {"asset_id": r["id"], "kind": r["kind"], "name": r["name"], "path": r["path"],
            "size_bytes": r["size_bytes"], "duration_s": r["duration_s"], "width": r["width"], "height": r["height"],
            "fps_num": r["fps_num"], "fps_den": r["fps_den"], "has_audio": bool(r["has_audio"]), "lufs": r["lufs"],
            "proxy_path": str(proxy) if proxy.is_file() else None,
            "wave_path": str(wave) if wave.is_file() else None,
            "missing": gone or not proxy.is_file(), "created_at": r["created_at"], **beats_of(r, d)}


def beats_of(r: dict[str, Any], d: Path) -> dict[str, Any]:
    """{"beats": [s, …] | None, "bpm": float | None}: the cached beats of a song (None when not known)."""
    got = beats_mod.read(d) if r["kind"] == "audio" else None
    return {"beats": got["beats"], "bpm": got["bpm"]} if got else {"beats": None, "bpm": None}


def detect_beats(src: str, a_index: int, out_dir: Path, token: CancelToken) -> bool:
    """Decode the song (mono 22,050 Hz), detect its beats and cache them as beats.json in out_dir. A decode
    failure only leaves the song without beats (False); a cancel still stops the import."""
    try:
        y = beats_mod.decode(src, a_index, token)
    except EngineError as e:
        _log.warning("beats: decode failed for %s: %s", src, e.detail or e.code)
        return False
    token.check()
    beats_mod.write(out_dir, beats_mod.detect(y))
    return True


def backfill_beats(r: dict[str, Any], cache: Path, token: CancelToken) -> bool:
    """A song imported before T6 (no beats.json): probe the user's file again and detect its beats."""
    if r["kind"] != "audio" or not Path(r["path"]).is_file():
        return False
    info = classify(media.ffprobe_json(r["path"], token))
    if info["kind"] != "audio" or info["a_index"] is None:
        return False
    return detect_beats(r["path"], info["a_index"], folder(cache, r["id"]), token)


def build(src: str, cache: Path, asset_id: str, paths, rcfg: dict[str, Any], token: CancelToken) -> dict[str, Any]:
    """Probe + the engine's copies of one file → the columns to store (id, kind … proxy_name, probe_json).
    Written into a temp folder, then swapped in, so a failed import never leaves half a folder."""
    probe = media.ffprobe_json(src, token)
    info = classify(probe)
    d = folder(cache, asset_id)
    tmp = d.with_name(f"{asset_id}.{new_id('t')}.part")
    tmp.mkdir(parents=True, exist_ok=True)
    lufs = None
    duration = info["duration_s"]
    try:
        kind = info["kind"]
        if kind == "image":
            name = "image.png" if has_alpha(info["v"].get("pix_fmt")) else "image.jpg"
            make_image(src, info, tmp / name, token)
        else:
            name = PROXY_NAMES[kind]
            if kind == "video":
                enc = encoders.choose(paths, rcfg, token)
                make_video_proxy(src, info, tmp / name, enc, rcfg, token)
            if info["has_audio"]:
                pcm, lufs = sound_pass(src, info["a_index"], token, tmp / name if kind == "audio" else None)
                atomic_write_json(tmp / "wave.json", {"t0_s": 0.0, "step_s": WAVE_STEP_S,
                                                      "peaks": peaks(pcm, int(WAVE_RATE * WAVE_STEP_S))})
                if kind == "audio" and pcm.size:
                    duration = pcm.size / WAVE_RATE  # what decodes, not the header's guess (VBR MP3s)
            if kind == "audio":
                detect_beats(src, info["a_index"], tmp, token)
        token.check()
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)
        os.replace(tmp, d)
    finally:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
    keep = {k: probe.get("format", {}).get(k) for k in ("format_name", "duration", "bit_rate")}
    keep["streams"] = [{k: s.get(k) for k in ("index", "codec_type", "codec_name", "pix_fmt", "sample_rate", "channels")}
                       for s in probe.get("streams") or []]
    return {"kind": info["kind"], "duration_s": round(float(duration), 6), "width": info["width"],
            "height": info["height"], "fps_num": info["fps_num"], "fps_den": info["fps_den"],
            "has_audio": 1 if info["has_audio"] else 0, "lufs": lufs, "proxy_name": name,
            "probe_json": json.dumps(keep)}


# --- speech + loudness from HEAR ----------------------------------------------------------------------
def speech_spans(t: np.ndarray, score: np.ndarray, threshold: float, hop_s: float, merge_gap_s: float,
                 min_s: float, duration: float | None = None) -> list[tuple[float, float]]:
    """Spans (VOD s) where the speech score is ≥ threshold: each hop covers centre ± hop / 2; spans closer
    than merge_gap_s join; spans shorter than min_s go. Sorted, not overlapping, inside [0, duration]."""
    t = np.asarray(t, np.float64)
    on = np.asarray(score, np.float64)[: t.size] >= threshold
    out: list[list[float]] = []
    half = hop_s / 2
    for c in t[on[: t.size]].tolist():
        a, b = max(0.0, c - half), c + half
        if duration is not None:
            b = min(b, duration)
        if out and a - out[-1][1] <= merge_gap_s + 1e-9:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return [(round(a, 3), round(b, 3)) for a, b in out if b - a >= min_s - 1e-9]


def integrated_lufs(m: np.ndarray) -> float | None:
    """BS.1770 integrated loudness from 400 ms block loudness values every 100 ms (ebur128's M): absolute
    gate −70 LUFS, then relative gate −10 LU. None when nothing passes the absolute gate."""
    m = np.asarray(m, np.float64)
    m = m[np.isfinite(m) & (m > -70.0)]
    if m.size == 0:
        return None
    z = 10 ** ((m + 0.691) / 10)
    rel = -0.691 + 10 * math.log10(float(z.mean())) - 10.0
    keep = z[m > rel]
    if keep.size == 0:
        return None
    return round(-0.691 + 10 * math.log10(float(keep.mean())), 2)
