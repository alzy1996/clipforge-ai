"""T5 mixer (docs/05 §9.2 "Export", package C): music, SFX, item fades, the volume line and the duck mixed
sample-exact in 10 s blocks, against the app's own gains.

app/src/editor/export/fixtures/plan_t5_mix.json is written by the app test planMix.t5.test.ts: a VOD #1
project with music (fades, volume line, duck), two SFX, a file gone from disk, a transition and a clip at
speed 2, wired for the engine, plus audio.gainAt at sample-exact frames. Here that plan must pass
timeline.check_plan, and the mixer's per-sample gain must equal gainAt within ±0.05 dB.

Test music and SFX are generated here (numpy, fixed seeds): no third-party audio anywhere."""

from __future__ import annotations

import json
import math
import shutil
import wave
from pathlib import Path

import numpy as np
import pytest

from clipforge_engine import mixer, timeline
from clipforge_engine.core import load_catalog
from clipforge_engine.errors import EngineError
from clipforge_engine.procs import CancelToken

SR = mixer.SR
ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "app" / "src" / "editor" / "export" / "fixtures" / "plan_t5_mix.json"
SAMPLES = ROOT / "app" / "src" / "engine" / "fixtures" / "vod1_samples.json"
PROFILE = ROOT / "engine" / "profiles" / "generic.json"


def load() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def check(doc: dict) -> dict:
    samples = json.loads(SAMPLES.read_text(encoding="utf-8"))
    vod = samples["vods"][0]
    return timeline.check_plan(doc["plan"], fmt="16x9", job_id=samples["job"]["id"],
                               kinds=set(timeline.kinds_by_id(load_catalog())),
                               clip_ids={c["id"] for c in samples["clips"]}, vod_duration=vod["duration_s"],
                               max_inputs=48, assets=doc["assets"])


def const_decode(level: float):
    def decode(_index: int, _t0: float, dur: float) -> np.ndarray:
        return np.full((int(math.ceil(dur * SR)), 2), level, dtype=np.float32)
    return decode


def const_asset(level: float):
    def decode(_id: str, _t0: float, dur: float) -> np.ndarray:
        return np.full((int(math.ceil(dur * SR)), 2), level, dtype=np.float32)
    return decode


def rms_dbfs(x: np.ndarray) -> float:
    r = float(np.sqrt(np.mean(np.square(x.astype(np.float64))))) if len(x) else 0.0
    return -math.inf if r == 0 else 20 * math.log10(r)


# ------------------------------------------------------------------------------------- the contract

def test_app_plan_with_music_sfx_fades_line_and_duck_passes_check_plan():
    doc = load()
    assert check(doc) is doc["plan"]
    audio = doc["plan"]["audio"]
    origins = {a.get("origin") for a in audio}
    assert {"file", "sfx", None} <= origins
    assert any(a.get("env") for a in audio)
    assert not any(a["item"] == doc["ids"]["gone"] for a in audio)     # missing file: left out


def test_check_plan_refuses_bad_asset_sounds():
    doc = load()
    plan = doc["plan"]
    music = next(a for a in plan["audio"] if a.get("origin") == "file")
    for bad, why in (({"clip": "nope"}, "not an imported file or SFX"),
                     ({"speed": 2}, "an imported sound plays at speed 1"),
                     ({"origin": "cloud"}, "unknown"),
                     ({"srcIn": 119.0}, "outside the file"),
                     ({"env": [{"f": music["f0"] + 10, "db": 0}, {"f": music["f0"] + 5, "db": -3}]}, "not in order inside the sound"),
                     ({"env": [{"f": music["f0"], "db": -200}]}, "breakpoint")):
        a = {**music, **bad}
        with pytest.raises(EngineError) as e:
            check({**doc, "plan": {**plan, "audio": [a]}})
        assert e.value.code == "PLAN_INVALID" and e.value.params["why"] == why, bad


def test_mixer_gains_match_app_gain_at_within_0_05_db():
    doc = load()
    plan = doc["plan"]
    num, den = plan["rate"]["num"], plan["rate"]["den"]
    by_item: dict[str, list[tuple[float, float]]] = {}
    for g in doc["gains"]:
        by_item.setdefault(g["item"], []).append((g["f"], g["gain"]))
    checked = 0
    for a in plan["audio"]:
        out = mixer.mix({**plan, "audio": [a]}, [(0, 0.0)], const_decode(1.0), asset_decode=const_asset(1.0))
        for f, want in by_item[a["item"]]:
            i = round(f * SR * den / num)
            assert abs(i - f * SR * den / num) < 1e-9                 # a sample sits exactly on f
            got = float(out[i, 0])
            if mixer.is_varispeed(a):
                assert got == 0.0                                 # one mixed track: the voice is never sped up
                continue
            assert want > 0
            assert 20 * math.log10(got / want) == pytest.approx(0.0, abs=0.05), (a["item"], f, got, want)
            assert float(out[i, 1]) == got
            checked += 1
    assert checked >= 100


def test_mixed_sum_and_block_size_do_not_change_the_mix():
    plan = load()["plan"]
    tracks = [(0, 0.0)]
    whole = mixer.mix(plan, tracks, const_decode(0.25), asset_decode=const_asset(0.5))
    small = np.concatenate(list(mixer.mix_blocks(plan, tracks, const_decode(0.25), asset_decode=const_asset(0.5),
                                                  block=7777)))
    assert whole.shape == (mixer.sample_of(plan["frames"], 30, 1), 2)
    assert np.allclose(whole, small, atol=1e-6)
    # every span adds level × its own gain (spans sum)
    i = mixer.sample_of(200, 30, 1) + 735
    want = 0.0
    for a in plan["audio"]:
        if a["f0"] <= 200 < a["f1"] and not mixer.is_varispeed(a):
            want += (0.5 if a.get("origin") else 0.25) * mixer.gain_at(a, 200.5)
    assert float(whole[i, 0]) == pytest.approx(want, abs=1e-5)


