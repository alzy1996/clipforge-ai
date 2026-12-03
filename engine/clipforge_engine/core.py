"""Engine core: the operations behind both the protocol (docs/02 §7) and the P2 command line.

The heavy lane runs one job at a time on a worker thread (docs/02 §3 'Work queue').
"""

from __future__ import annotations

import json
import os
import re
import threading
from collections import deque
from pathlib import Path
from typing import Any, Callable

from . import PROTOCOL_VERSION, __version__, hardware, jobs, log
from .db import Store
from .errors import EngineError
from .paths import Paths
from .procs import CancelToken
from .profiles import Registry
from .util import new_id, utc_now

_log = log.get("core")
MODES = ("skill", "funny", "both", "marked_only")
FORMATS = ("16x9", "9x16")
CAPTION_LANGS = ("auto", "en", "ar")
Emit = Callable[[str, dict[str, Any]], None]


def _noop(_e: str, _d: dict[str, Any]) -> None:
    pass


class Core:
    def __init__(self, paths: Paths, emit: Emit | None = None) -> None:
        self.paths = paths
        self.emit = emit or _noop
        self.store = Store(paths.db)
        self.profiles = Registry(paths.profiles_dir)
        self._qlock = threading.Lock()
        self._queue: deque[str] = deque()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._current: tuple[str, CancelToken] | None = None
        self._worker: threading.Thread | None = None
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
        row = self.store.one("SELECT stage FROM jobs WHERE id=?", (cur[0],))
        return {"job_id": cur[0], "stage": row["stage"] if row else None}

    # --- simple commands ----------------------------------------------------
    def hello(self, app_version: str | None = None) -> dict[str, Any]:
        _log.info("hello from app %s", app_version)
        return {"engine_version": __version__, "protocol": PROTOCOL_VERSION, "pid": os.getpid()}

    def hardware(self) -> dict[str, Any]:
        return hardware.summary(self.paths.root)

    def settings_get(self, key: str) -> dict[str, Any]:
        return {"key": key, "value": self.store.get_setting(key)}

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
        return rows

    def get_vod(self, vod_id: str) -> dict[str, Any]:
        row = self.store.one("SELECT * FROM vods WHERE id=?", (vod_id,))
        if not row:
            raise EngineError("NOT_FOUND", {"what": "vod", "id": vod_id})
        return row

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
        self._current = (job_id, token)
        try:
            jobs.run(ctx, only=only)
        finally:
            self._current = None
        return self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))

    def enqueue(self, job_id: str) -> int:
        with self._qlock:
            self._queue.append(job_id)
            pos = len(self._queue) + (1 if self._current else 0)
            if not self._worker or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._work, name="heavy-lane", daemon=True)
                self._worker.start()
        self._wake.set()
        return pos

    def _work(self) -> None:
        while not self._stop.is_set():
            with self._qlock:
                job_id = self._queue.popleft() if self._queue else None
            if job_id is None:
                self._wake.wait(1.0)
                self._wake.clear()
                continue
            try:
                self.run_job(job_id)
            except EngineError as e:
                self.store.run("UPDATE jobs SET status='failed', error_code=?, finished_at=? WHERE id=?",
                               (e.code, utc_now(), job_id))
                self.emit("job.failed", {"job_id": job_id, "stage": None, **e.to_dict()})

    def start_job(self, **kw: Any) -> dict[str, Any]:
        job_id = self.create_job(**kw)
        return {"job_id": job_id, "queue_position": self.enqueue(job_id)}

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        with self._qlock:
            if job_id in self._queue:
                self._queue.remove(job_id)
                self.store.run("UPDATE jobs SET status='cancelled', finished_at=? WHERE id=?", (utc_now(), job_id))
                return {"job_id": job_id, "status": "cancelled"}
        cur = self._current
        if cur and cur[0] == job_id:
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
            job["queue_position"] = (list(self._queue).index(job_id) + 1) if job_id in self._queue else 0
        return job

    # --- clips + labels -----------------------------------------------------
    def list_clips(self, job_id: str) -> list[dict[str, Any]]:
        rows = self.store.all("SELECT * FROM clips WHERE job_id=? ORDER BY rank IS NULL, rank, s_final DESC",
                              (job_id,))
        for r in rows:
            r["signals"] = json.loads(r.pop("signals_json"))
        return rows

    def set_label(self, clip_id: str, verdict: str, note: str | None = None) -> dict[str, Any]:
        """Sam's KEEP / DELETE = ground truth for precision@10 (docs/02 §5)."""
        if verdict not in ("KEEP", "DELETE"):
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
            c.execute("INSERT INTO labels (vod_fingerprint, t0_s, t1_s, verdict, kind, note, created_at) "
                      "VALUES (?,?,?,?,?,?,?)", (clip["fingerprint"], t0, t1, verdict,
                                                 clip["kind"] if clip["kind"] in ("skill", "funny") else "other",
                                                 note, utc_now()))
            c.execute("UPDATE clips SET status=?, updated_by='user', updated_at=? WHERE id=?",
                      ("kept" if verdict == "KEEP" else "deleted", utc_now(), clip_id))
        return {"clip_id": clip_id, "verdict": verdict}
