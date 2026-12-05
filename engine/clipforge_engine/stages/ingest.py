"""INGEST (docs/02 §4.1): probe, fingerprint, still-recording check, audio track roles,
game from the file name, keyframe gaps + timestamp (VFR) check over the full file.

Recorded videos are read-only: this stage only opens them for reading.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .. import log, media
from ..errors import EngineError
from ..procs import CancelToken
from ..util import atomic_write_json, utc_now

_log = log.get("ingest")
MIB = 1 << 20
HDR_TRANSFERS = ("smpte2084", "arib-std-b67")

#: Track-role knobs. INGEST runs before the game is known, so these live in the generic
#: profile (`tuning.tracks`); these defaults only apply if that block is missing.
TRACK_DEFAULTS = {"samples": 3, "sample_s": 60, "silent_lufs": -60, "dup_corr": 0.95, "dup_lufs_lu": 0.5,
                  "dup_max_lag_s": 0.25, "mic_speech_min": 0.5, "mic_game_max": 0.2, "quiet_lufs": -30,
                  "speech_patch_min": 0.5, "game_patch_min": 0.3}

#: Optional speech classifier for the mic check: (16 kHz float32 samples, their integrated LUFS) →
#: (speech share, game-sound share). Wired to YAMNet by the HEAR step; None = mic detection unavailable.
SpeechFn = Callable[[list[np.ndarray], list[float]], tuple[float, float]]


# --- fingerprint + recording check ------------------------------------------------------
def fingerprint(path: str | Path) -> tuple[str, int]:
    """SHA-256 of (size + first, middle and last 1 MiB) → ('sha256:<hex>', size)."""
    p = Path(path)
    size = p.stat().st_size
    h = hashlib.sha256(str(size).encode("ascii") + b"\0")
    with open(p, "rb") as f:
        if size <= 3 * MIB:
            h.update(f.read())
        else:
            for off in (0, size // 2 - MIB // 2, size - MIB):
                f.seek(off)
                h.update(f.read(MIB))
    return "sha256:" + h.hexdigest(), size


def _locked_for_write(path: Path) -> bool:
    """Windows only: True when another process has the file open for writing (OBS while recording).

    Opens read-only with FILE_SHARE_READ only: a writer elsewhere makes this fail with a sharing
    violation. Never writes. Other platforms → False.
    """
    if sys.platform != "win32":
        return False
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.restype = wintypes.HANDLE
    GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING = 0x80000000, 0x1, 3
    h = k32.CreateFileW(str(path), GENERIC_READ, FILE_SHARE_READ, None, OPEN_EXISTING, 0, None)
    if h == wintypes.HANDLE(-1).value:
        return ctypes.get_last_error() == 32  # ERROR_SHARING_VIOLATION
    k32.CloseHandle(h)
    return False


def _looks_like_mp4(path: Path) -> bool:
    """A real MP4/MOV starts with a box header (ftyp / mdat / free / wide / skip / moov).

    An MP4 with a box header but no moov index is a recording in progress (OBS writes the index
    last); anything else named .mp4 is just unreadable.
    """
    with open(path, "rb") as f:
        head = f.read(12)
    return len(head) >= 8 and head[4:8] in (b"ftyp", b"mdat", b"free", b"wide", b"skip", b"moov")


def still_recording(path: Path, wait_s: float) -> bool:
    """Size or mtime changes within wait_s, or the file is locked for writing."""
    a = path.stat()
    if wait_s > 0:
        time.sleep(wait_s)
    b = path.stat()
    return (a.st_size, a.st_mtime_ns) != (b.st_size, b.st_mtime_ns) or _locked_for_write(path)


# --- probe -----------------------------------------------------------------------------
def summarize_probe(raw: dict[str, Any]) -> dict[str, Any]:
    """The parts of ffprobe output the pipeline uses (no packet scan yet)."""
    fmt = raw.get("format", {})
    streams = raw.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"
                  and not s.get("disposition", {}).get("attached_pic")), None)
    if video is None:
        raise EngineError("VOD_UNREADABLE", {"codec": "no video"}, detail="no video stream")
    dur = fmt.get("duration") or video.get("duration")
    try:
        duration = float(dur)
    except (TypeError, ValueError):
        raise EngineError("VOD_STILL_RECORDING", detail="no duration (index missing)") from None
    avg = media.parse_rate(video.get("avg_frame_rate"))
    rr = media.parse_rate(video.get("r_frame_rate"))
    fps = avg or rr
    audio = []
    for s in streams:
        if s.get("codec_type") != "audio":
            continue
        tags = s.get("tags", {})
        audio.append({"index": len(audio), "stream_index": s.get("index"), "codec": s.get("codec_name"),
                      "channels": s.get("channels"), "rate": int(s.get("sample_rate") or 0),
                      "bit_rate": int(s.get("bit_rate") or 0) or None,
                      "title": tags.get("title") or tags.get("handler_name"), "language": tags.get("language")})
    w, h = int(video.get("width") or 0), int(video.get("height") or 0)
    return {
        "duration_s": duration,
        "format": fmt.get("format_name"), "encoder_tag": fmt.get("tags", {}).get("encoder"),
        "bit_rate": int(fmt.get("bit_rate") or 0) or None,
        "video": {"codec": video.get("codec_name"), "profile": video.get("profile"), "width": w, "height": h,
                  "pix_fmt": video.get("pix_fmt"), "avg_frame_rate": video.get("avg_frame_rate"),
                  "r_frame_rate": video.get("r_frame_rate"), "color_transfer": video.get("color_transfer"),
                  "color_primaries": video.get("color_primaries"), "color_space": video.get("color_space"),
                  "field_order": video.get("field_order")},
        "fps": list(fps) if fps else None,
        "rates_differ": bool(avg and rr and avg[0] * rr[1] != rr[0] * avg[1]),
        "audio": audio,
        "chapters": [{"start_s": float(c.get("start_time", 0)), "end_s": float(c.get("end_time", 0)),
                      "title": c.get("tags", {}).get("title")} for c in raw.get("chapters", [])],
        "hdr": video.get("color_transfer") in HDR_TRANSFERS or video.get("color_primaries") == "bt2020",
        "is_16x9": bool(h) and abs(w / h - 16 / 9) < 0.02,
    }


#: Timestamp scan coverage: the first 2 min + 9 windows of 20 s spread over the file. A full-file
#: packet scan reads the whole recording (VOD #1: 55 s cold on this cloud disk, 1.5 s cached);
#: the windows keep INGEST under its 10-s budget on any disk. SEE gets exact keyframe times
#: while it decodes.
SCAN_FIRST_S, SCAN_WINDOWS, SCAN_WINDOW_S = 120.0, 9, 20.0


def scan_windows(duration: float) -> list[tuple[float, float]]:
    if duration <= SCAN_FIRST_S + SCAN_WINDOWS * SCAN_WINDOW_S:
        return [(0.0, duration + 1.0)]
    return [(0.0, SCAN_FIRST_S)] + [(duration * (i + 1) / (SCAN_WINDOWS + 1) - SCAN_WINDOW_S / 2, SCAN_WINDOW_S)
                                    for i in range(SCAN_WINDOWS)]


def timing_stats(parts: list[tuple[np.ndarray, np.ndarray]], fps: list[int] | None, scope: str) -> dict[str, Any]:
    """Keyframe gaps + frame-interval check, measured inside each scanned window (no decode)."""
    gaps, dts = [], []
    packets = keyframes = 0
    for pts, key in parts:
        packets += int(pts.size)
        keyframes += int(key.sum())
        kt = pts[key]
        if kt.size >= 2:
            gaps.append(np.diff(kt))
        if pts.size >= 3:
            dts.append(np.diff(pts))
    out: dict[str, Any] = {"scope": scope, "windows": len(parts), "packets": packets, "keyframes": keyframes}
    if gaps:
        g = np.concatenate(gaps)
        out.update(keyframe_gap_max_s=round(float(g.max()), 4), keyframe_gap_median_s=round(float(np.median(g)), 4))
    else:
        out.update(keyframe_gap_max_s=None, keyframe_gap_median_s=None)
    if dts and fps:
        expected = fps[1] / fps[0]
        dt = np.concatenate(dts)
        off = np.abs(dt - expected) > max(0.001, 0.1 * expected)
        out["frame_interval_off_share"] = round(float(off.mean()), 5)
        out["frame_interval_max_s"] = round(float(dt.max()), 4)
        out["is_vfr"] = bool(off.mean() > 0.01)
    else:
        out.update(frame_interval_off_share=None, frame_interval_max_s=None, is_vfr=False)
    return out


# --- audio track roles -----------------------------------------------------------------
def sample_starts(duration: float, n: int, sample_s: float) -> list[tuple[float, float]]:
    """n windows of sample_s centred at evenly spread points (25/50/75 % for n = 3)."""
    if duration <= n * sample_s:
        return [(0.0, duration)]
    return [(max(0.0, duration * (i + 1) / (n + 1) - sample_s / 2), sample_s) for i in range(n)]


def power_mean_lufs(values: list[float | None], floor: float) -> float:
    vals = [v for v in values if v is not None and np.isfinite(v)]
    if not vals:
        return floor
    return float(10 * np.log10(np.mean([10 ** (v / 10) for v in vals])))


def max_xcorr(a: np.ndarray, b: np.ndarray, max_lag: int) -> tuple[float, int]:
    """Peak |normalised cross-correlation| within ±max_lag samples → (corr, lag).

    lag > 0 means b is a delayed by `lag` samples; lag < 0 means b is early.
    Tracks recorded from the same sources can be offset: VOD #1's track 3 is track 1 shifted
    21.0 ms earlier (corr 0.9958 at that lag, 0.12–0.19 at lag 0), so a lag-0 check misses it.
    """
    n = min(a.size, b.size)
    if n < 100:
        return 0.0, 0
    a, b = a[:n] - a[:n].mean(), b[:n] - b[:n].mean()
    den = float(np.sqrt((a * a).sum() * (b * b).sum()))
    if den <= 0:
        return 0.0, 0
    size = 1 << int(np.ceil(np.log2(2 * n)))
    c = np.fft.irfft(np.fft.rfft(a, size) * np.conj(np.fft.rfft(b, size)), size)
    max_lag = min(max_lag, n - 1)
    c = np.concatenate([c[-max_lag:], c[:max_lag + 1]]) / den if max_lag > 0 else c[:1] / den
    i = int(np.argmax(np.abs(c)))
    return float(abs(c[i])), max_lag - i


def classify_tracks(stats: list[dict[str, Any]], knobs: dict[str, Any]) -> tuple[list[dict[str, Any]], int | None]:
    """Roles: silent · duplicate · mic · game · mix (docs/02 §4.1). Returns (tracks, mic_track)."""
    for t in stats:
        t["role"] = "silent" if t["lufs"] < knobs["silent_lufs"] else None
    live = [t for t in stats if t["role"] is None]
    for i, a in enumerate(live):
        for b in live[:i]:
            if b["role"] is None and abs(a["lufs"] - b["lufs"]) < knobs["dup_lufs_lu"] \
                    and a["corr"].get(b["index"], 0.0) > knobs["dup_corr"]:
                a["role"], a["duplicate_of"] = "duplicate", b["index"]
                a["duplicate_lag_s"] = a.get("lag_s", {}).get(b["index"])
                break
    live = [t for t in live if t["role"] is None]
    mic = None
    speech_known = [t for t in live if t.get("speech_share") is not None]
    if len(live) >= 2 and len(speech_known) == len(live):
        cands = [t for t in live if t["speech_share"] >= knobs["mic_speech_min"]
                 and t["game_share"] <= knobs["mic_game_max"]]
        if len(cands) == 1:
            mic = cands[0]["index"]
    for t in live:
        if mic is not None:
            t["role"] = "mic" if t["index"] == mic else "game"
        else:
            t["role"] = "mix" if len(live) == 1 or t is live[0] else "game"
    for t in stats:
        t.pop("corr", None)
        t.pop("lag_s", None)
    return stats, mic


def track_roles(path: str, summary: dict[str, Any], knobs: dict[str, Any], token: CancelToken,
                speech_fn: SpeechFn | None = None) -> tuple[list[dict[str, Any]], int | None]:
    """3 × 60-s samples per track, decoded once each (in parallel) → loudness, overlap, speech share."""
    from concurrent.futures import ThreadPoolExecutor
    windows = sample_starts(summary["duration_s"], int(knobs["samples"]), float(knobs["sample_s"]))
    jobs = [(tr["index"], w) for tr in summary["audio"] for w in windows]
    with ThreadPoolExecutor(max_workers=max(1, min(4, os.cpu_count() or 1))) as pool:
        results = list(pool.map(lambda j: media.decode_with_loudness(path, token, j[0], j[1][0], j[1][1]), jobs))
    by_track: dict[int, list[tuple[np.ndarray, dict]]] = {}
    for (idx, _), res in zip(jobs, results):
        by_track.setdefault(idx, []).append(res)
    stats, waves = [], {}
    for tr in summary["audio"]:
        token.check()
        parts = by_track[tr["index"]]
        lufs = [summ["i"] for _, summ in parts]
        pcm16 = [pcm for pcm, _ in parts]
        w16 = np.concatenate(pcm16) if pcm16 else np.zeros(0, np.float32)
        waves[tr["index"]] = w16[: w16.size // 2 * 2].reshape(-1, 2).mean(axis=1)  # 8 kHz for the overlap check
        st = {"index": tr["index"], "codec": tr["codec"], "channels": tr["channels"], "rate": tr["rate"],
              "lufs": round(power_mean_lufs(lufs, -70.0), 1), "lufs_samples": lufs, "corr": {}}
        if speech_fn is not None and st["lufs"] >= knobs["silent_lufs"]:
            st["speech_share"], st["game_share"] = (round(x, 3) for x in speech_fn(pcm16, lufs))
        stats.append(st)
    max_lag = int(knobs["dup_max_lag_s"] * 8000)
    for a in stats:
        for b in stats:
            if b["index"] < a["index"]:
                c, lag = max_xcorr(waves[b["index"]], waves[a["index"]], max_lag)
                a["corr"][b["index"]] = round(c, 4)
                a.setdefault("lag_s", {})[b["index"]] = round(lag / 8000, 4)
    return classify_tracks(stats, knobs)


# --- poster ----------------------------------------------------------------------------
#: The recording's picture: 96×54 on Home, larger in the job sheet (docs/03 S1, S2), sharp on 2× screens.
POSTER = (320, 180)
#: Taken this far into the recording (most start on menus or a loading screen) ...
POSTER_AT = 0.1
#: ... from the most typical of this many frames, so a fade or a flash is never the picture.
POSTER_FRAMES = 30


def make_poster(path: Path, duration_s: float | None, dst: Path, token: CancelToken) -> bool:
    """Write `dst` (POSTER, cropped to fill). Best effort: False, and nothing at `dst`, when ffmpeg can't.
    The recording is only read."""
    w, h = POSTER
    tmp = dst.with_name(dst.stem + ".part.jpg")
    args = media.ffmpeg_base() + [
        "-v", "error", "-y", "-ss", f"{max(0.0, (duration_s or 0.0) * POSTER_AT):.3f}", "-i", str(path),
        "-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1",
        "-vf", f"thumbnail={POSTER_FRAMES},scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,"
               f"crop={w}:{h},format=yuvj420p",
        "-q:v", "3", str(tmp)]
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        r = token.run(args, timeout=60)
    except subprocess.TimeoutExpired:
        r = None
    if r is None or r.returncode != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        _log.warning("no poster for %s: %s", path.name,
                     "timed out" if r is None else r.stderr.decode("utf-8", "replace").strip()[-300:] or "no frame")
        return False
    os.replace(tmp, dst)
    return True


# --- vod.add ---------------------------------------------------------------------------
def _knobs(core) -> dict[str, Any]:
    return {**TRACK_DEFAULTS, **core.profiles.get("generic").tuning.get("tracks", {})}


def probe_vod(path: Path, token: CancelToken, knobs: dict[str, Any], speech_fn: SpeechFn | None,
              recording_check_s: float) -> dict[str, Any]:
    if still_recording(path, recording_check_s):
        raise EngineError("VOD_STILL_RECORDING")
    try:
        raw = media.ffprobe_json(str(path), token)
    except EngineError as e:
        if "moov atom not found" in e.detail and _looks_like_mp4(path):
            raise EngineError("VOD_STILL_RECORDING", detail="moov missing") from e
        raise
    summary = summarize_probe(raw)
    if not summary["audio"]:
        _log.warning("%s has no audio track", path.name)
    t0 = time.monotonic()
    wins = scan_windows(summary["duration_s"])
    parts = [media.scan_video_packets(str(path), token, s0, d) for s0, d in wins]
    summary["timing"] = timing_stats(parts, summary["fps"], "full" if len(wins) == 1 else "sampled")
    summary["timing"]["scan_s"] = round(time.monotonic() - t0, 2)
    tracks, mic = track_roles(str(path), summary, knobs, token, speech_fn) if summary["audio"] else ([], None)
    summary["tracks"], summary["mic_track"] = tracks, mic
    return summary


def warnings_for(summary: dict[str, Any], knobs: dict[str, Any]) -> list[str]:
    w = []
    if summary["mic_track"] is None:
        w.append("warn.no_mic_track")
    if summary["timing"].get("is_vfr") or summary["rates_differ"]:
        w.append("warn.vfr")
    if summary["hdr"]:
        w.append("warn.hdr")
    if not summary["is_16x9"]:
        w.append("warn.not_16x9")
    if summary["video"]["height"] and summary["video"]["height"] < 1080:
        w.append("warn.low_res_916")
    gap = summary["timing"].get("keyframe_gap_max_s")
    if gap is None or gap > 2.0:
        w.append("warn.keyframe_gap")
    live = [t for t in summary["tracks"] if t["role"] in ("mix", "game", "mic")]
    if live and max(t["lufs"] for t in live) < knobs["quiet_lufs"]:
        w.append("warn.quiet_audio")
    if not summary["audio"]:
        w.append("warn.no_audio")
    return w


def add_vod(core, path: str, token: CancelToken, recording_check_s: float = 2.0,
            speech_fn: SpeechFn | None = None) -> dict[str, Any]:
    """`vod.add`: returns {vod_id, probe, game, tracks, warnings, existing, thumb_path}."""
    p = Path(path)
    if not p.is_absolute():
        raise EngineError("BAD_ARGS", {"arg": "path"}, detail="path must be absolute")
    if not p.is_file():
        raise EngineError("NOT_FOUND", {"what": "file", "path": str(p)})
    fp, size = fingerprint(p)
    vod_id = "v_" + fp.split(":", 1)[1][:12]
    cache = core.paths.cache_for(fp)
    probe_file = cache / "probe.json"
    existing = core.store.one("SELECT * FROM vods WHERE fingerprint=?", (fp,))
    knobs = _knobs(core)
    if speech_fn is None:
        speech_fn = _default_speech_fn(core)
    if existing and probe_file.exists():
        summary = json.loads(probe_file.read_text(encoding="utf-8"))
        if existing["path"] != str(p) or existing["status"] == "missing":
            core.store.run("UPDATE vods SET path=?, status=CASE WHEN status='missing' THEN 'new' ELSE status END, "
                           "updated_at=? WHERE id=?", (str(p), utc_now(), existing["id"]))
            _log.info("relinked %s → %s", existing["id"], p)
    else:
        summary = probe_vod(p, token, knobs, speech_fn, recording_check_s)
        summary.update(path=str(p), fingerprint=fp, size_bytes=size)
        atomic_write_json(probe_file, summary)
    poster = core.paths.poster_for(fp)
    if not poster.exists():
        make_poster(p, summary.get("duration_s"), poster, token)
    game = core.profiles.match(p)
    st = p.stat()
    mtime = datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    v = summary["video"]
    fps = summary["fps"] or [None, None]
    if existing:
        vod_id = existing["id"]
    else:
        now = utc_now()
        core.store.run(
            "INSERT INTO vods (id, fingerprint, path, size_bytes, mtime_utc, duration_s, width, height, fps_num, "
            "fps_den, is_vfr, vcodec, keyframe_gap_s, tracks_json, mic_track, game_id, game_source, "
            "game_confidence, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'new', ?, ?)",
            (vod_id, fp, str(p), size, mtime, summary["duration_s"], v["width"], v["height"], fps[0], fps[1],
             int(bool(summary["timing"].get("is_vfr"))), v["codec"], summary["timing"].get("keyframe_gap_max_s"),
             json.dumps(summary["tracks"]), summary["mic_track"], game["id"], game["source"], game["confidence"],
             now, now))
    row = core.store.one("SELECT game_id, game_source, game_confidence FROM vods WHERE id=?", (vod_id,))
    probe_out = {k: summary[k] for k in ("duration_s", "fps", "is_16x9", "hdr", "chapters")}
    probe_out.update(width=v["width"], height=v["height"], vcodec=v["codec"],
                     is_vfr=bool(summary["timing"].get("is_vfr")),
                     keyframe_gap_s=summary["timing"].get("keyframe_gap_max_s"), size_bytes=size)
    return {
        "vod_id": vod_id,
        "probe": probe_out,
        "game": {"id": row["game_id"], "source": row["game_source"], "confidence": row["game_confidence"]},
        "tracks": [{k: t.get(k) for k in ("index", "role", "lufs", "speech_share", "duplicate_of")}
                   for t in summary["tracks"]],
        "mic_track": summary["mic_track"],
        "warnings": warnings_for(summary, knobs),
        "existing": bool(existing),
        "thumb_path": str(poster) if poster.exists() else None,
    }


def _default_speech_fn(core) -> SpeechFn | None:
    """YAMNet speech share when the model is installed (HEAR step), else None."""
    try:
        from .hear import speech_share_fn
    except ImportError:
        return None
    return speech_share_fn(core)


def run(ctx) -> str:
    """Stage form: make sure probe.json exists (vod.add normally wrote it already)."""
    probe_file = ctx.cache / "probe.json"
    if probe_file.exists():
        return "probe.json"
    p = Path(ctx.vod["path"])
    summary = probe_vod(p, ctx.token, {**TRACK_DEFAULTS, **ctx.profile.tuning.get("tracks", {})}, None, 0.0)
    summary.update(path=str(p), fingerprint=ctx.vod["fingerprint"], size_bytes=p.stat().st_size)
    atomic_write_json(probe_file, summary)
    return "probe.json"
