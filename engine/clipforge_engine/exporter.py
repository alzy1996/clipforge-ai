"""Export batches (docs/02 §7.1 `export.start`): render the clips Sam kept, on the heavy lane.

A batch = clip ids × formats with one layout into one folder. It reuses RENDER's per-file code
(same encode, loudness method and QC, docs/02 §12) and reports each file as it lands:
`export.progress` before a file, `export.file` after it (path + QC, or the error), `export.done` at
the end, `export.failed` when the whole batch stops (cancel, recording moved, disk full …).
"""

from __future__ import annotations

from collections import OrderedDict
from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import encoders, hardware, jobs, log
from .errors import Cancelled, EngineError
from .procs import CancelToken
from .stages import common, render

if TYPE_CHECKING:
    from .core import Core

_log = log.get("exporter")
#: Disk estimate per file = duration × (video + audio bitrate) × this margin, plus a fixed reserve.
SIZE_MARGIN = 1.15


def estimate_mb(ctx, rows: list[dict[str, Any]], formats: list[str]) -> int:
    """Rough output size in MB for `rows` × `formats` (bitrate table of the profile)."""
    rcfg = ctx.profile.tuning["render"]
    rate = common.fps(ctx)
    w, h = int(ctx.vod["width"] or 1920), int(ctx.vod["height"] or 1080)
    v = rcfg["vertical"]
    total_bits = 0.0
    for r in rows:
        t_in, t_out = common.final_span(r)
        for fmt in formats:
            ow, oh = (w, h) if fmt == "16x9" else (int(v["w"]), int(v["h"]))
            bps = encoders.bitrate_bps(ow, oh, rate, rcfg["bitrate_mbps"]) * float(rcfg["maxrate_x"])
            total_bits += (t_out - t_in) * (bps + int(rcfg["audio"]["aac_kbps"]) * 1000)
    return int(total_bits / 8 / (1024 * 1024) * SIZE_MARGIN) + 1


