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


# --- the montage (docs/05 §8.8 `export.timeline`, T6 §9.3 "Whole-montage export") -------------------
#: Progress events at most this often (s), besides stage changes.
PROGRESS_EVERY_S = 0.5
#: A format whose file fails QC is rendered once more in the same run (docs/05 §9.3).
QC_ATTEMPTS = 2


def progress_units(frames: int, formats: int, chunked: list[bool]) -> int:
    """Frames of work in a batch (docs/05 §9.3 "Progress"): the sound once, then per format its
    video, its stitch (only when it is chunked) and its QC decode, each counted in montage frames."""
    return frames * (1 + sum(3 if c else 2 for c in chunked[:formats]))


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
    """One montage batch (docs/05 §8.8 "Work per batch", §9.3 "Whole-montage export"): the sound
    once, then per format its video (one ffmpeg run when the montage is one chunk; else each chunk to
    MPEG-TS, joined by the concat demuxer with ``-c copy`` and muxed with audio.m4a to MP4
    +faststart), then the QC; a format that fails QC is rendered once more. Never raises: the outcome
    goes out as `export.timeline.*` events. Progress = frames done / frames of work over all of it."""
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
    cat = core_catalog()
    # the same chunks check_plan measured the decoder cap on (limits.timeline_max_inputs, per chunk)
    max_in = int(cat.get("limits", {}).get("timeline_max_inputs", 48))
    chunks = {f: timeline.plan_chunks(plans[f], max_inputs=max_in) for f in formats}
    frames_all = plans[formats[0]]["frames"]
    total = progress_units(frames_all, len(formats), [len(chunks[f]) > 1 for f in formats])
    state: dict[str, Any] = {"done": 0, "ok": 0, "failed": 0, "last": 0.0, "ts_parts": 0, "units": 0,
                             "overall": 0.0}

    def progress(fmt: str | None, stage_name: str, file_pct: float, units: int, force: bool = False,
                 **extra: Any) -> None:
        """`units` = frames of work done so far in the batch; the bar never moves back (a re-render)."""
        overall = max(state["overall"], min(1.0, units / total))
        state["overall"] = overall
        now = time.monotonic()
        if not force and now - state["last"] < PROGRESS_EVERY_S:
            return
        state["last"] = now
        emit("export.timeline.progress", {"batch_id": bid, "format": fmt, "stage": stage_name,
                                          "files_done": state["done"], "files_total": len(formats),
                                          "file_pct": round(file_pct, 1), "overall_pct": round(100.0 * overall, 1),
                                          **extra})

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
        need = sum(montage_estimate_mb(plans[f], rcfg) for f in formats)
        hardware.check_disk(out_dir, need)
        work = stage.dir / "work"
        work.mkdir(parents=True, exist_ok=True)
        if any(len(chunks[f]) > 1 for f in formats):
            # the chunks of one format sit in the stage until they are joined
            hardware.check_disk(work, max(montage_estimate_mb(plans[f], rcfg) for f in formats))

        # 1. The sound, once.
        progress(None, "audio", 0.0, 0, force=True)
        aplan = render.audio_plan(ctx)
        # T5: imported files and SFX ({id: audio file}); Core.asset_paths comes with package B's assets.
        asset_ids = sorted({x["clip"] for x in plans[formats[0]]["audio"] if x.get("origin")})
        resolve = getattr(core, "asset_paths", None)
        assets = resolve(asset_ids) if (asset_ids and callable(resolve)) else None
        audio = mixer.make_audio(plans[formats[0]], vod_path, aplan["inputs"] if aplan else None, a, work, token,
                                 assets=assets)
        state["units"] = frames_all
        progress(None, "audio", 100.0, state["units"], force=True)
        enc = encoders.choose(core.paths, rcfg, token)
        game = render.game_slug(ctx.profile)
        major = media.ffmpeg_major()
        cfr_cache: dict[tuple[int, int], bool] = {}
        gop_s = float(dict(ctx.vod).get("keyframe_gap_s") or 0.0)

        def ffmpeg_head() -> list[str]:
            return [media.find_tool("ffmpeg"), "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1",
                    "-stats_period", "0.5", "-y"]

        def run(args: list[str], step: str, fmt: str, on_frame: Any, dst: Path) -> None:
            """One streamed ffmpeg into `dst` (a .part); FFMPEG_FAILED when it fails or writes nothing."""
            def on_progress(block: dict[str, str]) -> None:
                try:
                    f = int(block.get("frame", "0"))
                except ValueError:
                    return
                on_frame(f)
            r = token.stream(args, on_progress, timeout=6 * 3600, cwd=str(work))
            if r.returncode != 0 or not dst.exists():
                raise EngineError("FFMPEG_FAILED", {"step": step, "format": fmt}, detail=r.stderr[-1500:])

        def video_graph(plan: dict[str, Any], gfx: dict[str, Any], fmt: str, tag: str, num: int, den: int):
            def cfr(part: timeline.Part) -> bool:
                key = (part.start_frame, part.last_frame)
                if key not in cfr_cache:
                    cfr_cache[key] = part_is_cfr(vod_path, part, num, den, token, gop_s)
                return cfr_cache[key]
            gfx_list = None
            if not timeline.gfx_is_blank(gfx):
                gfx_list = stage.dir / f"gfx_{fmt}{tag}.ffconcat"
                gfx_list.write_text(timeline.ffconcat(gfx), encoding="utf-8")
            sharpen = rcfg["vertical"].get("sharpen") if fmt == "9x16" else None
            vid_ids = sorted(timeline.layer_assets(plan))
            vfiles = core.asset_video_files(vid_ids) if vid_ids else None
            vg = timeline.build_video(plan, catalog=cat, vod_path=vod_path,
                                      gfx_list=str(gfx_list) if gfx_list else None, sharpen=sharpen, cfr=cfr,
                                      stage_dir=stage.dir, asset_files=vfiles)
            script = timeline.write_script(work / f"graph_{fmt}{tag}.txt", vg.graph)
            inputs: list[str] = []
            for inp in vg.inputs:
                inputs += inp
            return vg, inputs, media.filter_script_args(script, major)

        def render_format(fmt: str, dst: Path, base: int) -> int:
            """Write `dst`'s .part (part_path) and return the parts that used the timestamp chain.
            `base` = units done before this format."""
            plan, gfx = plans[fmt], gfxs[fmt]
            num, den = plan["rate"]["num"], plan["rate"]["den"]
            frames = plan["frames"]
            cks = chunks[fmt]
            vlen = frames * (2 if len(cks) > 1 else 1)        # encode (+ stitch) units of this format
            bps = encoders.bitrate_bps(plan["out"]["w"], plan["out"]["h"], num / den, rcfg["bitrate_mbps"])
            venc = [*encoders.video_args(enc, bps, num / den, rcfg), "-fps_mode", "cfr", "-r", f"{num}/{den}"]
            assert part_path is not None

            def at(done: int, **extra: Any) -> None:
                done = min(done, vlen)
                progress(fmt, "video", 100.0 * done / vlen, base + done, **extra)

            if len(cks) == 1:
                vg, inputs, script = video_graph(plan, gfx, fmt, "", num, den)
                args = [*ffmpeg_head(), *inputs, "-i", str(work / "audio.m4a"), *script,
                        "-map", "[vout]", "-map", f"{vg.n_inputs}:a:0", *venc, "-frames:v", str(frames),
                        "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", str(part_path)]
                _log.info("montage %s %s: %d inputs, %d frames, %s -> %s", bid, fmt, vg.n_inputs, frames, enc, dst.name)
                run(args, "montage_video", fmt, lambda f: at(f), part_path)
                return vg.timestamp_parts
            # Chunks to MPEG-TS (each from an IDR: its own encode), then one stitch.
            ts_parts = 0
            names: list[str] = []
            for i, c in enumerate(cks):
                token.check()
                sub, sg = timeline.sub_plan(plan, c.f0, c.f1), timeline.sub_gfx(gfx, c.f0, c.f1)
                vg, inputs, script = video_graph(sub, sg, fmt, f"_{i:03d}", num, den)
                ts_parts += vg.timestamp_parts
                name = f"chunk_{fmt}_{i:03d}.ts"
                tmp = work / (name + ".part")
                args = [*ffmpeg_head(), *inputs, *script, "-map", "[vout]", *venc, "-frames:v", str(c.frames), "-an",
                        "-output_ts_offset", f"{c.f0 * den / num:.9f}", "-f", "mpegts", str(tmp)]
                _log.info("montage %s %s chunk %d/%d: frames %d-%d, %d items, %d inputs", bid, fmt, i + 1, len(cks),
                          c.f0, c.f1, c.items, vg.n_inputs)
                run(args, "montage_chunk", fmt, lambda f, c=c, i=i: at(c.f0 + f, chunk=i + 1, chunks=len(cks)), tmp)
                os.replace(tmp, work / name)
                names.append(name)
                at(c.f1, chunk=i + 1, chunks=len(cks))
            lst = work / f"chunks_{fmt}.ffconcat"
            lst.write_text(timeline.chunk_list(names, [c.frames for c in cks], num, den), encoding="utf-8")
            args = [*ffmpeg_head(), "-f", "concat", "-safe", "0", "-i", str(lst), "-i", str(work / "audio.m4a"),
                    "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4",
                    str(part_path)]
            try:
                run(args, "montage_stitch", fmt, lambda f: at(frames + f), part_path)
            finally:
                for n in names:
                    (work / n).unlink(missing_ok=True)
            return ts_parts

        # 2. + 3. Video per format, then its QC (and once more when the QC fails).
        for fmt in formats:
            token.check()
            plan = plans[fmt]
            num, den = plan["rate"]["num"], plan["rate"]["den"]
            frames = plan["frames"]
            vlen = frames * (2 if len(chunks[fmt]) > 1 else 1)
            base = state["units"]
            dst = render.unique_path(out_dir, timeline.output_name(game, frames, num, den, fmt))
            part_path = dst.with_name(dst.stem + ".part")
            # The row names its .part while it renders: an engine that dies leaves it for the restart to remove.
            set_row(fmt, status="running", encoder=enc, path=str(part_path))
            progress(fmt, "video", 0.0, base, force=True)
            q: dict[str, Any] = {}
            first_fail: dict[str, Any] | None = None
            try:
                for attempt in range(1, QC_ATTEMPTS + 1):
                    ts_parts = render_format(fmt, dst, base)
                    os.replace(part_path, dst)
                    progress(fmt, "qc", 0.0, base + vlen, force=True)
                    q = montage_qc(dst, token, frames, num, den, a, bool(audio.get("silent")))
                    q["timestamp_parts"] = ts_parts
                    q["chunks"] = len(chunks[fmt])
                    q["attempts"] = attempt
                    if q["pass"] or attempt == QC_ATTEMPTS:
                        break
                    first_fail = {k: q.get(k) for k in ("frames", "lufs", "true_peak_db", "decode_errors")}
                    first_fail["what"] = _qc_what(q)
                    _log.warning("montage QC failed %s (%s): rendering it once more", dst.name, first_fail["what"])
                    dst.unlink(missing_ok=True)
                    progress(fmt, "video", 0.0, base, force=True)
            except EngineError as e:
                _log.error("montage %s %s failed: %s", bid, fmt, e.detail[-600:])
                set_row(fmt, status="failed", error_code=e.code, path=None)
                state["done"] += 1
                state["failed"] += 1
                state["units"] = base + vlen + frames
                emit("export.timeline.file", {"batch_id": bid, "format": fmt, "path": None, "frames": None,
                                              "duration_s": None, "lufs": None, "true_peak_db": None,
                                              "qc_pass": False, "encoder": enc, "size_bytes": None,
                                              "error": e.to_dict()})
                continue
            finally:
                if part_path is not None and part_path.exists():
                    part_path.unlink()
                part_path = None
            state["ts_parts"] += q["timestamp_parts"]
            q["rerendered"] = first_fail is not None
            if first_fail is not None:
                q["first_qc"] = first_fail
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
            state["units"] = base + vlen + frames
            ev = {"batch_id": bid, "format": fmt, "path": str(dst), "frames": q["frames"],
                  "duration_s": q["duration_s"], "lufs": q["lufs"], "true_peak_db": q["true_peak_db"],
                  "qc_pass": q["pass"], "encoder": enc, "size_bytes": size, "error": err,
                  "rerendered": q["rerendered"]}
            emit("export.timeline.file", ev)
            progress(fmt, "qc", 100.0, state["units"], force=True)
        core._end_timeline(batch, "done", None)
        emit("export.timeline.done", {"batch_id": bid, "out_dir": str(out_dir), "files_ok": state["ok"],
                                      "files_failed": state["failed"], "timestamp_parts": state["ts_parts"]})
        _log.info("montage %s done: %d ok, %d failed -> %s", bid, state["ok"], state["failed"], out_dir)
    except Cancelled:
        if part_path is not None and part_path.exists():
            part_path.unlink()
        _drop_part_paths(core, bid)
        core._end_timeline(batch, "cancelled", "CANCELLED")
        emit("export.timeline.failed", {"batch_id": bid, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
    except EngineError as e:
        _log.error("montage %s failed: %s %s", bid, e, e.detail[-600:])
        if part_path is not None and part_path.exists():
            part_path.unlink()
        _drop_part_paths(core, bid)
        core._end_timeline(batch, "failed", e.code)
        emit("export.timeline.failed", {"batch_id": bid, **e.to_dict()})
    except Exception as e:  # noqa: BLE001 — a bug must end as a visible failure
        _log.exception("montage %s crashed", bid)
        if part_path is not None and part_path.exists():
            part_path.unlink()
        _drop_part_paths(core, bid)
        core._end_timeline(batch, "failed", "INTERNAL")
        emit("export.timeline.failed", {"batch_id": bid, **EngineError("INTERNAL", detail=repr(e)).to_dict()})


def _drop_part_paths(core: "Core", batch_id: str) -> None:
    """A batch that stops: its rows no longer name a .part (it is gone)."""
    core.store.run("UPDATE timeline_exports SET path=NULL WHERE batch_id=? AND path LIKE '%.part'", (batch_id,))


def recover_interrupted(store: Any) -> int:
    """Engine start (docs/05 §8.8, §9.3): montage rows still queued or running belong to an engine that
    died. Their .part file (named on the row while it rendered) is removed, and they become failed /
    INTERRUPTED; chunks and the sound sat in the stage, which goes at start anyway. Returns the rows."""
    from .util import utc_now
    rows = store.all("SELECT id, path FROM timeline_exports WHERE status IN ('running','queued')")
    for r in rows:
        p = r["path"]
        if p and str(p).endswith(".part"):
            try:
                Path(p).unlink(missing_ok=True)
            except OSError as e:
                _log.warning("could not remove %s: %s", p, e)
    if rows:
        store.run("UPDATE timeline_exports SET status='failed', error_code='INTERRUPTED', "
                  "path=CASE WHEN path LIKE '%.part' THEN NULL ELSE path END, updated_at=? "
                  "WHERE status IN ('running','queued')", (utc_now(),))
    return len(rows)


def core_catalog() -> dict[str, Any]:
    from .core import load_catalog
    return load_catalog()
