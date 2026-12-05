"""Engine errors → protocol error codes + message keys.

The engine never sends UI text (docs/02 §7). Every error carries a stable `code`,
a message `key` that the app looks up in app/src/content/strings.json, and `params`.
"""

from __future__ import annotations

from typing import Any

#: code → message key. The app owns the EN/AR text for every key.
ERROR_KEYS: dict[str, str] = {
    # docs/02 §7 table
    "VOD_STILL_RECORDING": "err.vod_still_recording",
    "VOD_UNREADABLE": "err.vod_unreadable",
    "GPU_BUSY": "err.gpu_busy",
    "DISK_LOW": "err.disk_low",
    "DRIVER_OLD": "err.driver_old",
    "MODEL_MISSING": "err.model_missing",
    "MODEL_DOWNLOAD": "err.model_download",
    "ENGINE_RESTARTED": "err.engine_restarted",
    # protocol + engine
    "BAD_JSON": "err.protocol",
    "BAD_REQUEST": "err.protocol",
    "LINE_TOO_LONG": "err.protocol",
    "PROTOCOL_MISMATCH": "err.protocol_mismatch",
    "HELLO_REQUIRED": "err.protocol",
    "UNKNOWN_COMMAND": "err.protocol",
    "NOT_IMPLEMENTED": "err.not_implemented",
    "BAD_ARGS": "err.bad_args",
    "NOT_FOUND": "err.not_found",
    "BUSY": "err.busy",
    "VOD_MISSING": "err.vod_missing",
    "PROFILE_INVALID": "err.profile_invalid",
    "FFMPEG_MISSING": "err.ffmpeg_missing",
    "FFMPEG_FAILED": "err.ffmpeg_failed",
    "DB_MIGRATION_FAILED": "err.db_migration_failed",
    "CANCELLED": "err.cancelled",
    "INTERNAL": "err.internal",
    # T3 montage export (docs/05 §8.8)
    "PLAN_INVALID": "err.plan_invalid",
    "TIMELINE_TOO_LONG": "err.timeline_too_long",
    "QC_FAILED": "err.qc_failed",
    "INTERRUPTED": "editor.export.interrupted",
    # T5 imports (docs/05 §9.2): params {reason: format | codec | empty}
    "ASSET_UNREADABLE": "err.asset_unreadable",
}


class EngineError(Exception):
    """An error the app can show: stable code + message key + params (no UI text)."""

    def __init__(self, code: str, params: dict[str, Any] | None = None, detail: str = "") -> None:
        self.code = code
        self.key = ERROR_KEYS.get(code, "err.internal")
        self.params = dict(params or {})
        self.detail = detail  # for logs only, never shown as UI text
        super().__init__(f"{code}: {detail}" if detail else code)

    def to_dict(self) -> dict[str, Any]:
        return {"code": self.code, "key": self.key, "params": self.params}


class Cancelled(Exception):
    """Raised inside a stage when the user cancelled the job."""
