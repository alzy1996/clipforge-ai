"""Pipeline stages (docs/02 §4). Each stage: `run(ctx: JobCtx) -> artifact name | None`.

A stage missing from STAGES is recorded as 'skipped' (built in a later step / phase).
"""

from __future__ import annotations

from typing import Callable

STAGES: dict[str, Callable] = {}


def _register() -> None:
    from . import hear, ingest, pick, preview, render, see, snap, words
    STAGES["ingest"] = ingest.run
    STAGES["hear"] = hear.run
    STAGES["see"] = see.run
    STAGES["pick"] = pick.run
    STAGES["words"] = words.run
    STAGES["snap"] = snap.run
    STAGES["preview"] = preview.run
    STAGES["render"] = render.run


_register()
