"""HEAR (docs/02 §4.2): one ffmpeg decode per track feeds YAMNet (16 kHz) + momentary loudness.

- Track choice: mic for laugh / scream / cheer / speech + contrast loudness, the game track for
  explosion / gunfire + loudness. No mic → everything from the mix (VOD #1).
- Analysis level: the 16 kHz YAMNet feed gets ONE fixed gain that puts the track at about
  `tuning.analysis_lufs` (−35, measured in P2: docs/02 §20), from INGEST's sample loudness.
  Loudness signals use the un-gained track (they are relative dB anyway).
- Output hear.npz: patch centre times, group scores (float16), M(t) every 100 ms (float32).
  No WAV is cached.
"""

from __future__ import annotations

import io
import json
import re
import subprocess
import threading
from collections import deque
from typing import Any

import numpy as np

from .. import log, media, models, yamnet
from ..errors import EngineError
from ..procs import CancelToken
from ..util import atomic_write_bytes, clamp

_log = log.get("hear")
VOICE_GROUPS = ("laugh", "scream", "cheer", "speech")
GAME_GROUPS = ("explosion", "gunfire")
CHUNK_S = 10.0
_M_RE = re.compile(r"\bt:\s*([0-9.]+)\s+TARGET:.*?\bM:\s*(-?inf|-?nan|-?[0-9.]+)")
M_FLOOR = -120.0  # ebur128 prints −120.7 until its first full 400-ms window, and −inf for digital silence


def analysis_gain_db(track_lufs: float, tuning: dict[str, Any]) -> float:
    """Fixed gain (dB) that brings a track to `analysis_lufs`, capped at ±`analysis_gain_max_db`."""
    cap = float(tuning["analysis_gain_max_db"])
    return round(clamp(float(tuning["analysis_lufs"]) - track_lufs, -cap, cap), 2)


def parse_momentary(lines: list[str]) -> tuple[np.ndarray, np.ndarray]:
    """ebur128 frame log lines → (t, M). −inf / NaN / the −120.7 start-up value become M_FLOOR."""
    ts, ms = [], []
    for ln in lines:
        m = _M_RE.search(ln)
        if not m:
            continue
        val = float(m.group(2))
        ts.append(float(m.group(1)))
        ms.append(max(val, M_FLOOR) if np.isfinite(val) else M_FLOOR)
    return np.asarray(ts, np.float32), np.asarray(ms, np.float32)


def decode_track(path: str, track: int, gain_db: float, duration: float, model, gidx: dict[str, np.ndarray],
                 token: CancelToken, progress=None) -> dict[str, np.ndarray]:
    """Stream one audio track: YAMNet group scores per 0.48-s hop + M(t) per 100 ms."""
    graph = (f"[0:a:{track}]asplit=2[a][b];"
             f"[a]aresample={yamnet.SAMPLE_RATE},aformat=sample_fmts=flt:channel_layouts=mono,"
             f"volume={gain_db:.2f}dB[pcm];[b]ebur128=framelog=info[e]")
    args = media.ffmpeg_base() + ["-v", "info", "-nostats", "-i", path, "-filter_complex", graph,
                                  "-map", "[pcm]", "-f", "f32le", "pipe:1", "-map", "[e]", "-f", "null", "-"]
    p = token.popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    m_lines: list[str] = []
    tail: deque[str] = deque(maxlen=40)

    def read_err() -> None:
        for raw in io.TextIOWrapper(p.stderr, encoding="utf-8", errors="replace"):
            if "TARGET:" in raw:
                m_lines.append(raw)
            else:
                tail.append(raw.rstrip())
    reader = threading.Thread(target=read_err, daemon=True)
    reader.start()
    stream = yamnet.Stream()
    groups: dict[str, list[np.ndarray]] = {g: [] for g in gidx}
    chunk = int(CHUNK_S * yamnet.SAMPLE_RATE) * 4
    total = max(1.0, duration * yamnet.SAMPLE_RATE)
    leftover = b""

    def score(patches: np.ndarray) -> None:
        if patches.shape[0]:
            for g, v in yamnet.group_scores(model.scores(patches), gidx).items():
                groups[g].append(v.astype(np.float16))
    try:
        while True:
            data = p.stdout.read(chunk)
            if not data:
                break
            token.check()
            data = leftover + data
            cut = len(data) // 4 * 4
            leftover = data[cut:]
            score(stream.push(np.frombuffer(data[:cut], dtype="<f4")))
            if progress:
                progress(min(99.0, 100.0 * stream.samples / total))
        score(stream.finish())
        rc = p.wait()
    finally:
        token.release(p)
        if p.poll() is None:
            p.kill()
    reader.join(timeout=10)
    token.check()
    if rc != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "hear"}, detail="\n".join(tail))
    tM, M = parse_momentary(m_lines)
    out = {g: (np.concatenate(v) if v else np.zeros(0, np.float16)) for g, v in groups.items()}
    n = len(next(iter(out.values()))) if out else 0
    out["t"] = yamnet.Stream.center_time(np.arange(n)).astype(np.float32)
    out["tM"], out["M"] = tM, M
    return out


