"""SFX made in code (docs/05 §9.2 "Engine"): numpy, fixed seeds, 44.1 kHz, peak −3 dBFS, 3 variants each.

No sample files, no licences, no AI: every sound is a few lines of maths below.

- whoosh 0.6 s: white noise band-passed 300 Hz → 3 kHz, sin² envelope, panned L → R (equal power).
- hit 0.35 s: sine gliding 60 → 40 Hz, decay τ 0.08 s, plus a 5 ms click.
- riser 2.0 s: band-limited saw sweeping 200 → 1,600 Hz plus rising (high-passed) noise.
- boom 1.5 s: 45 + 30 Hz sines, decay τ 0.5 s, plus low-passed noise, through tanh.

Kinds, lengths, rate, peak and variant count come from catalog.json `sfx` (the app reads the same block).
Variants differ by seed and one small parameter (pitch, envelope skew, sweep end).

Files: cache/sfx/v<SFX_V>/<id>.wav (16-bit stereo PCM) + <id>.wave.json (peaks every 20 ms, the clip
waveform format) + index.json (duration, peak, integrated loudness per id, measured by ffmpeg's ebur128;
null for a sound shorter than one 400 ms gating block or when ffmpeg is missing). Made once, on the first
`sfx.list`. Tests check length, peak and loudness within tolerance, never bytes (numpy's sin / exp can
differ by an ulp across OSes).
"""

from __future__ import annotations

import json
import threading
import wave
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import log, media
from .errors import EngineError
from .procs import CancelToken
from .util import atomic_write_bytes, atomic_write_json

_log = log.get("sfx")
#: Bump when any sound's maths changes: the cache folder is per version, so old files are never reused.
SFX_V = 1
WAVE_STEP_S = 0.02
#: Seeds per kind (variant v uses seed + v): fixed forever for SFX_V 1.
SEEDS = {"whoosh": 9101, "hit": 9201, "riser": 9301, "boom": 9401}
_LOCK = threading.Lock()


def sfx_id(kind: str, variant: int) -> str:
    """'<kind>_<variant>', e.g. 'whoosh_2' (the app's sfxId)."""
    return f"{kind}_{variant}"


def _smooth_mask(freqs: np.ndarray, lo: float | None, hi: float | None) -> np.ndarray:
    """Band mask with raised-cosine edges a third of an octave wide (no ringing brick wall)."""
    m = np.ones_like(freqs)
    w = 2 ** (1 / 6)
    if lo is not None:
        a, b = lo / w, lo * w
        x = np.clip((freqs - a) / (b - a), 0, 1)
        m *= 0.5 - 0.5 * np.cos(np.pi * x)
    if hi is not None:
        a, b = hi / w, hi * w
        x = np.clip((freqs - a) / (b - a), 0, 1)
        m *= 0.5 + 0.5 * np.cos(np.pi * x)
    return m


def band(x: np.ndarray, rate: int, lo: float | None, hi: float | None) -> np.ndarray:
    """FFT band-pass (lo / hi None = open) of a mono signal."""
    spec = np.fft.rfft(x)
    spec *= _smooth_mask(np.fft.rfftfreq(x.size, 1.0 / rate), lo, hi)
    return np.fft.irfft(spec, n=x.size)


def _t(dur: float, rate: int) -> np.ndarray:
    return np.arange(int(round(dur * rate)), dtype=np.float64) / rate


def whoosh(rate: int, dur: float, v: int) -> np.ndarray:
    t = _t(dur, rate)
    rng = np.random.default_rng(SEEDS["whoosh"] + v)
    noise = band(rng.standard_normal(t.size), rate, 300.0, 3000.0)
    skew = (1.0, 0.8, 1.25)[(v - 1) % 3]  # where the swell peaks
    u = (t / dur) ** skew
    x = noise * np.sin(np.pi * u) ** 2
    p = t / dur  # pan L → R, equal power
    return np.stack([x * np.cos(p * np.pi / 2), x * np.sin(p * np.pi / 2)], axis=1)


def hit(rate: int, dur: float, v: int) -> np.ndarray:
    t = _t(dur, rate)
    k = (1.0, 0.85, 1.2)[(v - 1) % 3]
    f = 60.0 * k * (40.0 / 60.0) ** (t / dur)  # 60 → 40 Hz glide
    body = np.sin(2 * np.pi * np.cumsum(f) / rate) * np.exp(-t / 0.08)
    rng = np.random.default_rng(SEEDS["hit"] + v)
    nc = int(round(0.005 * rate))
    click = np.zeros(t.size)
    click[:nc] = rng.standard_normal(nc) * np.linspace(1.0, 0.0, nc) * 0.6
    x = body + click
    return np.stack([x, x], axis=1)