def run_batch(core: "Core", batch: dict[str, Any], token: CancelToken) -> None:
    """Run one batch to the end. Never raises: the outcome goes out as events."""
    emit = core.emit
    bid = batch["batch_id"]
    formats: list[str] = batch["formats"]
    layout: str = batch["layout"]
    out_dir = Path(batch["out_dir"])
    batch["status"] = "running"
    state = {"done": 0, "ok": 0, "failed": 0}
    try:
        token.check()  # cancelled while it was leaving the queue
        rows = core.clip_rows(batch["clip_ids"])
        total = max(1, len(rows) * len(formats))
        groups: "OrderedDict[str, list[dict[str, Any]]]" = OrderedDict()
        for r in rows:
            groups.setdefault(r["job_id"], []).append(r)
        ctxs = []
        need = 0
        for job_id, rs in groups.items():
            ctx = core.job_ctx(job_id, token)
            ctx.options = {**ctx.options, "layout": layout, "out_dir": str(out_dir)}
            ctx.stage = "export"
            ctxs.append((ctx, rs))
            need += estimate_mb(ctx, rs, formats)
        hardware.check_disk(out_dir, need)

        def on_start(r: dict[str, Any], fmt: str) -> None:
            emit("export.progress", {"batch_id": bid, "clip_id": r["id"], "format": fmt,
                                     "files_done": state["done"], "files_total": total,
                                     "overall_pct": round(100.0 * state["done"] / total, 1)})

        def on_file(r: dict[str, Any], fmt: str, res: dict[str, Any]) -> None:
            state["done"] += 1
            q = res.get("qc") or {}
            passed = bool(res["error"] is None and q.get("pass"))
            state["ok" if passed else "failed"] += 1
            ev: dict[str, Any] = {"batch_id": bid, "clip_id": r["id"], "format": fmt, "path": res["path"],
                                  "lufs": q.get("lufs"), "true_peak_db": q.get("true_peak_db"), "qc_pass": passed,
                                  "target_lufs": q.get("target_lufs"), "tp_max_db": q.get("tp_max_db"),
                                  "captions": res["captions"]}
            if res["error"] is not None:
                ev["error"] = res["error"]
            emit("export.file", ev)

        for ctx, rs in ctxs:
            try:
                render.render_rows(ctx, rs, formats, layout, out_dir, on_start=on_start, on_file=on_file)
            finally:
                jobs._clean_tmp(ctx)
        batch["status"] = "done"
        emit("export.done", {"batch_id": bid, "out_dir": str(out_dir), "files_ok": state["ok"],
                             "files_failed": state["failed"]})
        _log.info("export %s done: %d ok, %d failed → %s", bid, state["ok"], state["failed"], out_dir)
    except Cancelled:
        batch["status"] = "cancelled"
        emit("export.failed", {"batch_id": bid, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
    except EngineError as e:
        batch["status"] = "failed"
        _log.error("export %s failed: %s", bid, e)
        emit("export.failed", {"batch_id": bid, **e.to_dict()})
    except Exception as e:  # noqa: BLE001 — a bug must end as a visible failure
        batch["status"] = "failed"
        _log.exception("export %s crashed", bid)
        emit("export.failed", {"batch_id": bid, **EngineError("INTERNAL", detail=repr(e)).to_dict()})


# --- the montage (docs/05 §8.8 `export.timeline`) ------------------------------------------------------
#: Share of the batch's progress bar the sound takes (mixed once for every format).
AUDIO_SHARE = 0.08
#: Share of each format's slice the QC decode takes.
QC_SHARE = 0.1
#: Progress events at most this often (s), besides stage changes.
PROGRESS_EVERY_S = 0.5


def montage_estimate_mb(plan: dict[str, Any], rcfg: dict[str, Any]) -> int:
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    secs = plan["frames"] * den / num
    bps = encoders.bitrate_bps(plan["out"]["w"], plan["out"]["h"], num / den, rcfg["bitrate_mbps"]) * float(rcfg["maxrate_x"])
    return int(secs * (bps + int(rcfg["audio"]["aac_kbps"]) * 1000) / 8 / (1024 * 1024) * SIZE_MARGIN) + 1


def montage_qc(path: Path, token: CancelToken, frames: int, num: int, den: int, a: dict[str, Any],
               silent: bool) -> dict[str, Any]:
    """docs/05 §8.8 "QC per file": frames exact (counted by a full decode, which must report no
    error), I = −14 ± 1 LU (a silent montage is exempt), TP ≤ −1 dBTP."""
    from . import media
    seen = {"frame": 0}

    def on_progress(block: dict[str, str]) -> None:
        try:
            seen["frame"] = int(block.get("frame", seen["frame"]))
        except ValueError:
            pass
    args = [media.find_tool("ffmpeg"), "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1",
            "-i", str(path), "-map", "0:v:0", "-map", "0:a:0?", "-f", "null", "-"]
    r = token.stream(args, on_progress, timeout=3600)
    decode_ok = r.returncode == 0 and not r.stderr.strip()
    loud = media.loudness(str(path), token, true_peak=True)
    i, tp = loud.get("i"), loud.get("tp")
    res = {"frames": seen["frame"], "expect_frames": frames, "duration_s": round(seen["frame"] * den / num, 4),
           "lufs": i, "true_peak_db": tp, "target_lufs": a["target_lufs"], "tp_max_db": a["tp_max_db"],
           "silent": silent, "decode_ok": decode_ok, "decode_errors": r.stderr.strip()[-300:] or None,
           "frames_ok": seen["frame"] == frames,
           "loudness_ok": silent or (i is not None and abs(i - a["target_lufs"]) <= a["pass_lu"]),
           "peak_ok": (tp is None and silent) or (tp is not None and tp <= a["tp_max_db"])}
    res["pass"] = bool(res["frames_ok"] and res["decode_ok"] and res["loudness_ok"] and res["peak_ok"])
    return res


def _qc_what(q: dict[str, Any]) -> str:
    for key, what in (("frames_ok", "frames"), ("decode_ok", "decode"), ("loudness_ok", "loudness"),
                      ("peak_ok", "peak")):
        if not q.get(key):
            return what
    return ""


def part_is_cfr(vod_path: str, part: timeline.Part, num: int, den: int, token: CancelToken, gop_s: float = 0.0) -> bool:
    """Whether a part's packets are CFR (timeline.cfr_ok). ffprobe's -read_intervals starts at the
    keyframe at or before the start and counts `+dur` from THAT keyframe, so the read is lengthened by
    the recording's keyframe gap (at least 2 s): a window that ends short would fail every mid-GOP part
    and send it to the slower timestamp chain."""
    from . import media, timeline
    rate = num / den
    lo = (part.start_frame - 0.5) / rate
    hi = (part.last_frame + 0.5) / rate
    start = max(0.0, lo - 0.2)
    try:
        pts, _ = media.scan_video_packets(vod_path, token, start, hi - start + 0.2 + max(2.0, gop_s), timeout=300)
    except EngineError:
        return False
    return timeline.cfr_ok(list(pts), part, num, den)


def run_timeline_batch(core: "Core", batch: dict[str, Any], token: CancelToken) -> None:
    """One montage batch (docs/05 §8.8 "Work per batch"): the sound once, then one ffmpeg run per
    format, then the QC. Never raises: the outcome goes out as `export.timeline.*` events."""
    import json
    import os
    import time
    from . import media, mixer, timeline
    from .util import utc_now
    emit = core.emit
    bid = batch["batch_id"]
    formats: list[str] = batch["formats"]
    out_dir = Path(batch["out_dir"])
    rows: dict[str, str] = batch["rows"]
    plans: dict[str, dict[str, Any]] = batch["plans"]
    gfxs: dict[str, dict[str, Any]] = batch["gfx"]
    stage = core.stages.get(batch["stage_id"])
    batch["status"] = "running"
    per_fmt = (1.0 - AUDIO_SHARE) / len(formats)
    state: dict[str, Any] = {"done": 0, "ok": 0, "failed": 0, "last": 0.0, "ts_parts": 0}

    def progress(fmt: str | None, stage_name: str, file_pct: float, overall: float, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - state["last"] < PROGRESS_EVERY_S:
            return
        state["last"] = now
        emit("export.timeline.progress", {"batch_id": bid, "format": fmt, "stage": stage_name,
                                          "files_done": state["done"], "files_total": len(formats),
                                          "file_pct": round(file_pct, 1), "overall_pct": round(100.0 * overall, 1)})

    def set_row(fmt: str, **cols: Any) -> None:
        keys = ", ".join(f"{k}=?" for k in cols)
        core.store.run(f"UPDATE timeline_exports SET {keys}, updated_at=? WHERE id=?",
                       (*cols.values(), utc_now(), rows[fmt]))

    part_path: Path | None = None
    try:
        token.check()
        ctx = core.job_ctx(batch["job_id"], token)
        ctx.stage = "export"
        rcfg = ctx.profile.tuning["render"]
        a = rcfg["audio"]
        vod_path = ctx.vod["path"]
        out_dir.mkdir(parents=True, exist_ok=True)
        hardware.check_disk(out_dir, sum(montage_estimate_mb(plans[f], rcfg) for f in formats))
        work = stage.dir / "work"
        work.mkdir(parents=True, exist_ok=True)
        cat = core_catalog()

        # 1. The sound, once.
        progress(None, "audio", 0.0, 0.0, force=True)
        aplan = render.audio_plan(ctx)
        # T5: imported files and SFX ({id: audio file}); Core.asset_paths comes with package B's assets.
        asset_ids = sorted({x["clip"] for x in plans[formats[0]]["audio"] if x.get("origin")})
        resolve = getattr(core, "asset_paths", None)
        assets = resolve(asset_ids) if (asset_ids and callable(resolve)) else None
        audio = mixer.make_audio(plans[formats[0]], vod_path, aplan["inputs"] if aplan else None, a, work, token,
                                 assets=assets)
        progress(None, "audio", 100.0, AUDIO_SHARE, force=True)
        enc = encoders.choose(core.paths, rcfg, token)
        game = render.game_slug(ctx.profile)
        major = media.ffmpeg_major()
        cfr_cache: dict[tuple[int, int], bool] = {}

        gop_s = float(dict(ctx.vod).get("keyframe_gap_s") or 0.0)

        def cfr(part: timeline.Part) -> bool:
            key = (part.start_frame, part.last_frame)
            if key not in cfr_cache:
                cfr_cache[key] = part_is_cfr(vod_path, part, num, den, token, gop_s)
            return cfr_cache[key]

        # 2. + 3. Video per format, then its QC.
        for idx, fmt in enumerate(formats):
            token.check()
            plan, gfx = plans[fmt], gfxs[fmt]
            num, den = plan["rate"]["num"], plan["rate"]["den"]
            frames = plan["frames"]
            base = AUDIO_SHARE + idx * per_fmt
            set_row(fmt, status="running", encoder=enc)
            progress(fmt, "video", 0.0, base, force=True)
            gfx_list = None
            if not timeline.gfx_is_blank(gfx):
                gfx_list = stage.dir / f"gfx_{fmt}.ffconcat"
                gfx_list.write_text(timeline.ffconcat(gfx), encoding="utf-8")
            sharpen = rcfg["vertical"].get("sharpen") if fmt == "9x16" else None
            vid_ids = sorted(timeline.layer_assets(plan))
            vfiles = core.asset_video_files(vid_ids) if vid_ids else None
            vg = timeline.build_video(plan, catalog=cat, vod_path=vod_path,
                                      gfx_list=str(gfx_list) if gfx_list else None, sharpen=sharpen, cfr=cfr,
                                      stage_dir=stage.dir, asset_files=vfiles)
            state["ts_parts"] += vg.timestamp_parts
            script = timeline.write_script(work / f"graph_{fmt}.txt", vg.graph)
            dst = render.unique_path(out_dir, timeline.output_name(game, frames, num, den, fmt))
            part_path = dst.with_name(dst.stem + ".part")
            bps = encoders.bitrate_bps(plan["out"]["w"], plan["out"]["h"], num / den, rcfg["bitrate_mbps"])
            args = [media.find_tool("ffmpeg"), "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1",
                    "-stats_period", "0.5", "-y"]
            for inp in vg.inputs:
                args += inp
            args += ["-i", str(work / "audio.m4a"), *media.filter_script_args(script, major),
                     "-map", "[vout]", "-map", f"{vg.n_inputs}:a:0",
                     *encoders.video_args(enc, bps, num / den, rcfg), "-fps_mode", "cfr", "-r", f"{num}/{den}",
                     "-frames:v", str(frames), "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", str(part_path)]

            def on_progress(block: dict[str, str], base: float = base, frames: int = frames, fmt: str = fmt) -> None:
                try:
                    f = int(block.get("frame", "0"))
                except ValueError:
                    return
                pct = min(1.0, f / frames)
                progress(fmt, "video", 100.0 * pct, base + per_fmt * (1 - QC_SHARE) * pct)

            _log.info("montage %s %s: %d inputs, %d frames, %s → %s", bid, fmt, vg.n_inputs, frames, enc, dst.name)
            try:
                r = token.stream(args, on_progress, timeout=6 * 3600, cwd=str(work))
                if r.returncode != 0 or not part_path.exists():
                    raise EngineError("FFMPEG_FAILED", {"step": "montage_video", "format": fmt},
                                      detail=r.stderr[-1500:])
                os.replace(part_path, dst)
            except EngineError as e:
                _log.error("montage %s %s failed: %s", bid, fmt, e.detail[-600:])
                set_row(fmt, status="failed", error_code=e.code)
                state["done"] += 1
                state["failed"] += 1
                emit("export.timeline.file", {"batch_id": bid, "format": fmt, "path": None, "frames": None,
                                              "duration_s": None, "lufs": None, "true_peak_db": None,
                                              "qc_pass": False, "encoder": enc, "size_bytes": None,
                                              "error": e.to_dict()})
                continue
            finally:
                if part_path.exists():
                    part_path.unlink()
                part_path = None
            progress(fmt, "qc", 0.0, base + per_fmt * (1 - QC_SHARE), force=True)
            q = montage_qc(dst, token, frames, num, den, a, bool(audio.get("silent")))
            q["timestamp_parts"] = vg.timestamp_parts
            q["audio"] = {k: audio.get(k) for k in ("gain", "i", "tp", "silent")}
            size = dst.stat().st_size
            err = None if q["pass"] else EngineError("QC_FAILED", {"what": _qc_what(q)}).to_dict()
            set_row(fmt, status="done", path=str(dst), frames=q["frames"], lufs=q["lufs"],
                    true_peak_db=q["true_peak_db"], size_bytes=size, qc_json=json.dumps(q),
                    error_code=None if q["pass"] else "QC_FAILED")
            if not q["pass"]:
                _log.warning("montage QC FAILED %s: %s", dst.name, q)
            state["done"] += 1
            state["ok" if q["pass"] else "failed"] += 1
            ev = {"batch_id": bid, "format": fmt, "path": str(dst), "frames": q["frames"],
                  "duration_s": q["duration_s"], "lufs": q["lufs"], "true_peak_db": q["true_peak_db"],
                  "qc_pass": q["pass"], "encoder": enc, "size_bytes": size, "error": err}
            emit("export.timeline.file", ev)
            progress(fmt, "qc", 100.0, base + per_fmt, force=True)
        core._end_timeline(batch, "done", None)
        emit("export.timeline.done", {"batch_id": bid, "out_dir": str(out_dir), "files_ok": state["ok"],
                                      "files_failed": state["failed"], "timestamp_parts": state["ts_parts"]})
        _log.info("montage %s done: %d ok, %d failed → %s", bid, state["ok"], state["failed"], out_dir)
    except Cancelled:
        if part_path is not None and part_path.exists():
            part_path.unlink()
        core._end_timeline(batch, "cancelled", "CANCELLED")
        emit("export.timeline.failed", {"batch_id": bid, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
    except EngineError as e:
        _log.error("montage %s failed: %s %s", bid, e, e.detail[-600:])
        core._end_timeline(batch, "failed", e.code)
        emit("export.timeline.failed", {"batch_id": bid, **e.to_dict()})
    except Exception as e:  # noqa: BLE001 — a bug must end as a visible failure
        _log.exception("montage %s crashed", bid)
        core._end_timeline(batch, "failed", "INTERNAL")
        emit("export.timeline.failed", {"batch_id": bid, **EngineError("INTERNAL", detail=repr(e)).to_dict()})


def core_catalog() -> dict[str, Any]:
    from .core import load_catalog
    return load_catalog()
