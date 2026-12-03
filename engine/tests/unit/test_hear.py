"""HEAR: YAMNet front end, streaming, loudness-log parsing, track choice, the stage end to end."""

from __future__ import annotations

import json

import numpy as np
import pytest

from clipforge_engine import yamnet
from clipforge_engine.stages import hear

TUNING = {"analysis_lufs": -35, "analysis_gain_max_db": 30}


# --- front end (no model needed) -------------------------------------------------------
def test_mel_matrix_matches_tf_layout():
    m = yamnet.mel_matrix()
    assert m.shape == (257, 64)
    assert not m[0].any()                      # DC row is zero (TF linear_to_mel_weight_matrix)
    assert (m.sum(axis=0) > 0).all()           # every band gets energy
    assert m.min() >= 0


def test_hann_is_periodic():
    w = yamnet.hann_periodic(400)
    assert w[0] == 0 and w.size == 400 and w[200] == pytest.approx(1.0)


@pytest.mark.parametrize("n", [0, 1000, 15600, 15601, 16000, 23280, 23281, 160000])
def test_pad_waveform_rule(n):
    out = yamnet.pad_waveform(np.ones(n, np.float32))
    assert out.size >= 15600 and (out.size - 15600) % 7680 == 0
    assert out.size - max(n, 15600) < 7680     # never more than one hop of padding


def test_stream_equals_whole_waveform():
    """Pushing PCM in odd chunks gives exactly the patches of the whole padded waveform."""
    rng = np.random.default_rng(7)
    pcm = rng.uniform(-0.5, 0.5, 16000 * 7 + 1234).astype(np.float32)
    want = yamnet.patches_from_logmel(yamnet.log_mel(yamnet.pad_waveform(pcm)))
    s = yamnet.Stream()
    got, i = [], 0
    for size in (1, 399, 160, 7000, 33333, 16000 * 3, 10 ** 9):
        got.append(s.push(pcm[i:i + size]))
        i += size
    got.append(s.finish())
    got = np.concatenate(got)
    assert got.shape == want.shape
    np.testing.assert_allclose(got, want, rtol=0, atol=1e-5)


def test_center_times():
    assert yamnet.Stream.center_time(0) == pytest.approx(0.4875)
    np.testing.assert_allclose(np.diff(yamnet.Stream.center_time(np.arange(4))), 0.48)


# --- loudness log + gain ----------------------------------------------------------------
def test_parse_momentary_lines():
    lines = [
        "[Parsed_ebur128_0 @ 0x55] t: 0.0999773  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS       LRA:   0.0 LU",
        "[Parsed_ebur128_0 @ 0x55] t: 0.499977   TARGET:-23 LUFS    M: -34.2 S:-120.7     I: -34.2 LUFS       LRA:   0.0 LU",
        "[Parsed_ebur128_0 @ 0x55] t: 0.599977   TARGET:-23 LUFS    M:  -inf S:  -inf     I: -70.0 LUFS       LRA:   0.0 LU",
        "[Parsed_ebur128_0 @ 0x55] t: 0.699977   TARGET:-23 LUFS    M:  -nan S:  -nan     I: -70.0 LUFS       LRA:   0.0 LU",
        "[Parsed_ebur128_0 @ 0x55] t: 0.799977   TARGET:-23 LUFS    M:  -5.5 S: -9.0     I: -20.0 LUFS       LRA:   1.0 LU",
        "[Parsed_ebur128_0 @ 0x55] Summary:",
        "  Integrated loudness:",
    ]
    t, m = hear.parse_momentary(lines)
    np.testing.assert_allclose(t, [0.0999773, 0.499977, 0.599977, 0.699977, 0.799977], rtol=1e-6)
    np.testing.assert_allclose(m, [-120.0, -34.2, -120.0, -120.0, -5.5], rtol=1e-6)
    assert t.dtype == np.float32 and m.dtype == np.float32


@pytest.mark.parametrize("lufs,gain", [(-35.6, 0.6), (-35.0, 0.0), (-20.0, -15.0), (-80.0, 30.0), (10.0, -30.0)])
def test_analysis_gain(lufs, gain):
    assert hear.analysis_gain_db(lufs, TUNING) == pytest.approx(gain)


# --- track choice -----------------------------------------------------------------------
def _t(i, role, lufs=-30.0):
    return {"index": i, "role": role, "lufs": lufs}


def test_pick_tracks_mix_only():           # VOD #1: one decode of the mix
    tr = [_t(0, "mix"), _t(1, "silent", -70), _t(2, "duplicate")]
    p, v = hear.pick_tracks(tr, None)
    assert p["index"] == 0 and v is p


def test_pick_tracks_mic_and_game():
    tr = [_t(0, "game"), _t(1, "mic")]
    p, v = hear.pick_tracks(tr, 1)
    assert (p["index"], v["index"]) == (0, 1)


def test_pick_tracks_user_mic_overrides_roles():
    tr = [_t(0, "mic"), _t(1, "game")]       # INGEST thought track 0 was the mic; the user picked 1
    p, v = hear.pick_tracks(tr, 1)
    assert (p["index"], v["index"]) == (0, 1)


def test_pick_tracks_user_mic_is_the_only_live_track():
    p, v = hear.pick_tracks([_t(0, "mix"), _t(1, "silent", -70)], 0)
    assert p["index"] == 0 and v is p


def test_pick_tracks_no_audio():
    assert hear.pick_tracks([_t(0, "silent", -70)], None) == (None, None)


