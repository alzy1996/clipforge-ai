"""Staging for the montage export (docs/05 §8.8 "Protocol"): the app sends the render plans, sprite
manifests and PNGs into `<data>/cache/stage/<stage_id>/`, one protocol line at a time, then
`export.timeline` freezes the stage: that snapshot is what the batch renders, whatever the app edits
afterwards (`rev` is recorded, never compared with the saved project's).

- `export.stage {job_id}` → `{stage_id}`.
- `export.put {stage_id, name, data, part?, parts?}` → `{bytes}`: `name` matches
  ``^[a-z0-9_.-]{1,64}\\.(png|json)$``, `data` is base64 of at most 700,000 characters (a line stays
  under the protocol's 1 MiB); a larger file comes in numbered parts 0 … parts − 1, in order. A stage
  holds at most 2 GB.
- `export.stage.drop {stage_id}`.
- Stages are deleted when their batch ends, after 6 h unused, and at engine start.
"""

from __future__ import annotations

import base64
import binascii
import json
import shutil
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import log
from .errors import EngineError
from .timeline import STAGE_NAME_RE
from .util import new_id

_log = log.get("staging")
#: Most base64 characters in one export.put (the line stays under 1 MiB).
MAX_DATA_CHARS = 700_000
#: Most bytes one stage may hold.
MAX_STAGE_BYTES = 2 * 1024 ** 3
#: A stage nobody touched for this long is deleted.
MAX_IDLE_S = 6 * 3600
#: Most parts one file may come in (2 GB / ~512 KB per part).
MAX_PARTS = 4096
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


@dataclass
class Stage:
    id: str
    job_id: str
    dir: Path
    bytes: int = 0
    touched: float = field(default_factory=time.monotonic)
    #: The batch that froze it (export.timeline); a frozen stage takes no more puts.
    batch_id: str | None = None
    #: name → next part expected, while a file is coming in parts.
    pending: dict[str, int] = field(default_factory=dict)
    files: dict[str, int] = field(default_factory=dict)


