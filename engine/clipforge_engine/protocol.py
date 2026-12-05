"""JSON-lines protocol app ⇄ engine (docs/02 §7).

One UTF-8 JSON object per line, '\\n'-terminated, ≤ 1 MiB per line, "v": 1 on every message.
- command:  {"v":1,"id":"c17","cmd":"job.start","args":{...}}
- success:  {"v":1,"id":"c17","ok":true,"data":{...}}
- error:    {"v":1,"id":"c18","ok":false,"error":{"code":"...","key":"err....","params":{}}}
- event:    {"v":1,"event":"job.progress","data":{...}}
"""

from __future__ import annotations

import json
import os
import re
import threading
from typing import Any

from . import PROTOCOL_VERSION
from .errors import EngineError
from .util import json_safe

MAX_LINE_BYTES = 1 << 20  # 1 MiB, newline included
MAX_ID_LEN = 64
#: How much of a too-long line is kept to find its request id (the app writes "v", "id", "cmd" first).
HEAD_BYTES = 256
_HEAD_ID = re.compile(rb'"id"\s*:\s*"([A-Za-z0-9_.:-]{1,%d})"' % MAX_ID_LEN)


def id_in_head(head: bytes) -> str | None:
    """The request id at the start of a line too long to parse (before its "args"), or None.

    Lets the engine answer LINE_TOO_LONG to the request that caused it, so the app fails that one
    command at once instead of waiting for its timeout."""
    m = _HEAD_ID.search(head.split(b'"args"', 1)[0])
    return m.group(1).decode("ascii") if m else None


def parse_command(line: bytes) -> dict[str, Any]:
    """Validate one incoming line → {'id', 'cmd', 'args'}.

    Raises EngineError with the request id in params['id'] when one could be read,
    so the caller can still answer the right request.
    """
    if len(line) > MAX_LINE_BYTES:
        raise EngineError("LINE_TOO_LONG", {"max_bytes": MAX_LINE_BYTES})
    try:
        obj = json.loads(line.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise EngineError("BAD_JSON", detail=str(e)) from None
    if not isinstance(obj, dict):
        raise EngineError("BAD_REQUEST", detail="message is not an object")
    raw_id = obj.get("id")
    msg_id = raw_id if isinstance(raw_id, str) and 0 < len(raw_id) <= MAX_ID_LEN else None
    if obj.get("v") != PROTOCOL_VERSION:
        err = EngineError("PROTOCOL_MISMATCH", {"engine": PROTOCOL_VERSION, "got": obj.get("v")})
        err.msg_id = msg_id  # type: ignore[attr-defined]
        raise err
    if msg_id is None:
        raise EngineError("BAD_REQUEST", detail="missing or invalid id")
    cmd = obj.get("cmd")
    if not isinstance(cmd, str) or not cmd or len(cmd) > 64:
        err = EngineError("BAD_REQUEST", detail="missing or invalid cmd")
        err.msg_id = msg_id  # type: ignore[attr-defined]
        raise err
    args = obj.get("args")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        err = EngineError("BAD_REQUEST", detail="args must be an object")
        err.msg_id = msg_id  # type: ignore[attr-defined]
        raise err
    return {"id": msg_id, "cmd": cmd, "args": args}


def reply_ok(msg_id: str | None, data: Any) -> dict[str, Any]:
    return {"v": PROTOCOL_VERSION, "id": msg_id, "ok": True, "data": data if data is not None else {}}


def reply_err(msg_id: str | None, err: EngineError) -> dict[str, Any]:
    return {"v": PROTOCOL_VERSION, "id": msg_id, "ok": False, "error": err.to_dict()}


def event(name: str, data: dict[str, Any]) -> dict[str, Any]:
    return {"v": PROTOCOL_VERSION, "event": name, "data": data}


def encode(msg: dict[str, Any]) -> bytes:
    """Strict JSON (NaN/inf → null), compact, one line. Raises ValueError if > 1 MiB."""
    data = json.dumps(json_safe(msg), ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8") + b"\n"
    if len(data) > MAX_LINE_BYTES:
        raise ValueError(f"protocol line too long: {len(data)} bytes")
    return data


class Writer:
    """Thread-safe line writer on the private protocol fd (events come from worker threads)."""

    def __init__(self, fd: int) -> None:
        self._fd = fd
        self._lock = threading.Lock()
        self.closed = False

    def send(self, msg: dict[str, Any]) -> None:
        try:
            data = encode(msg)
        except ValueError:
            data = encode(reply_err(msg.get("id"), EngineError("INTERNAL", detail="reply too large")))
        with self._lock:
            if self.closed:
                return
            view = memoryview(data)
            while view:
                try:
                    n = os.write(self._fd, view)
                except (BrokenPipeError, OSError):
                    self.closed = True  # parent gone; stdin EOF handling stops the engine
                    return
                view = view[n:]


def read_line(stream, limit: int = MAX_LINE_BYTES) -> tuple[bytes | None, bool]:
    """Read one line of at most `limit` bytes. Returns (line, too_long). (None, False) = EOF.

    A longer line is consumed up to its newline and reported as too long, so one bad
    message never desynchronises the stream; its first HEAD_BYTES come back in place of the
    line (id_in_head finds the request id there).
    """
    line = stream.readline(limit + 1)
    if not line:
        return None, False
    if len(line) > limit or (len(line) == limit + 1 and not line.endswith(b"\n")):
        head = line[:HEAD_BYTES]
        while not line.endswith(b"\n"):
            line = stream.readline(65536)
            if not line:
                break
        return head, True
    return line.rstrip(b"\r\n"), False
