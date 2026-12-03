"""Job runner: order, resume, dirty propagation, cancel, failures (docs/02 §3 Resume / Cancel)."""

import json

import pytest

from clipforge_engine import jobs
from clipforge_engine.errors import EngineError
from clipforge_engine.procs import CancelToken
from clipforge_engine.util import utc_now


@pytest.fixture()
def vod_job(core, tmp_path):
    vod_file = tmp_path / "game.mp4"
    vod_file.write_bytes(b"\0" * 1000)
    now = utc_now()
    core.store.run("INSERT INTO vods (id, fingerprint, path, size_bytes, duration_s, tracks_json, created_at, "
                   "updated_at) VALUES ('v_test','sha256:abc',?,1000,60,'[]',?,?)", (str(vod_file), now, now))
    return core.create_job("v_test", formats=["16x9"])


def fake_stages(calls, fail=None, crash=None, cancel_at=None):
    def make(name):
        def fn(ctx):
            calls.append(name)
            if name == cancel_at:
                ctx.token.cancel()
                ctx.token.check()
            if name == fail:
                raise EngineError("VOD_UNREADABLE", {"codec": "x"})
            if name == crash:
                raise RuntimeError("bug")
            (ctx.cache / f"{name}.out").write_text(name)
            ctx.progress(50)
            return f"{name}.out"
        return fn
    return {n: make(n) for n in jobs.STAGE_ORDER}


def run(core, job_id, stages, events):
    ctx = core.job_ctx(job_id, CancelToken(), lambda e, d: events.append((e, d)))
    jobs.run(ctx, stages=stages)
    return core.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))


def test_runs_all_stages_in_order_and_emits(core, vod_job):
    calls, events = [], []
    job = run(core, vod_job, fake_stages(calls), events)
    assert calls == list(jobs.STAGE_ORDER)
    assert job["status"] == "done" and job["finished_at"]
    names = [e for e, _ in events]
    assert names.count("job.stage_done") == len(jobs.STAGE_ORDER) and names[-1] == "job.done"
    pcts = [d["overall_pct"] for e, d in events if e == "job.progress"]
    assert pcts == sorted(pcts) and pcts[-1] == 100.0
    rows = core.store.all("SELECT stage, status FROM stage_runs WHERE job_id=?", (vod_job,))
    assert {r["stage"]: r["status"] for r in rows} == {s: "done" for s in jobs.STAGE_ORDER}


def test_resume_skips_done_stages_with_artifacts(core, vod_job):
    calls = []
    run(core, vod_job, fake_stages(calls, fail="pick"), [])
    assert calls == ["ingest", "hear", "see", "pick"]
    job = core.store.one("SELECT * FROM jobs WHERE id=?", (vod_job,))
    assert job["status"] == "failed" and job["error_code"] == "VOD_UNREADABLE"
    calls.clear()
    job = run(core, vod_job, fake_stages(calls), [])
    assert calls == ["pick", "words", "snap", "preview", "render"]
    assert job["status"] == "done"


def test_missing_artifact_reruns_that_stage_and_everything_after(core, vod_job):
    calls = []
    run(core, vod_job, fake_stages(calls), [])
    ctx = core.job_ctx(vod_job, CancelToken())
    (ctx.cache / "see.out").unlink()
    calls.clear()
    run(core, vod_job, fake_stages(calls), [])
    assert calls == ["see", "pick", "words", "snap", "preview", "render"]


def test_cancel_marks_stage_and_job(core, vod_job):
    calls, events = [], []
    job = run(core, vod_job, fake_stages(calls, cancel_at="hear"), events)
    assert job["status"] == "cancelled"
    st = core.store.one("SELECT status FROM stage_runs WHERE job_id=? AND stage='hear'", (vod_job,))
    assert st["status"] == "cancelled"
    assert events[-1][0] == "job.failed" and events[-1][1]["code"] == "CANCELLED"
    assert core.store.one("SELECT status FROM vods WHERE id='v_test'")["status"] == "interrupted"


def test_unexpected_crash_becomes_internal_failure(core, vod_job):
    events = []
    job = run(core, vod_job, fake_stages([], crash="see"), events)
    assert job["status"] == "failed" and job["error_code"] == "INTERNAL"
    assert events[-1][1]["params"] == {"stage": "see"}


def test_missing_stage_is_recorded_as_skipped(core, vod_job):
    stages = fake_stages([])
    del stages["words"]
    job = run(core, vod_job, stages, [])
    assert job["status"] == "done"
    assert core.store.one("SELECT status FROM stage_runs WHERE job_id=? AND stage='words'",
                          (vod_job,))["status"] == "skipped"


def test_running_job_found_at_start_becomes_interrupted(paths, vod_job, core):
    core.store.run("UPDATE jobs SET status='running' WHERE id=?", (vod_job,))
    core.shutdown()
    from clipforge_engine.core import Core
    c2 = Core(paths)
    assert c2.store.one("SELECT status FROM jobs WHERE id=?", (vod_job,))["status"] == "interrupted"
    c2.shutdown()


def test_create_job_validates_args(core, vod_job):
    for kw in ({"mode": "bogus"}, {"formats": ["4x3"]}, {"formats": []}, {"caption_lang": "fr"}):
        with pytest.raises(EngineError) as e:
            core.create_job("v_test", **kw)
        assert e.value.code == "BAD_ARGS"
    with pytest.raises(EngineError) as e:
        core.create_job("v_test", game_id="nope")
    assert e.value.code == "NOT_FOUND"
    job = core.job_status(vod_job)
    assert job["formats"] == ["16x9"] and job["profile_id"] == "generic"
    assert json.loads(core.store.one("SELECT formats_json FROM jobs WHERE id=?", (vod_job,))["formats_json"]) == ["16x9"]
