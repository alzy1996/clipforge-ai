"""Engine core: the operations behind both the protocol (docs/02 §7) and the P2 command line.

The heavy lane runs one job at a time on a worker thread (docs/02 §3 'Work queue').
"""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
import zipfile
from collections import deque
from pathlib import Path
from typing import Any, Callable

from . import PROTOCOL_VERSION, __version__, hardware, jobs, log, models
from .db import Store
from .errors import Cancelled, EngineError
from .paths import Paths
from .procs import CancelToken
from .profiles import Registry
from .util import new_id, utc_now

_log = log.get("core")
MODES = ("skill", "funny", "both", "marked_only")
FORMATS = ("16x9", "9x16")
CAPTION_LANGS = ("auto", "en", "ar")
LAYOUTS = ("A", "C")
#: Options for jobs started by the app (docs/02 §7.1): stop before RENDER, make 540p proxies.
APP_JOB_OPTIONS = {"stop_before": "render", "proxies": True}
Emit = Callable[[str, dict[str, Any]], None]


def default_out_dir() -> str:
    """Where exports go until the user picks a folder (docs/02 §12)."""
    return str(Path.home() / "Videos" / "ClipForge")


#: settings.get falls back to these when nothing is stored (`is_default: true`).
SETTING_DEFAULTS: dict[str, Callable[[], Any]] = {"export.out_dir": default_out_dir}


def _noop(_e: str, _d: dict[str, Any]) -> None:
    pass