def pick_tracks(tracks: list[dict[str, Any]], mic: int | None) -> tuple[dict | None, dict | None]:
    """(primary, voice). Primary = the mix, else a game track, never the chosen mic track.

    `mic` is vods.mic_track: INGEST's pick, or the user's (the user's choice stays, even against
    INGEST's roles). No mic → voice is the primary and HEAR decodes once (VOD #1).
    """
    voice = next((t for t in tracks if t["index"] == mic), None) if mic is not None else None
    rest = [t for t in tracks if t["role"] in ("mix", "game", "mic") and (voice is None or t["index"] != voice["index"])]
    primary = (next((t for t in rest if t["role"] == "mix"), None) or next((t for t in rest if t["role"] == "game"), None)
               or (rest[0] if rest else None) or voice)
    return primary, voice or primary


def run(ctx) -> str:
    out_name = "hear.npz"
    tracks = ctx.tracks
    primary, voice = pick_tracks(tracks, ctx.vod["mic_track"])
    duration = float(ctx.vod["duration_s"])
    meta: dict[str, Any] = {"analysis_lufs": ctx.profile.tuning["analysis_lufs"], "decodes": []}
    if primary is None:  # no audible track: empty signals, the rest of the pipeline goes video-only
        arrays = {"t": np.zeros(0, np.float32), "tM": np.zeros(0, np.float32), "M": np.zeros(0, np.float32)}
        for g in VOICE_GROUPS + GAME_GROUPS:
            arrays[g] = np.zeros(0, np.float16)
        meta["no_audio"] = True
        _save(ctx, out_name, arrays, meta)
        return out_name
    model = models.load_yamnet(ctx.paths)
    groups_cfg = ctx.profile["audio_groups"]
    plan = [(primary, tuple(groups_cfg))] if voice is primary else [(voice, VOICE_GROUPS), (primary, GAME_GROUPS)]
    arrays: dict[str, np.ndarray] = {}
    for k, (tr, gnames) in enumerate(plan):
        gain = analysis_gain_db(tr["lufs"], ctx.profile.tuning)
        gidx = model.group_index({g: groups_cfg[g] for g in gnames})
        span = 100.0 / len(plan)
        res = decode_track(ctx.vod["path"], tr["index"], gain, duration, model, gidx, ctx.token,
                           progress=lambda pct, k=k: ctx.progress(k * span + pct * span / 100))
        meta["decodes"].append({"track": tr["index"], "role": tr["role"], "track_lufs": tr["lufs"], "gain_db": gain,
                                "groups": list(gnames), "hops": int(res["t"].size), "loud_frames": int(res["M"].size)})
        for g in gnames:
            arrays[g] = res[g]
        if tr is primary:
            arrays["t"], arrays["tM"], arrays["M"] = res["t"], res["tM"], res["M"]
        else:
            arrays["M_mic"], arrays["tM_mic"] = res["M"], res["tM"]
            arrays["t_voice"] = res["t"]
    n = min(arrays[g].size for g in groups_cfg)  # both decodes cover the same duration; trim a last-hop difference
    for g in groups_cfg:
        arrays[g] = arrays[g][:n]
    arrays["t"] = arrays["t"][:n]
    arrays.pop("t_voice", None)
    _save(ctx, out_name, arrays, meta)
    return out_name


def _save(ctx, name: str, arrays: dict[str, np.ndarray], meta: dict[str, Any]) -> None:
    buf = io.BytesIO()
    np.savez_compressed(buf, meta=np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8), **arrays)
    atomic_write_bytes(ctx.cache / name, buf.getvalue())


def load(cache_dir) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    with np.load(cache_dir / "hear.npz") as z:
        arrays = {k: z[k] for k in z.files if k != "meta"}
        meta = json.loads(bytes(z["meta"]).decode("utf-8"))
    return arrays, meta


def speech_share_fn(core):
    """For INGEST's mic check: (16 kHz samples, their LUFS) → (speech share, game-sound share).

    Each sample gets the same analysis gain HEAR uses, so a quiet mic is not misread as "no speech".
    Share = fraction of 0.48-s hops whose group score passes `tuning.tracks.*_patch_min`.
    None when YAMNet is not installed (mic detection then stays off; INGEST falls back to mix/game).
    """
    if not models.has_yamnet(core.paths):
        return None
    from .ingest import TRACK_DEFAULTS
    prof = core.profiles.get("generic")
    groups = prof["audio_groups"]
    knobs = {**TRACK_DEFAULTS, **prof.tuning.get("tracks", {})}
    silent = prof.tuning["signals"]["silent_lufs"]

    def fn(samples: list[np.ndarray], lufs: list[float]) -> tuple[float, float]:
        model = models.load_yamnet(core.paths)
        gidx = model.group_index({"speech": groups["speech"], "explosion": groups["explosion"],
                                  "gunfire": groups["gunfire"]})
        sc = []
        for pcm, lu in zip(samples, lufs):
            if not pcm.size or lu is None or lu < silent:
                continue
            gain = 10 ** (analysis_gain_db(lu, prof.tuning) / 20)
            sc.append(yamnet.group_scores(model.waveform_scores(pcm * np.float32(gain)), gidx))
        if not sc:
            return 0.0, 0.0
        speech = np.concatenate([s["speech"] for s in sc])
        game = np.concatenate([np.maximum(s["explosion"], s["gunfire"]) for s in sc])
        return float((speech >= knobs["speech_patch_min"]).mean()), float((game >= knobs["game_patch_min"]).mean())
    return fn
