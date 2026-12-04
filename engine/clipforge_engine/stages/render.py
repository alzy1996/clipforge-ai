"""RENDER (docs/02 §4.9, §12): each ranked clip → 16:9 and/or 9:16 MP4 with captions, −14 LUFS, QC'd.

- Audio: mic 0 dB + game −3 dB when the game is its own track, else the mix. Loudness by the
  measured method: gain → 4× oversampled limiter (ceiling −2 dBFS) → back to the source rate → AAC.
  The gain is iterated on audio-only encodes (each pass measures the ENCODED audio) until it is
  within −14 ± 0.5 LU (max 4 passes); the video encodes reuse that gain (same filters, same AAC
  encoder → the same loudness; QC measures the final file anyway).
- Video: 16:9 = source size. 9:16 1080×1920: A = centre crop at crop_x (+ light sharpen when
  upscaled), C = whole frame 1080 wide over a blurred, darkened copy. Source fps, CFR.
- Captions: .ass per clip + format, burned in with `ass=…:shaping=complex` (captions_ass).
  Arabic only after verify_arabic passed; otherwise an .srt is written beside the clip.
- QC on every file: I = −14 ± 1 LU, true peak ≤ −1 dBTP, duration ± 1 frame. A fail is flagged in
  exports.qc_json + the log, never hidden. Files are never overwritten (`_v2`, `_v3` …).
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Callable

from .. import captions_ass as CAP
from .. import encoders, log, media
from ..errors import Cancelled, EngineError
from ..util import atomic_write_json, fmt_mmss, new_id, utc_now
from . import common, hear

_log = log.get("render")
KIND_WORD = {"skill": "Skill", "funny": "Funny", "mark": "Marked"}


# --- names + folders ------------------------------------------------------------------------------
def game_slug(profile) -> str:
    if profile.id == "generic":
        return "Clip"
    return re.sub(r"[^A-Za-z0-9]", "", profile.get("title") or profile.id) or "Clip"


def unique_path(folder: Path, stem: str, ext: str = ".mp4") -> Path:
    p = folder / f"{stem}{ext}"
    k = 2
    while p.exists():
        p = folder / f"{stem}_v{k}{ext}"
        k += 1
    return p


def out_dir(ctx) -> Path:
    if ctx.options.get("out_dir"):
        return Path(ctx.options["out_dir"])
    game = ctx.profile.get("title") if ctx.profile.id != "generic" else "Other"
    return Path.home() / "Videos" / "ClipForge" / game / Path(ctx.vod["path"]).stem


# --- audio ----------------------------------------------------------------------------------------
def audio_plan(ctx) -> dict[str, Any] | None:
    """Which tracks make the export audio: [(audio index, dB)] + the source sample rate."""
    primary, voice = hear.pick_tracks(ctx.tracks, ctx.vod["mic_track"])
    if primary is None:
        return None
    a = ctx.profile.tuning["render"]["audio"]
    rate = int(primary.get("rate") or 48000)
    if voice is not None and voice is not primary and primary.get("role") == "game":
        return {"inputs": [(voice["index"], 0.0), (primary["index"], float(a["game_db"]))], "rate": rate}
    return {"inputs": [(primary["index"], 0.0)], "rate": rate}


def mix_graph(plan: dict[str, Any], out: str) -> str:
    ins = plan["inputs"]
    if len(ins) == 1:
        return f"[0:a:{ins[0][0]}]anull[{out}]"
    legs = ";".join(f"[0:a:{i}]volume={db:.2f}dB[m{k}]" for k, (i, db) in enumerate(ins))
    return legs + ";" + "".join(f"[m{k}]" for k in range(len(ins))) + \
        f"amix=inputs={len(ins)}:normalize=0:duration=longest[{out}]"


def loud_graph(plan: dict[str, Any], gain_db: float, a: dict[str, Any], out: str = "a") -> str:
    rate = plan["rate"]
    return (mix_graph(plan, "mx") + f";[mx]volume={gain_db:.3f}dB,aresample={rate * int(a['oversample'])},"
            f"alimiter=limit={a['limit']}:attack={a['attack_ms']}:release={a['release_ms']}:level=disabled,"
            f"aresample={rate}[{out}]")


def measure_source(ctx, plan, t_in: float, dur: float) -> dict[str, float | None]:
    args = media.ffmpeg_base() + ["-v", "info", "-nostats", "-ss", f"{t_in:.3f}", "-t", f"{dur:.3f}",
                                  "-i", ctx.vod["path"], "-filter_complex",
                                  mix_graph(plan, "mx") + ";[mx]ebur128=framelog=quiet:peak=true[o]",
                                  "-map", "[o]", "-f", "null", "-"]
    r = ctx.token.run(args, timeout=600)
    err = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "render_measure"}, detail=err[-500:])
    return media.parse_ebur128_summary(err)


def encode_audio(ctx, plan, gain_db: float, t_in: float, dur: float, dst: Path, a: dict[str, Any]) -> None:
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-ss", f"{t_in:.3f}", "-t", f"{dur:.3f}", "-i", ctx.vod["path"],
                                  "-filter_complex", loud_graph(plan, gain_db, a), "-map", "[a]",
                                  "-c:a", "aac", "-b:a", f"{a['aac_kbps']}k", "-ac", "2", str(dst)]
    r = ctx.token.run(args, timeout=600)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "render_audio"}, detail=r.stderr.decode("utf-8", "replace")[-500:])


def next_gain(passes: list[dict[str, float]], a: dict[str, Any]) -> float:
    """g + (target − I) / slope; slope from the last two passes (first pass: slope_first), clamped."""
    last = passes[-1]
    lo, hi = a["slope_range"]
    if len(passes) == 1 or abs(last["gain"] - passes[-2]["gain"]) < 1e-6:
        slope = a["slope_first"]
    else:
        slope = (last["i"] - passes[-2]["i"]) / (last["gain"] - passes[-2]["gain"])
        slope = min(max(slope, lo), hi)
    return last["gain"] + (a["target_lufs"] - last["i"]) / slope


def best_pass(passes: list[dict[str, float]], a: dict[str, Any]) -> dict[str, float]:
    ok_peak = [p for p in passes if p["tp"] is not None and p["tp"] <= a["tp_max_db"]] or passes
    return min(ok_peak, key=lambda p: abs(p["i"] - a["target_lufs"]))


def loudness_loop(ctx, plan, t_in: float, dur: float, work: Path) -> dict[str, Any]:
    a = ctx.profile.tuning["render"]["audio"]
    src = measure_source(ctx, plan, t_in, dur)
    i_src = src.get("i")
    if i_src is None or i_src == float("-inf") or i_src < -69:
        return {"source": src, "gain": 0.0, "passes": [], "silent": True}
    passes: list[dict[str, float]] = []
    gain = a["target_lufs"] - i_src
    for k in range(int(a["max_passes"])):
        dst = work / f"aud_{k}.m4a"
        encode_audio(ctx, plan, gain, t_in, dur, dst, a)
        m = media.loudness(str(dst), ctx.token, true_peak=True)
        passes.append({"gain": round(gain, 3), "i": m.get("i"), "tp": m.get("tp")})
        if m.get("i") is None:
            break
        if abs(m["i"] - a["target_lufs"]) <= a["aim_lu"] and (m.get("tp") or 0) <= a["tp_max_db"]:
            break
        gain = next_gain(passes, a)
    best = best_pass([p for p in passes if p["i"] is not None], a) if passes else {"gain": gain}
    return {"source": src, "gain": best["gain"], "passes": passes, "silent": False}


# --- video ----------------------------------------------------------------------------------------
def even(x: float) -> int:
    return max(2, int(round(x / 2.0)) * 2)


def video_chain(fmt: str, layout: str, w: int, h: int, crop_x: float, v: dict[str, Any]) -> tuple[str, int, int]:
    """[0:v:0] … [vb] (before captions) + output size."""
    if fmt == "16x9":
        return "[0:v:0]setsar=1[vb]", even(w), even(h)
    ow, oh = int(v["w"]), int(v["h"])
    if layout == "C":
        fg_h = int(v["c_fg_h"])
        bh = int(v["c_blur_h"])
        bw = even(bh * ow / oh)
        r = int(v["c_blur_radius"])
        rc = max(1, r // 2)
        dark = round(255 * float(v["c_darken"]))
        # LGPL filters only: the shipped ffmpeg has no --enable-gpl, and boxblur + eq are GPL-only (P2 used them;
        # the Windows smoke test caught it). Two box passes per plane = boxblur power 2 (luma r, chroma r/2);
        # lutyuv takes `c_darken` of full scale off the luma. 8-bit first, so 0..255 holds for 10-bit HEVC too.
        # Measured against the P2 chain on VOD #1: PSNR 47 dB (same look).
        blur = (f"avgblur=sizeX={r}:planes=1,avgblur=sizeX={r}:planes=1,"
                f"avgblur=sizeX={rc}:planes=6,avgblur=sizeX={rc}:planes=6")
        return (f"[0:v:0]split=2[bg][fg];"
                f"[bg]scale=-2:{bh},crop={bw}:{bh},format=yuv420p,{blur},scale={ow}:{oh},"
                f"lutyuv=y='clip(val-{dark},0,255)'[b];"
                f"[fg]scale={ow}:{fg_h}:flags=lanczos[f];[b][f]overlay=0:{(oh - fg_h) // 2},setsar=1[vb]"), ow, oh
    cw = min(even(h * ow / oh), even(w))
    x = min(max(0, int(round((crop_x * w - cw / 2) / 2.0)) * 2), even(w) - cw)   # even, may be 0 (even() floors at 2)
    sharpen = f",unsharp={v['sharpen']}" if oh > h else ""
    return f"[0:v:0]crop={cw}:{h}:{x}:0,scale={ow}:{oh}:flags=lanczos{sharpen},setsar=1[vb]", ow, oh


def encode_video(ctx, t_in: float, n_frames: int, rate: float, graph: str, enc_args: list[str], plan,
                 gain_db: float, a: dict[str, Any], dst: Path, work: Path) -> None:
    dur = n_frames / rate
    args = media.ffmpeg_base() + ["-v", "error", "-y", "-ss", f"{t_in:.3f}", "-t", f"{dur + 0.5:.3f}",
                                  "-i", ctx.vod["path"], "-filter_complex", graph]
    args += ["-map", "[v]"]
    if plan is not None:
        args += ["-map", "[a]", "-c:a", "aac", "-b:a", f"{a['aac_kbps']}k", "-ac", "2"]
    args += [*enc_args, "-fps_mode", "cfr", "-r", f"{rate:.6g}", "-frames:v", str(n_frames), "-t", f"{dur:.6f}",
             "-movflags", "+faststart", "-f", "mp4", str(dst)]
    r = ctx.token.run(args, timeout=3600, cwd=work)
    if r.returncode != 0:
        raise EngineError("FFMPEG_FAILED", {"step": "render_video"}, detail=r.stderr.decode("utf-8", "replace")[-800:])


def qc(path: Path, token, expect_s: float, rate: float, a: dict[str, Any]) -> dict[str, Any]:
    probe = media.ffprobe_json(str(path), token)
    vs = next((s for s in probe.get("streams", []) if s.get("codec_type") == "video"), {})
    frames = int(vs.get("nb_frames") or 0)
    dur_v = frames / rate if frames else float(vs.get("duration") or 0)
    has_audio = any(s.get("codec_type") == "audio" for s in probe.get("streams", []))
    loud = media.loudness(str(path), token, true_peak=True) if has_audio else {"i": None, "tp": None}
    i, tp = loud.get("i"), loud.get("tp")
    res = {"frames": frames, "duration_s": round(dur_v, 4), "expect_s": round(expect_s, 4),
           "lufs": i, "true_peak_db": tp, "target_lufs": a["target_lufs"], "tp_max_db": a["tp_max_db"],
           "width": vs.get("width"), "height": vs.get("height"),
           "duration_ok": abs(dur_v - expect_s) <= 1.0 / rate + 1e-3,
           "loudness_ok": i is not None and abs(i - a["target_lufs"]) <= a["pass_lu"],
           "peak_ok": tp is not None and tp <= a["tp_max_db"]}
    res["pass"] = bool(res["duration_ok"] and res["loudness_ok"] and res["peak_ok"])
    return res


# --- stage + export batches ----------------------------------------------------------------------
OnFile = Callable[[dict[str, Any], str, dict[str, Any]], None]


def render_rows(ctx, rows: list[dict[str, Any]], formats: list[str], layout: str, folder: Path,
                on_start: Callable[[dict[str, Any], str], None] | None = None,
                on_file: OnFile | None = None) -> dict[str, Any]:
    """Render `rows` × `formats` into `folder` (the RENDER stage and `export.start` share this).

    Each file is encoded to a `.part` name and renamed when done, so a cancel or a crash never leaves
    a half file under a real name. `on_file(row, fmt, result)` gets every finished or failed file:
    result = {path, qc, captions, error}. Cancel raises Cancelled after cleaning up."""
    rcfg = ctx.profile.tuning["render"]
    ccfg = ctx.profile.tuning["captions"]
    a = rcfg["audio"]
    rate = common.fps(ctx)
    w, h = int(ctx.vod["width"] or 1920), int(ctx.vod["height"] or 1080)
    folder.mkdir(parents=True, exist_ok=True)
    work = ctx.tmp
    CAP.copy_fonts(ctx.paths.fonts_dir, work / "fonts")
    enc = encoders.choose(ctx.paths, rcfg, ctx.token)
    plan = audio_plan(ctx)
    vert = ctx.profile.get("vertical", {})
    ar_check: dict[str, Any] | None = None
    summary: dict[str, Any] = {"encoder": enc, "layout": layout, "folder": str(folder), "clips": []}
    for r in rows:
        if on_start and formats:
            on_start(r, formats[0])  # the row's first file starts with its loudness passes (seconds)
        t_in, t_out = common.final_span(r)
        n_frames = max(1, round((t_out - t_in) * rate))
        dur = n_frames / rate
        t0 = time.monotonic()
        audio = loudness_loop(ctx, plan, t_in, dur, work) if plan else {"gain": 0.0, "passes": [], "silent": True}
        lang = r.get("caption_lang")
        word_rows = ctx.store.all("SELECT * FROM words WHERE clip_id=? ORDER BY i", (r["id"],))
        words = CAP.clip_words(word_rows, t_in, t_out, lang, ccfg) if (r["captions_on"] and lang) else []
        burn = bool(words)
        if burn and lang == "ar":
            if ar_check is None:
                fam = ccfg["font"]["ar"]
                ar_check = CAP.verify_arabic(ctx.paths.fonts_dir, fam, ccfg["fonts"][fam]["file"], work / "check",
                                             ctx.token)
                summary["arabic_check"] = ar_check
            burn = bool(ar_check.get("ok"))
        captions = "burned" if burn else ("srt" if words else "none")
        stem = f"{game_slug(ctx.profile)}_{KIND_WORD.get(r['kind'], 'Clip')}_{r['rank']:02d}_{fmt_mmss(t_in)}"
        clip_sum: dict[str, Any] = {"clip_id": r["id"], "rank": r["rank"], "kind": r["kind"], "in": t_in, "out": t_out,
                                    "frames": n_frames, "audio": audio, "lang": lang, "words": len(words),
                                    "captions": captions, "exports": []}
        for i, fmt in enumerate(formats):
            if on_start and i:
                on_start(r, fmt)
            chain, ow, oh = video_chain(fmt, layout, w, h, float(vert.get("crop_x", 0.5)), rcfg["vertical"])
            key = "169" if fmt == "16x9" else f"916_{layout}"
            graph = chain
            lines = []
            if words:
                st = CAP.style_for(lang, ow, oh, "169" if fmt == "16x9" else "916",
                                   float(vert.get("caption_y", {}).get(key, 0.85 if fmt == "16x9" else 0.68)), ccfg)
                ass_text, lines = CAP.build_ass(words, st, ccfg, ctx.paths.fonts_dir, dur)
                if burn:
                    ass_name = f"c_{r['rank']:02d}_{fmt}.ass"
                    (work / ass_name).write_text(ass_text, encoding="utf-8")
                    graph = chain.replace("[vb]", f",{CAP.burn_filter(ass_name)}[v]")
            if graph == chain:
                graph = chain.replace("[vb]", "[v]")
            if plan is not None:
                graph += ";" + loud_graph(plan, audio["gain"], a)
            dst = unique_path(folder, f"{stem}_{fmt}")
            part = dst.with_name(dst.stem + ".part")
            eid = new_id("e_")
            ctx.store.run("INSERT INTO exports (id, clip_id, format, layout, path, encoder, status, created_at) "
                          "VALUES (?,?,?,?,?,?, 'running', ?)",
                          (eid, r["id"], fmt, layout if fmt == "9x16" else None, str(dst), enc, utc_now()))
            bps = encoders.bitrate_bps(ow, oh, rate, rcfg["bitrate_mbps"])
            try:
                encode_video(ctx, t_in, n_frames, rate, graph, encoders.video_args(enc, bps, rate, rcfg), plan,
                             audio["gain"], a, part, work)
                os.replace(part, dst)
            except EngineError as e:
                ctx.store.run("UPDATE exports SET status='failed', error_code=?, finished_at=? WHERE id=?",
                              (e.code, utc_now(), eid))
                _log.error("export %s %s failed: %s", r["id"], fmt, e.detail[-300:])
                clip_sum["exports"].append({"format": fmt, "status": "failed", "error": e.code})
                if on_file:
                    on_file(r, fmt, {"path": None, "qc": None, "captions": captions, "error": e.to_dict()})
                continue
            except Cancelled:
                ctx.store.run("UPDATE exports SET status='cancelled', finished_at=? WHERE id=?", (utc_now(), eid))
                raise
            finally:
                if part.exists():
                    part.unlink()
            q = qc(dst, ctx.token, dur, rate, a)
            if words and not burn:
                dst.with_suffix(".srt").write_text(CAP.build_srt(lines), encoding="utf-8")
            ctx.store.run("UPDATE exports SET status='done', lufs=?, true_peak_db=?, size_bytes=?, duration_s=?, "
                          "error_code=?, qc_json=?, finished_at=? WHERE id=?",
                          (q["lufs"], q["true_peak_db"], dst.stat().st_size, q["duration_s"],
                           None if q["pass"] else "QC_FAILED", json.dumps(q), utc_now(), eid))
            if not q["pass"]:
                _log.warning("QC FAILED %s: %s", dst.name, q)
            clip_sum["exports"].append({"format": fmt, "path": str(dst), "bitrate": bps, "size": dst.stat().st_size,
                                        "lines": len(lines), "qc": q})
            if on_file:
                on_file(r, fmt, {"path": str(dst), "qc": q, "captions": captions, "error": None})
        clip_sum["seconds"] = round(time.monotonic() - t0, 1)
        if any(x.get("qc") for x in clip_sum["exports"]):
            ctx.store.run("UPDATE clips SET status=CASE WHEN status='candidate' THEN 'exported' ELSE status END, "
                          "updated_at=? WHERE id=?", (utc_now(), r["id"]))
        summary["clips"].append(clip_sum)
    return summary


def run(ctx) -> str:
    name = f"render_{ctx.job_id}.json"
    formats = json.loads(ctx.job["formats_json"])
    layout = ctx.options.get("layout") or "A"
    rows = common.ranked_clips(ctx)
    folder = out_dir(ctx)
    total = max(1, len(rows) * len(formats))
    done = 0

    def on_file(_r: dict[str, Any], _fmt: str, res: dict[str, Any]) -> None:
        nonlocal done
        if res["error"] is None:
            done += 1
            ctx.progress(100.0 * done / total)

    summary = render_rows(ctx, rows, formats, layout, folder, on_file=on_file)
    atomic_write_json(ctx.cache / name, summary)
    fails = sum(1 for c in summary["clips"] for x in c["exports"] if not x.get("qc", {}).get("pass"))
    _log.info("RENDER: %d clips × %s with %s → %s (%d QC fails)", len(rows), formats, summary["encoder"], folder,
              fails)
    return name