class Stages:
    """The engine's stages (thread-safe)."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self._lock = threading.Lock()
        self._stages: dict[str, Stage] = {}

    # --- lifecycle --------------------------------------------------------------------------------
    def clear_all(self) -> int:
        """Engine start: every stage on disk is left over from an earlier run."""
        n = 0
        if self.root.is_dir():
            for d in self.root.iterdir():
                shutil.rmtree(d, ignore_errors=True)
                n += 1
        with self._lock:
            self._stages.clear()
        return n

    def sweep(self, now: float | None = None) -> list[str]:
        """Delete stages unused for MAX_IDLE_S (never one a batch holds)."""
        now = time.monotonic() if now is None else now
        with self._lock:
            old = [s for s in self._stages.values() if s.batch_id is None and now - s.touched >= MAX_IDLE_S]
            for s in old:
                self._stages.pop(s.id, None)
        for s in old:
            shutil.rmtree(s.dir, ignore_errors=True)
        return [s.id for s in old]

    # --- commands ---------------------------------------------------------------------------------
    def create(self, job_id: str) -> dict[str, Any]:
        self.sweep()
        sid = new_id("s_")
        d = self.root / sid
        d.mkdir(parents=True, exist_ok=False)
        with self._lock:
            self._stages[sid] = Stage(sid, job_id, d)
        return {"stage_id": sid}

    def get(self, stage_id: Any) -> Stage:
        with self._lock:
            s = self._stages.get(stage_id) if isinstance(stage_id, str) else None
        if s is None:
            raise EngineError("NOT_FOUND", {"what": "stage", "id": stage_id})
        return s

    def put(self, stage_id: Any, name: Any, data: Any, part: Any = None, parts: Any = None) -> dict[str, Any]:
        s = self.get(stage_id)
        if not isinstance(name, str) or not STAGE_NAME_RE.match(name):
            raise EngineError("BAD_ARGS", {"arg": "name"})
        if not isinstance(data, str) or len(data) > MAX_DATA_CHARS:
            raise EngineError("BAD_ARGS", {"arg": "data"})
        multi = part is not None or parts is not None
        if multi:
            if type(parts) is not int or not 1 <= parts <= MAX_PARTS:
                raise EngineError("BAD_ARGS", {"arg": "parts"})
            if type(part) is not int or not 0 <= part < parts:
                raise EngineError("BAD_ARGS", {"arg": "part"})
        try:
            raw = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError):
            raise EngineError("BAD_ARGS", {"arg": "data"}) from None
        with self._lock:
            if s.batch_id is not None:
                raise EngineError("BUSY", {"what": "stage", "id": s.id, "why": "export"})
            expect = s.pending.get(name, 0)
            if multi and part != expect:
                raise EngineError("BAD_ARGS", {"arg": "part", "expected": expect})
            old = s.files.get(name, 0) if (not multi or part == 0) else 0
            if s.bytes - old + len(raw) > MAX_STAGE_BYTES:
                raise EngineError("BAD_ARGS", {"arg": "data", "why": "stage_full"})
            s.touched = time.monotonic()
            final = s.dir / name
            tmp = s.dir / f"{name}.partial"
            if not multi:
                tmp.write_bytes(raw)
                tmp.replace(final)
                s.bytes += len(raw) - old
                s.files[name] = len(raw)
                s.pending.pop(name, None)
                return {"bytes": len(raw)}
            if part == 0:
                if old:
                    final.unlink(missing_ok=True)
                    s.bytes -= old
                    s.files.pop(name, None)
                tmp.write_bytes(raw)
            else:
                with tmp.open("ab") as f:
                    f.write(raw)
            s.bytes += len(raw)
            size = tmp.stat().st_size
            if part == parts - 1:
                tmp.replace(final)
                s.files[name] = size
                s.pending.pop(name, None)
            else:
                s.pending[name] = part + 1
            return {"bytes": size}

    def drop(self, stage_id: Any) -> dict[str, Any]:
        s = self.get(stage_id)
        with self._lock:
            if s.batch_id is not None:
                raise EngineError("BUSY", {"what": "stage", "id": s.id, "why": "export"})
            self._stages.pop(s.id, None)
        shutil.rmtree(s.dir, ignore_errors=True)
        return {"stage_id": s.id, "dropped": True}

    # --- for export.timeline ------------------------------------------------------------------------
    def freeze(self, stage_id: Any, job_id: str, batch_id: str) -> Stage:
        """The snapshot at Start: no more puts or drops; the batch owns the stage until `release`."""
        s = self.get(stage_id)
        with self._lock:
            if s.job_id != job_id:
                raise EngineError("BAD_ARGS", {"arg": "stage_id", "why": "another job"})
            if s.batch_id is not None:
                raise EngineError("BUSY", {"what": "stage", "id": s.id, "why": "export"})
            if s.pending:
                raise EngineError("BAD_ARGS", {"arg": "stage_id", "why": "incomplete",
                                               "name": sorted(s.pending)[0]})
            s.batch_id = batch_id
            s.touched = time.monotonic()
        return s

    def unfreeze(self, stage_id: str) -> None:
        """A Start that was refused (bad plan): the app may fix and retry with the same stage."""
        with self._lock:
            s = self._stages.get(stage_id)
            if s is not None:
                s.batch_id = None

    def release(self, stage_id: str) -> None:
        """The batch ended: the stage goes."""
        with self._lock:
            s = self._stages.pop(stage_id, None)
        if s is not None:
            shutil.rmtree(s.dir, ignore_errors=True)

    def has(self, stage: Stage, name: str) -> bool:
        with self._lock:
            return name in stage.files

    def read_json(self, stage: Stage, name: str) -> Any:
        if not self.has(stage, name):
            raise EngineError("PLAN_INVALID", {"path": name, "why": "not staged"})
        try:
            return json.loads((stage.dir / name).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise EngineError("PLAN_INVALID", {"path": name, "why": "not JSON"}) from None

    def check_png(self, stage: Stage, name: str) -> bool:
        try:
            with (stage.dir / name).open("rb") as f:
                return f.read(8) == PNG_MAGIC
        except OSError:
            return False