class Core:
    def __init__(self, paths: Paths, emit: Emit | None = None) -> None:
        self.paths = paths
        self.emit = emit or _noop
        self.store = Store(paths.db)
        self.profiles = Registry(paths.profiles_dir)
        self._qlock = threading.Lock()
        #: Heavy lane (docs/02 §3): ("job", job_id) and ("export", batch_id), one at a time.
        self._queue: deque[tuple[str, str]] = deque()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._current: tuple[str, CancelToken] | None = None
        self._current_kind: str | None = None
        self._worker: threading.Thread | None = None
        self._exports: dict[str, dict[str, Any]] = {}
        self._dl_lock = threading.Lock()
        self._downloads: dict[str, CancelToken] = {}
        self._recover_interrupted()

    # --- lifecycle ----------------------------------------------------------
    def _recover_interrupted(self) -> None:
        """A job still 'running' at start means the engine died mid-job → 'interrupted' (Resume)."""
        rows = self.store.all("SELECT id, vod_id FROM jobs WHERE status IN ('running','queued')")
        for r in rows:
            self.store.run("UPDATE jobs SET status='interrupted' WHERE id=?", (r["id"],))
            self.store.run("UPDATE vods SET status='interrupted', updated_at=? WHERE id=?", (utc_now(), r["vod_id"]))
            self.store.run("UPDATE stage_runs SET status='cancelled' WHERE job_id=? AND status='running'", (r["id"],))
        if rows:
            _log.info("marked %d job(s) interrupted", len(rows))

    def shutdown(self, timeout: float = 2.0) -> None:
        """Stop children, finish the worker, close the DB (stdin EOF or `shutdown`)."""
        self._stop.set()
        self._wake.set()
        cur = self._current
        if cur:
            cur[1].cancel()
        with self._dl_lock:
            for tok in self._downloads.values():
                tok.cancel()
        if self._worker and self._worker.is_alive():
            self._worker.join(timeout)
        try:
            self.store.close()
        except Exception:  # noqa: BLE001
            pass

    @property
    def busy(self) -> dict[str, Any] | None:
        cur = self._current
        if not cur:
            return None
        if self._current_kind == "export":
            return {"batch_id": cur[0], "stage": "export"}
        row = self.store.one("SELECT stage FROM jobs WHERE id=?", (cur[0],))
        return {"job_id": cur[0], "stage": row["stage"] if row else None}

    def heartbeat(self) -> dict[str, Any]:
        """engine.heartbeat data (sent every 5 s, idle too): the heavy-lane item + running downloads."""
        with self._dl_lock:
            dls = sorted(self._downloads)
        return {**(self.busy or {}), "downloads": dls}

    # --- simple commands ----------------------------------------------------
    def hello(self, app_version: str | None = None) -> dict[str, Any]:
        _log.info("hello from app %s", app_version)
        return {"engine_version": __version__, "protocol": PROTOCOL_VERSION, "pid": os.getpid()}

    def hardware(self) -> dict[str, Any]:
        enc = None
        try:
            from . import encoders
            prof = self.profiles.get("generic")
            enc = encoders.choose(self.paths, prof.tuning["render"], CancelToken())
        except Exception as e:  # noqa: BLE001 — no encoder / no ffmpeg shows as an empty list, never a crash
            _log.warning("encoder check failed: %s", e)
        return hardware.summary(self.paths.root, enc)

    def settings_get(self, key: str) -> dict[str, Any]:
        value = self.store.get_setting(key)
        if value is None and key in SETTING_DEFAULTS:
            return {"key": key, "value": SETTING_DEFAULTS[key](), "is_default": True}
        return {"key": key, "value": value, "is_default": value is None}

    def settings_set(self, key: str, value: Any) -> dict[str, Any]:
        if not isinstance(key, str) or not re.fullmatch(r"[a-z0-9_.]{1,64}", key):
            raise EngineError("BAD_ARGS", {"arg": "key"})
        self.store.set_setting(key, value)
        return {"key": key, "value": value}

    # --- VODs ---------------------------------------------------------------
    def add_vod(self, path: str, token: CancelToken | None = None, recording_check_s: float = 2.0) -> dict[str, Any]:
        from .stages import ingest
        return ingest.add_vod(self, path, token or CancelToken(), recording_check_s=recording_check_s)

    def list_vods(self) -> list[dict[str, Any]]:
        rows = self.store.all("SELECT * FROM vods ORDER BY created_at DESC")
        for r in rows:
            r["tracks"] = json.loads(r.pop("tracks_json"))
            poster = self.paths.poster_for(r["fingerprint"])
            r["thumb_path"] = str(poster) if poster.exists() else None
        return rows

    def get_vod(self, vod_id: str) -> dict[str, Any]:
        row = self.store.one("SELECT * FROM vods WHERE id=?", (vod_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "vod", "id": vod_id})
        return row

    def remove_vod(self, vod_id: str, delete_cache: bool = False) -> dict[str, Any]:
        """Forget a recording: its jobs, clips and exports rows (the recording itself is never touched;
        Sam's KEEP / DELETE labels stay, they are the tuning ground truth). BUSY while one of its jobs
        is queued or running, or one of its clips is being exported."""
        vod = self.get_vod(vod_id)
        job_ids = {r["id"] for r in self.store.all("SELECT id FROM jobs WHERE vod_id=?", (vod_id,))}
        with self._qlock:
            active = [i for k, i in self._queue if k == "job"] + ([self._current[0]] if self._current else [])
            exporting = [b for b in self._exports.values() if b["status"] in ("queued", "running")]
        if job_ids & set(active):
            raise EngineError("BUSY", {"what": "vod", "id": vod_id})
        if exporting and job_ids:
            q = ",".join("?" * len(job_ids))
            ids = {r["id"] for r in self.store.all(f"SELECT id FROM clips WHERE job_id IN ({q})", tuple(job_ids))}
            if any(ids & set(b["clip_ids"]) for b in exporting):
                raise EngineError("BUSY", {"what": "vod", "id": vod_id})
        self.store.run("DELETE FROM vods WHERE id=?", (vod_id,))  # jobs → clips → words/exports cascade
        if delete_cache:
            others = self.store.one("SELECT COUNT(*) AS n FROM vods WHERE fingerprint=?", (vod["fingerprint"],))["n"]
            if not others:
                shutil.rmtree(self.paths.cache_for(vod["fingerprint"]), ignore_errors=True)
        _log.info("vod %s removed (cache %s)", vod_id, "deleted" if delete_cache else "kept")
        return {"vod_id": vod_id, "removed": True}

    # --- jobs ---------------------------------------------------------------
    def create_job(self, vod_id: str, mode: str = "both", formats: list[str] | tuple[str, ...] = FORMATS,
                   game_id: str | None = None, mic_track: int | None = None, caption_lang: str = "auto",
                   options: dict[str, Any] | None = None) -> str:
        vod = self.get_vod(vod_id)
        if mode not in MODES:
            raise EngineError("BAD_ARGS", {"arg": "mode"})
        if mode == "marked_only":
            raise EngineError("NOT_IMPLEMENTED", {"what": "marked_only"})  # P3
        formats = list(formats)
        if not formats or any(f not in FORMATS for f in formats):
            raise EngineError("BAD_ARGS", {"arg": "formats"})
        if caption_lang not in CAPTION_LANGS:
            raise EngineError("BAD_ARGS", {"arg": "caption_lang"})
        pid = game_id or vod["game_id"] or "generic"
        prof = self.profiles.get(pid)
        if game_id and game_id != vod["game_id"]:
            self.store.run("UPDATE vods SET game_id=?, game_source='manual', game_confidence=1.0, updated_at=? "
                           "WHERE id=?", (game_id, utc_now(), vod_id))
        if mic_track is not None:
            tracks = json.loads(vod["tracks_json"])
            if mic_track not in [t["index"] for t in tracks]:
                raise EngineError("BAD_ARGS", {"arg": "mic_track"})
            self.store.run("UPDATE vods SET mic_track=?, updated_at=? WHERE id=?", (mic_track, utc_now(), vod_id))
        job_id = new_id("j_")
        self.store.run(
            "INSERT INTO jobs (id, vod_id, mode, formats_json, caption_lang, profile_id, profile_version, tier, "
            "engine_version, status, created_at, options_json) VALUES (?,?,?,?,?,?,?,?,?, 'queued', ?, ?)",
            (job_id, vod_id, mode, json.dumps(formats), caption_lang, prof.id, prof.version,
             hardware.tier_for(hardware.nvidia_gpus()), __version__, utc_now(),
             json.dumps({k: v for k, v in (options or {}).items() if v is not None})))
        return job_id

    def update_job_options(self, job_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        """Merge option changes into a stored job (None values are ignored). Returns the new options."""
        job = self.store.one("SELECT options_json FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        opts = {**json.loads(job["options_json"] or "{}"), **{k: v for k, v in changes.items() if v is not None}}
        self.store.run("UPDATE jobs SET options_json=? WHERE id=?", (json.dumps(opts), job_id))
        return opts

    def job_ctx(self, job_id: str, token: CancelToken, emit: Emit | None = None) -> jobs.JobCtx:
        job = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        vod = self.get_vod(job["vod_id"])
        if not Path(vod["path"]).exists():
            raise EngineError("VOD_MISSING", {"path": vod["path"]})
        return jobs.JobCtx(store=self.store, paths=self.paths, job=job, vod=vod,
                           profile=self.profiles.get(job["profile_id"]), token=token,
                           emit=emit or self.emit, options=json.loads(job["options_json"] or "{}"))

    def run_job(self, job_id: str, token: CancelToken | None = None, emit: Emit | None = None,
                only: tuple[str, ...] | None = None) -> dict[str, Any]:
        """Blocking run (CLI, worker thread). Returns the final job row."""
        token = token or CancelToken()
        ctx = self.job_ctx(job_id, token, emit)
        self._current, self._current_kind = (job_id, token), "job"
        try:
            jobs.run(ctx, only=only)
        finally:
            self._current, self._current_kind = None, None
        return self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))

    def enqueue(self, job_id: str, kind: str = "job") -> int:
        """Put a job (or an export batch) on the heavy lane. Returns its queue position, counted like
        `job.status`: 0 = the lane was idle and it starts now, n = n-th in line (the UI shows "queued"
        only for n > 0)."""
        with self._qlock:
            self._queue.append((kind, job_id))
            pos = len(self._queue) - (0 if self._current else 1)
            if not self._worker or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._work, name="heavy-lane", daemon=True)
                self._worker.start()
        self._wake.set()
        return pos

    def _work(self) -> None:
        while not self._stop.is_set():
            token = CancelToken()
            with self._qlock:
                item = self._queue.popleft() if self._queue else None
                if item is not None:
                    # Current from the moment it leaves the queue (same lock), so a cancel never
                    # finds it in neither place.
                    self._current, self._current_kind = (item[1], token), item[0]
            if item is None:
                self._wake.wait(1.0)
                self._wake.clear()
                continue
            kind, ident = item
            try:
                if kind == "export":
                    self._run_export(ident, token)
                    continue
                try:
                    self.run_job(ident, token=token)
                except EngineError as e:
                    self.store.run("UPDATE jobs SET status='failed', error_code=?, finished_at=? WHERE id=?",
                                   (e.code, utc_now(), ident))
                    self.emit("job.failed", {"job_id": ident, "stage": None, **e.to_dict()})
            finally:
                with self._qlock:
                    self._current, self._current_kind = None, None

    def _queue_index(self, kind: str, ident: str) -> int:
        """1-based position among the waiting items, 0 when not waiting (caller holds _qlock)."""
        for k, item in enumerate(self._queue):
            if item == (kind, ident):
                return k + 1
        return 0

    def start_job(self, **kw: Any) -> dict[str, Any]:
        job_id = self.create_job(**kw)
        return {"job_id": job_id, "queue_position": self.enqueue(job_id)}

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        with self._qlock:
            if ("job", job_id) in self._queue:
                self._queue.remove(("job", job_id))
                self.store.run("UPDATE jobs SET status='cancelled', finished_at=? WHERE id=?", (utc_now(), job_id))
                return {"job_id": job_id, "status": "cancelled"}
            cur, kind = self._current, self._current_kind
        if cur and cur[0] == job_id and kind == "job":
            cur[1].cancel()
            return {"job_id": job_id, "status": "cancelling"}
        raise EngineError("NOT_FOUND", {"what": "running job", "id": job_id})

    def resume_job(self, job_id: str) -> dict[str, Any]:
        row = self.store.one("SELECT status FROM jobs WHERE id=?", (job_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        if row["status"] not in ("interrupted", "failed", "cancelled", "paused"):
            raise EngineError("BAD_ARGS", {"arg": "job_id", "status": row["status"]})
        self.store.run("UPDATE jobs SET status='queued' WHERE id=?", (job_id,))
        return {"job_id": job_id, "queue_position": self.enqueue(job_id)}

    def job_status(self, job_id: str) -> dict[str, Any]:
        job = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        job["formats"] = json.loads(job.pop("formats_json"))
        job["stages"] = self.store.all("SELECT stage, status, duration_s FROM stage_runs WHERE job_id=? "
                                       "ORDER BY started_at", (job_id,))
        with self._qlock:
            job["queue_position"] = self._queue_index("job", job_id)
        return job

    def list_jobs(self, limit: int = 20) -> list[dict[str, Any]]:
        """Recent jobs for Home, newest first, with clip counts."""
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 200:
            raise EngineError("BAD_ARGS", {"arg": "limit"})
        rows = self.store.all(
            "SELECT j.id AS job_id, j.vod_id, v.path AS vod_path, j.status, j.stage, j.mode, j.formats_json, "
            "j.created_at, j.finished_at, j.error_code, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.rank IS NOT NULL) AS clips, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.status='kept') AS kept, "
            "(SELECT COUNT(*) FROM clips c WHERE c.job_id=j.id AND c.status='deleted') AS deleted "
            "FROM jobs j JOIN vods v ON v.id=j.vod_id ORDER BY j.created_at DESC LIMIT ?", (limit,))
        for r in rows:
            r["formats"] = json.loads(r.pop("formats_json"))
            r["vod_name"] = os.path.basename(r["vod_path"])
        return rows

    # --- clips + labels -----------------------------------------------------
    def list_clips(self, job_id: str) -> list[dict[str, Any]]:
        from .stages import preview
        job = self.store.one("SELECT j.id, v.fingerprint FROM jobs j JOIN vods v ON v.id=j.vod_id WHERE j.id=?",
                             (job_id,))
        if not job:
            raise EngineError("NOT_FOUND", {"what": "job", "id": job_id})
        cache = self.paths.cache_for(job["fingerprint"])
        rows = self.store.all("SELECT * FROM clips WHERE job_id=? ORDER BY rank IS NULL, rank, s_final DESC",
                              (job_id,))
        for r in rows:
            r["signals"] = json.loads(r.pop("signals_json"))
            thumb = cache / "previews" / r["id"] / "thumb.jpg"
            r["thumb_path"] = str(thumb) if thumb.exists() else None
            px = preview.read_proxy(cache, r["id"])
            r["proxy_path"] = str(preview.proxy_files(cache, r["id"])[0]) if px else None
            r["proxy_t0_s"] = px["t0_s"] if px else None
        return rows

    def clip_rows(self, clip_ids: list[str]) -> list[dict[str, Any]]:
        """Clip rows in the given order; NOT_FOUND names the first missing id."""
        rows = []
        for cid in clip_ids:
            r = self.store.one("SELECT * FROM clips WHERE id=?", (cid,))
            if not r:
                raise EngineError("NOT_FOUND", {"what": "clip", "id": cid})
            rows.append(r)
        return rows

    def clip_preview(self, clip_id: str) -> dict[str, Any]:
        """Paths the Review player needs. Makes the 540p proxy when it is missing or no longer covers
        the clip (a later trim). Runs beside the heavy lane: it writes only its own files."""
        from .stages import common, preview
        row = self.clip_rows([clip_id])[0]
        token = CancelToken()
        ctx = self.job_ctx(row["job_id"], token)
        px = preview.read_proxy(ctx.cache, clip_id)
        t_in, t_out = common.final_span(row)
        if px is None or not (px["t0_s"] <= t_in + 1e-3 and t_out <= px["t0_s"] + px["duration_s"] + 1e-3):
            px = preview.make_proxy(ctx, row)
        d = ctx.cache / "previews" / clip_id
        wave = d / "wave.json"
        return {"clip_id": clip_id, "proxy_path": str(preview.proxy_files(ctx.cache, clip_id)[0]),
                "proxy_t0_s": px["t0_s"], "proxy_duration_s": px["duration_s"],
                "thumb_path": str(d / "thumb.jpg") if (d / "thumb.jpg").exists() else None,
                "wave_path": str(wave) if wave.exists() else None}

    # --- exports (heavy lane, docs/02 §7.1) ----------------------------------
    def start_export(self, clip_ids: list[Any], formats: list[Any], layout: str, out_dir: str) -> dict[str, Any]:
        if not clip_ids or not all(isinstance(c, str) for c in clip_ids) or len(set(clip_ids)) != len(clip_ids):
            raise EngineError("BAD_ARGS", {"arg": "clip_ids"})
        if not formats or any(f not in FORMATS for f in formats) or len(set(formats)) != len(formats):
            raise EngineError("BAD_ARGS", {"arg": "formats"})
        if layout not in LAYOUTS:
            raise EngineError("BAD_ARGS", {"arg": "layout"})
        if not out_dir or not os.path.isabs(out_dir):
            raise EngineError("BAD_ARGS", {"arg": "out_dir"})
        self.clip_rows(clip_ids)  # every clip must exist now
        batch_id = new_id("b_")
        self._exports[batch_id] = {"batch_id": batch_id, "clip_ids": list(clip_ids), "formats": list(formats),
                                   "layout": layout, "out_dir": out_dir, "status": "queued"}
        return {"batch_id": batch_id, "queue_position": self.enqueue(batch_id, kind="export")}

    def _run_export(self, batch_id: str, token: CancelToken | None = None) -> None:
        from . import exporter
        b = self._exports.get(batch_id)
        if not b:
            return
        token = token or CancelToken()
        self._current, self._current_kind = (batch_id, token), "export"
        try:
            exporter.run_batch(self, b, token)
        finally:
            self._current, self._current_kind = None, None

    def cancel_export(self, batch_id: str) -> dict[str, Any]:
        with self._qlock:
            if ("export", batch_id) in self._queue:
                self._queue.remove(("export", batch_id))
                self._exports[batch_id]["status"] = "cancelled"
                self.emit("export.failed", {"batch_id": batch_id, "code": "CANCELLED", "key": "err.cancelled",
                                            "params": {}})
                return {"batch_id": batch_id, "status": "cancelled"}
            cur, kind = self._current, self._current_kind
        if cur and cur[0] == batch_id and kind == "export":
            cur[1].cancel()
            return {"batch_id": batch_id, "status": "cancelling"}
        raise EngineError("NOT_FOUND", {"what": "running export", "id": batch_id})

    # --- models (docs/02 §7.1) ------------------------------------------------
    def models_status(self) -> dict[str, Any]:
        with self._dl_lock:
            active = frozenset(self._downloads)
        return models.status(self.paths, active)

    def models_download(self, name: str) -> dict[str, Any]:
        if name not in models.SPECS:
            raise EngineError("BAD_ARGS", {"arg": "name"})
        with self._dl_lock:
            if name not in self._downloads:
                tok = CancelToken()
                self._downloads[name] = tok
                threading.Thread(target=self._download, args=(name, tok), name=f"download-{name}",
                                 daemon=True).start()
        return {"name": name, "state": "downloading"}

    def _download(self, name: str, token: CancelToken) -> None:
        last = [0.0]

        def progress(done: int, total: int) -> None:
            now = time.monotonic()
            if now - last[0] >= 0.5 or done >= total:
                last[0] = now
                self.emit("models.progress", {"name": name, "done_bytes": done, "total_bytes": total,
                                              "pct": round(100.0 * done / max(1, total), 1)})
        try:
            # room for the download + what is unpacked from it (the wheel is deleted afterwards)
            spec = models.SPECS[name]
            need = sum(s for s, _ in spec["files"].values()) + (spec["wheel"]["size"] if "wheel" in spec else 0)
            hardware.check_disk(self.paths.models, need // (1024 * 1024))
            models.download(self.paths, name, progress, token.check)
            self.emit("models.done", {"name": name})
        except Cancelled:
            self.emit("models.failed", {"name": name, "code": "CANCELLED", "key": "err.cancelled", "params": {}})
        except EngineError as e:
            _log.error("download %s failed: %s", name, e)
            self.emit("models.failed", {"name": name, **e.to_dict()})
        except Exception as e:  # noqa: BLE001
            _log.exception("download %s crashed", name)
            self.emit("models.failed", {"name": name, **EngineError("INTERNAL", detail=repr(e)).to_dict()})
        finally:
            with self._dl_lock:
                self._downloads.pop(name, None)

    def models_cancel(self, name: str) -> dict[str, Any]:
        if name not in models.SPECS:
            raise EngineError("BAD_ARGS", {"arg": "name"})
        with self._dl_lock:
            tok = self._downloads.get(name)
        if tok:
            tok.cancel()  # the partial file stays: the next download resumes it
            return {"name": name, "state": "cancelling"}
        return {"name": name, "state": models.status_one(self.paths, name, True, False)["state"]}

    # --- logs ------------------------------------------------------------------
    def logs_export(self) -> dict[str, Any]:
        """Zip the log folder (+ versions and the hardware summary) into <data>/exports/. The user decides
        where to send it; nothing leaves the PC by itself."""
        out = self.paths.root / "exports"
        out.mkdir(parents=True, exist_ok=True)
        dst = out / f"clipforge-logs-{time.strftime('%Y%m%d-%H%M%S')}.zip"
        with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for f in sorted(self.paths.logs.glob("*.log")):
                z.write(f, f"logs/{f.name}")
            info = {"engine_version": __version__, "protocol": PROTOCOL_VERSION, "made_at": utc_now()}
            try:
                info["hardware"] = hardware.summary(self.paths.root)
            except Exception as e:  # noqa: BLE001
                info["hardware_error"] = repr(e)
            z.writestr("about.json", json.dumps(info, indent=2))
        return {"zip_path": str(dst)}

    def set_label(self, clip_id: str, verdict: str, note: str | None = None) -> dict[str, Any]:
        """Sam's KEEP / DELETE = ground truth for precision@10 (docs/02 §5). NONE = un-keep (docs/03 §9:
        Enter toggles keep): the clip goes back to a candidate and no label is left, so a clip that was
        only un-ticked never counts as a DELETE."""
        if verdict not in ("KEEP", "DELETE", "NONE"):
            raise EngineError("BAD_ARGS", {"arg": "verdict"})
        clip = self.store.one("SELECT c.*, v.fingerprint FROM clips c JOIN jobs j ON j.id=c.job_id "
                              "JOIN vods v ON v.id=j.vod_id WHERE c.id=?", (clip_id,))
        if not clip:
            raise EngineError("NOT_FOUND", {"what": "clip", "id": clip_id})
        t0 = clip["user_in_s"] if clip["user_in_s"] is not None else clip["in_s"]
        t1 = clip["user_out_s"] if clip["user_out_s"] is not None else clip["out_s"]
        with self.store.tx() as c:
            c.execute("DELETE FROM labels WHERE vod_fingerprint=? AND ABS(t0_s-?)<0.01 AND ABS(t1_s-?)<0.01",
                      (clip["fingerprint"], t0, t1))
            if verdict != "NONE":
                c.execute("INSERT INTO labels (vod_fingerprint, t0_s, t1_s, verdict, kind, note, created_at) "
                          "VALUES (?,?,?,?,?,?,?)", (clip["fingerprint"], t0, t1, verdict,
                                                     clip["kind"] if clip["kind"] in ("skill", "funny") else "other",
                                                     note, utc_now()))
            status = {"KEEP": "kept", "DELETE": "deleted", "NONE": "candidate"}[verdict]
            c.execute("UPDATE clips SET status=?, updated_by='user', updated_at=? WHERE id=?",
                      (status, utc_now(), clip_id))
        return {"clip_id": clip_id, "verdict": verdict}