def test_blocks_decode_only_what_they_need():
    calls: list = []

    def decode(index: int, t0: float, dur: float) -> np.ndarray:
        calls.append((index, t0, dur))
        return np.ones((int(math.ceil(dur * SR)), 2), dtype=np.float32)
    span = {"item": "i", "clip": "c", "f0": 0, "f1": 30 * 25, "srcIn": 100.0, "gain": 1.0, "fadeIn": 0, "fadeOut": 0,
            "curve": "cut"}
    plan = {"rate": {"num": 30, "den": 1}, "frames": 30 * 25, "audio": [span]}
    out = mixer.mix(plan, [(0, 0.0)], decode)
    # 25 s in 10 s blocks: three decodes, each ≤ 10 s + pre-roll + 0.05 s, starting where the block's sound starts
    assert len(calls) == 3 and all(c[2] <= mixer.BLOCK_S + mixer.PRE_ROLL_S + 0.06 for c in calls)
    assert [round(c[1] + mixer.PRE_ROLL_S, 6) for c in calls] == [100.0, 110.0, 120.0]
    assert float(out[SR * 10, 0]) == 1.0 and float(out[SR * 10 - 1, 0]) == 1.0


# ------------------------------------------------------------------- voice never sped up (§9 one rule)

def test_a_plan_at_speed_2_is_silent_on_that_span():
    doc = load()
    plan = doc["plan"]
    sped = next(a for a in plan["audio"] if a["item"] == doc["ids"]["c"])
    assert sped["speed"] == 2
    s0, s1 = mixer.sample_of(sped["f0"], 30, 1), mixer.sample_of(sped["f1"], 30, 1)
    rng = np.random.default_rng(7)
    voice = (0.3 * rng.standard_normal((SR * 3, 2))).astype(np.float32)

    def decode(index: int, _t0: float, dur: float) -> np.ndarray:
        n = int(math.ceil(dur * SR))
        if index == 2:
            return np.zeros((n, 2), dtype=np.float32)                 # game-only track: silent here
        return np.resize(voice, (n, 2))                               # the voice (or the mix)
    # VOD #1 (one mixed track) and a recording with a mic track (voice + game): both silent on the span
    for tracks in ([(0, 0.0)], [(1, 0.0), (2, -3.0)]):
        out = mixer.mix({**plan, "audio": [sped]}, tracks, decode)
        assert rms_dbfs(out[s0:s1]) < -80, tracks
    # the same span at speed 1 is loud (the test can tell)
    out = mixer.mix({**plan, "audio": [{**sped, "speed": 1}]}, [(0, 0.0)], decode)
    assert rms_dbfs(out[s0 + 1000:s1 - 1000]) > -20


# -------------------------------------------------------------------------- loudness QC (real ffmpeg)

def write_wav(path: Path, pcm: np.ndarray) -> None:
    x = np.clip(pcm, -1.0, 1.0)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((x * 32767).astype("<i2").tobytes())


def test_music_and_sfx_mix_reaches_minus_14_lufs_and_true_peak_at_most_minus_1(tmp_path: Path):
    if shutil.which("ffmpeg") is None:
        pytest.skip("no ffmpeg")
    doc = load()
    plan = doc["plan"]
    rng = np.random.default_rng(5)
    t = np.arange(SR * 40) / SR
    # a quiet "song": two sines + soft noise, beat every 0.5 s (made here, no licence)
    beat = 0.5 + 0.5 * (np.sin(2 * math.pi * 2 * t) > 0)
    song = (0.08 * np.sin(2 * math.pi * 220 * t) + 0.05 * np.sin(2 * math.pi * 330 * t)) * beat
    song = np.stack([song, song], axis=1) + 0.01 * rng.standard_normal((len(t), 2))
    sfx = 0.6 * np.exp(-np.arange(SR * 2) / (0.3 * SR))[:, None] * np.sin(2 * math.pi * 60 * np.arange(SR * 2) / SR)[:, None]
    paths = {}
    for aid in {a["clip"] for a in plan["audio"] if a.get("origin")}:
        p = tmp_path / f"{aid}.wav"
        write_wav(p, song if aid == "song" else np.repeat(sfx, 2, axis=1))
        paths[aid] = str(p)
    prof = json.loads(PROFILE.read_text(encoding="utf-8"))

    def find_audio(d):
        if isinstance(d, dict):
            if "target_lufs" in d:
                return d
            for v in d.values():
                r = find_audio(v)
                if r:
                    return r
        return None
    a = find_audio(prof)
    # no recording sound (tracks None): music + SFX alone
    res = mixer.make_audio(plan, "unused.mp4", None, a, tmp_path / "work", CancelToken(), assets=paths)
    assert not res["silent"] and res["samples"] == mixer.sample_of(plan["frames"], 30, 1)
    assert abs(res["i"] - a["target_lufs"]) <= a["aim_lu"], res
    assert res["tp"] <= a["tp_max_db"], res
    assert Path(res["path"]).is_file() and "lost" not in res
    # an id without a file plays silent and is reported
    res2 = mixer.make_audio(plan, "unused.mp4", None, a, tmp_path / "work2", CancelToken(),
                            assets={k: v for k, v in paths.items() if k != "boom_2"})
    assert res2["lost"] == ["boom_2"]