# --- with the model ---------------------------------------------------------------------
@pytest.mark.models
def test_google_reference_cases(yamnet_dir):
    """Google's yamnet_test.py cases: silence / white noise / 440 Hz sine in the top classes."""
    m = yamnet.Model(yamnet_dir / "yamnet.onnx", yamnet_dir / "yamnet_class_map.csv")
    sr = yamnet.SAMPLE_RATE
    np.random.seed(51773)
    cases = {"Silence": np.zeros(3 * sr), "White noise": np.random.uniform(-1.0, 1.0, 3 * sr),
             "Sine wave": np.sin(2 * np.pi * 440 * np.arange(0, 3, 1 / sr))}
    for want, pcm in cases.items():
        mean = m.waveform_scores(pcm.astype(np.float32)).mean(axis=0)
        top10 = [m.class_names[i] for i in np.argsort(-mean)[:10]]
        assert want in top10, (want, top10)
    assert m.class_names[int(np.argmax(m.waveform_scores(np.zeros(3 * sr, np.float32)).mean(0)))] == "Silence"


@pytest.mark.models
def test_group_index_rejects_unknown_class(yamnet_dir):
    m = yamnet.Model(yamnet_dir / "yamnet.onnx", yamnet_dir / "yamnet_class_map.csv")
    with pytest.raises(ValueError):
        m.group_index({"laugh": ["Laughter", "Not a YAMNet class"]})


def _run_hear(core, vod_path, **job_kw):
    info = core.add_vod(str(vod_path), recording_check_s=0.0)
    job_id = core.create_job(info["vod_id"], formats=["16x9"], **job_kw)
    job = core.run_job(job_id, only=("ingest", "hear"))
    assert job["status"] == "done", job
    cache = core.paths.cache_for(core.get_vod(info["vod_id"])["fingerprint"])
    return info, hear.load(cache)


@pytest.mark.models
@pytest.mark.media
def test_hear_stage_on_vod1_like_file(core, hd2_like_vod, yamnet_dir, monkeypatch):
    monkeypatch.setenv("CLIPFORGE_YAMNET_DIR", str(yamnet_dir))
    info, (a, meta) = _run_hear(core, hd2_like_vod)
    assert info["mic_track"] is None
    (dec,) = meta["decodes"]                               # no mic → one decode of the mix
    assert dec["track"] == 0 and dec["role"] == "mix"
    mix = next(t for t in info["tracks"] if t["index"] == 0)
    assert dec["gain_db"] == pytest.approx(hear.analysis_gain_db(mix["lufs"], TUNING))
    n = a["t"].size
    assert n == 1 + (yamnet.pad_waveform(np.zeros(20 * 16000)).size - 15600) // 7680
    for g in ("laugh", "scream", "cheer", "explosion", "gunfire", "speech"):
        assert a[g].dtype == np.float16 and a[g].size == n
    np.testing.assert_allclose(np.diff(a["t"]), 0.48, atol=1e-4)
    assert abs(a["M"].size - 200) <= 2                     # 20 s at one M value per 100 ms
    assert a["M"].max() < -10 and np.isfinite(a["M"]).all()
    assert "M_mic" not in a


@pytest.mark.models
@pytest.mark.media
def test_hear_stage_decodes_mic_and_game_separately(core, hd2_like_vod, yamnet_dir, monkeypatch):
    """User picks track 2 as the mic: voice groups + M_mic from track 2, game groups + M from track 0."""
    monkeypatch.setenv("CLIPFORGE_YAMNET_DIR", str(yamnet_dir))
    info, (a, meta) = _run_hear(core, hd2_like_vod, mic_track=2)
    by_track = {d["track"]: d for d in meta["decodes"]}
    assert set(by_track) == {0, 2}
    assert by_track[2]["groups"] == list(hear.VOICE_GROUPS)
    assert by_track[0]["groups"] == list(hear.GAME_GROUPS)
    assert {"M", "tM", "M_mic", "tM_mic"} <= set(a)
    n = a["t"].size
    assert all(a[g].size == n for g in hear.VOICE_GROUPS + hear.GAME_GROUPS)


@pytest.mark.models
def test_speech_share_fn_on_tone(core, yamnet_dir, monkeypatch):
    monkeypatch.setenv("CLIPFORGE_YAMNET_DIR", str(yamnet_dir))
    fn = hear.speech_share_fn(core)
    tone = (0.05 * np.sin(2 * np.pi * 440 * np.arange(0, 5, 1 / 16000))).astype(np.float32)
    speech, game = fn([tone], [-30.0])
    assert speech == 0.0 and game == 0.0
    assert fn([tone], [-90.0]) == (0.0, 0.0)              # silent samples are skipped


def test_speech_share_fn_none_without_model(core, monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPFORGE_YAMNET_DIR", str(tmp_path / "nothing"))
    assert hear.speech_share_fn(core) is None


def test_missing_model_is_model_missing(core, monkeypatch, tmp_path):
    from clipforge_engine import models
    from clipforge_engine.errors import EngineError
    d = tmp_path / "yamnet"
    d.mkdir()
    (d / "manifest.json").write_text(json.dumps({"files": {"yamnet.onnx": {"sha256": "0" * 64, "size_bytes": 1}}}))
    monkeypatch.setenv("CLIPFORGE_YAMNET_DIR", str(d))
    with pytest.raises(EngineError) as e:
        models.load_yamnet(core.paths)
    assert e.value.code == "MODEL_MISSING"
