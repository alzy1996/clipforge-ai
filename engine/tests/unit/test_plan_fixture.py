"""The app's plan as the engine reads it (T5 lesson from T4, where the two plans drifted apart and every
export failed). app/src/editor/export/fixtures/plan_t5_audio.json is written by the app test
planAudio.t5.test.ts from a real VOD #1 project with sounds (MEDIA 1 under a transition, a detached sound,
a sped clip, a ramped one) through the export wire; here it must pass timeline.check_plan for VOD #1's
own job, clips and length. A plan or wire change on either side fails one of the two tests."""

from __future__ import annotations

import json
from pathlib import Path

from clipforge_engine import timeline
from clipforge_engine.core import load_catalog

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "app" / "src" / "editor" / "export" / "fixtures" / "plan_t5_audio.json"
SAMPLES = ROOT / "app" / "src" / "engine" / "fixtures" / "vod1_samples.json"


def test_app_plan_with_sounds_passes_check_plan():
    plan = json.loads(FIXTURE.read_text(encoding="utf-8"))
    samples = json.loads(SAMPLES.read_text(encoding="utf-8"))
    vod = samples["vods"][0]
    clip_ids = {c["id"] for c in samples["clips"]}
    kinds = set(timeline.kinds_by_id(load_catalog()))
    out = timeline.check_plan(plan, fmt="16x9", job_id=samples["job"]["id"], kinds=kinds, clip_ids=clip_ids,
                              vod_duration=vod["duration_s"], max_inputs=48)
    assert out is plan or out == plan
    # The sounds the fixture is meant to cover: the mixed sound, a varispeed one, a ramped one.
    audio = plan["audio"]
    assert len(audio) >= 4
    assert any(a.get("speed", 1) != 1 for a in audio)
    assert any(isinstance(a.get("src"), list) for a in audio)
    assert any(a["fadeOut"] > 0 and a["curve"] == "qsin" for a in audio)