def riser(rate: int, dur: float, v: int) -> np.ndarray:
    t = _t(dur, rate)
    f1 = 1600.0 * (1.0, 0.75, 1.25)[(v - 1) % 3]
    f = 200.0 * (f1 / 200.0) ** (t / dur)  # exponential sweep
    phase = 2 * np.pi * np.cumsum(f) / rate
    saw = np.zeros(t.size)
    nyq_safe = 0.4 * rate
    for h in range(1, int(nyq_safe // 200.0) + 1):  # band-limited saw: harmonics below 0.4 × rate only
        on = h * f < nyq_safe
        if not on.any():
            break
        saw[on] += np.sin(h * phase[on]) / h
    saw *= 2 / np.pi
    rng = np.random.default_rng(SEEDS["riser"] + v)
    noise = band(rng.standard_normal(t.size), rate, 1000.0, 9000.0)
    noise /= max(1e-9, float(np.abs(noise).max()))
    u = t / dur
    x = saw * u ** 2 * 0.8 + noise * u ** 3 * 0.5
    return np.stack([x, x], axis=1)


def boom(rate: int, dur: float, v: int) -> np.ndarray:
    t = _t(dur, rate)
    k = (1.0, 0.9, 1.1)[(v - 1) % 3]
    tone = (np.sin(2 * np.pi * 45.0 * k * t) + 0.8 * np.sin(2 * np.pi * 30.0 * k * t)) * np.exp(-t / 0.5)
    rng = np.random.default_rng(SEEDS["boom"] + v)
    rumble = band(rng.standard_normal(t.size), rate, None, 200.0)
    rumble /= max(1e-9, float(np.abs(rumble).max()))
    x = tone + rumble * np.exp(-t / 0.25) * 0.8
    drive = (2.0, 2.5, 1.6)[(v - 1) % 3]
    x = np.tanh(drive * x) / np.tanh(drive)
    return np.stack([x, x], axis=1)


MAKERS: dict[str, Callable[[int, float, int], np.ndarray]] = {
    "whoosh": whoosh, "hit": hit, "riser": riser, "boom": boom}


def finish(x: np.ndarray, rate: int, peak_dbfs: float) -> np.ndarray:
    """2 ms fade in, 10 ms fade out (no clicks at the edges), then the sample peak at `peak_dbfs`."""
    x = np.array(x, dtype=np.float64)
    n = x.shape[0]
    fi, fo = min(n, int(0.002 * rate)), min(n, int(0.010 * rate))
    if fi:
        x[:fi] *= np.linspace(0.0, 1.0, fi, endpoint=False)[:, None]
    if fo:
        x[n - fo:] *= np.linspace(1.0, 0.0, fo)[:, None]
    peak = float(np.abs(x).max())
    if peak > 0:
        x *= 10 ** (peak_dbfs / 20) / peak
    return x


def make(kind: str, variant: int, cfg: dict[str, Any]) -> np.ndarray:
    """One SFX as float64 stereo (n, 2), finished (edges + peak)."""
    dur = next(float(k["dur_s"]) for k in cfg["kinds"] if k["id"] == kind)
    rate = int(cfg["rate"])
    return finish(MAKERS[kind](rate, dur, variant), rate, float(cfg["peak_dbfs"]))


def to_pcm16(x: np.ndarray) -> np.ndarray:
    return np.clip(np.round(x * 32767.0), -32767, 32767).astype("<i2")


def write_wav(path: Path, pcm16: np.ndarray, rate: int) -> None:
    import io
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(pcm16.shape[1])
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm16.tobytes())
    atomic_write_bytes(path, buf.getvalue())


def read_wav(path: Path) -> tuple[np.ndarray, int]:
    """(float stereo (n, 2) in −1 … 1, rate) of a 16-bit WAV this module wrote."""
    with wave.open(str(path), "rb") as w:
        rate, ch, n = w.getframerate(), w.getnchannels(), w.getnframes()
        data = np.frombuffer(w.readframes(n), dtype="<i2").reshape(-1, ch)
    return data.astype(np.float64) / 32767.0, rate


def peaks(x: np.ndarray, rate: int) -> list[float]:
    step = int(round(WAVE_STEP_S * rate))
    m = np.abs(x).max(axis=1)
    n = -(-m.size // step)
    pad = np.zeros(n * step)
    pad[:m.size] = m
    return [round(float(v), 3) for v in pad.reshape(n, step).max(axis=1)]


def lufs_of(path: Path, token: CancelToken) -> float | None:
    """Integrated loudness by ffmpeg's ebur128; None below −70 LUFS (shorter than one gating block),
    or when ffmpeg is missing."""
    try:
        i = media.loudness(str(path), token, timeout=60).get("i")
    except EngineError:
        return None
    return round(i, 2) if i is not None and np.isfinite(i) and i > -70 else None


def folder(cache: Path) -> Path:
    return cache / "sfx" / f"v{SFX_V}"


def ensure(cache: Path, cfg: dict[str, Any], token: CancelToken | None = None) -> list[dict[str, Any]]:
    """Every catalog SFX on disk (made on the first call), as sfx.list rows in catalog order."""
    token = token or CancelToken()
    d = folder(cache)
    rate = int(cfg["rate"])
    with _LOCK:
        idx_path = d / "index.json"
        try:
            index = json.loads(idx_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            index = {}
        changed = False
        rows = []
        for k in cfg["kinds"]:
            for v in range(1, int(cfg["variants"]) + 1):
                sid = sfx_id(k["id"], v)
                wav, wj = d / f"{sid}.wav", d / f"{sid}.wave.json"
                meta = index.get(sid)
                if not (wav.is_file() and wj.is_file() and isinstance(meta, dict)):
                    token.check()
                    x = make(k["id"], v, cfg)
                    pcm = to_pcm16(x)
                    write_wav(wav, pcm, rate)
                    atomic_write_json(wj, {"t0_s": 0.0, "step_s": WAVE_STEP_S, "peaks": peaks(pcm / 32767.0, rate)})
                    peak = float(np.abs(pcm.astype(np.int32)).max()) / 32767.0
                    meta = {"duration_s": round(pcm.shape[0] / rate, 6),
                            "peak_dbfs": round(20 * np.log10(peak), 3) if peak > 0 else None,
                            "lufs": lufs_of(wav, token)}
                    index[sid] = meta
                    changed = True
                rows.append({"sfx_id": sid, "kind": k["id"], "variant": v, "duration_s": meta["duration_s"],
                             "peak_dbfs": meta["peak_dbfs"], "lufs": meta["lufs"], "rate": rate,
                             "path": str(wav), "wave_path": str(wj)})
        if changed:
            atomic_write_json(idx_path, index)
    return rows
