import copy
import json
from pathlib import Path

import pytest

from clipforge_engine import profiles
from clipforge_engine.errors import EngineError
from clipforge_engine.paths import DEFAULT_PROFILES_DIR


@pytest.fixture(scope="module")
def reg():
    return profiles.Registry(DEFAULT_PROFILES_DIR)


def test_shipped_profiles_load_and_validate(reg):
    assert {"generic", "helldivers2"} <= set(reg.ids())


def test_helldivers2_extends_generic(reg):
    hd2 = reg.get("helldivers2")
    gen = reg.get("generic")
    assert hd2["extends"] == "generic"
    # tuning is inherited; HD2 only adds its measured per-ROI text thresholds (docs/02 §20)
    assert {k: v for k, v in hd2.tuning.items() if k != "ocr"} == {k: v for k, v in gen.tuning.items() if k != "ocr"}
    assert hd2.tuning["ocr"] == {**gen.tuning["ocr"], "text_on": hd2.tuning["ocr"]["text_on"]}
    assert set(hd2.tuning["ocr"]["text_on"]) <= set(hd2["rois"])
    assert hd2["weights"]["funny"] == gen["weights"]["funny"]
    assert hd2["weights"]["skill"] == {"kills": 0.0, "event": 0.35, "action": 0.25, "loud": 0.2, "motion": 0.2}
    # objects merge key by key: caption_y keeps generic's other layouts, overrides 916_A only
    assert hd2["vertical"]["caption_y"] == {**gen["vertical"]["caption_y"], "916_A": 0.25}
    assert hd2["status"] == "draft" and hd2.version == 1           # v1: ROIs + events measured on VOD #1


def test_deep_merge_rules():
    base = {"a": {"x": 1, "y": [1, 2]}, "b": 1}
    over = {"a": {"y": [3]}, "c": 2}
    m = profiles.deep_merge(base, over)
    assert m == {"a": {"x": 1, "y": [3]}, "b": 1, "c": 2}   # arrays replace, objects merge
    assert base["a"]["y"] == [1, 2]                         # inputs untouched


def test_candidate_events_are_weight_zero(reg):
    """Candidates are seen on footage (verified) but not anchors until Sam's labels say they make clips."""
    ev = {e["id"]: e for e in reg.get("helldivers2")["events"]}
    for eid in ("respawn_drop", "dropped_item", "shuttle_landing"):
        assert ev[eid]["weight"] == 0.0 and ev[eid]["verified"] is True
    assert {e["id"] for e in reg.get("helldivers2")["events"] if e["weight"] > 0} == \
        {"bot_drop", "mission_end", "rare_sample", "player_down", "teammate_down"}


def test_every_hd2_roi_is_measured(reg):
    hd2 = reg.get("helldivers2")
    assert all(r is not None for r in hd2["rois"].values())
    assert [e["id"] for e in hd2.active_events()] == [e["id"] for e in hd2["events"]]


def _valid(reg):
    return copy.deepcopy(reg.get("helldivers2").data)


@pytest.mark.parametrize("mutate,needle", [
    (lambda p: p["weights"]["skill"].__setitem__("event", 0.5), "must sum to 1.0"),
    (lambda p: p["weights"]["funny"].__setitem__("kills", 0.0), "unknown signals"),
    (lambda p: p["events"][0].__setitem__("roi", "nowhere"), "not defined in rois"),
    (lambda p: p["events"][0].__setitem__("pattern", "(unclosed"), "not a valid regex"),
    (lambda p: p["events"].append(copy.deepcopy(p["events"][0])), "duplicate id"),
    (lambda p: p["rois"].__setitem__("banner_top", [0.9, 0.1, 0.2, 0.1]), "inside the frame"),
    (lambda p: p["tuning"]["snap"].pop("out_search_s"), "tuning.snap.out_search_s"),
    (lambda p: p["audio_groups"].pop("laugh"), "audio_groups"),
    (lambda p: p["pick"]["window"].__setitem__("mark", [25]), "pick.window.mark"),
    (lambda p: p["vertical"].__setitem__("crop_x", 1.5), "crop_x"),
    (lambda p: p["tuning"]["ocr"]["text_on"].__setitem__("banner_top", 1.5), "tuning.ocr.text_on"),
    (lambda p: p["tuning"]["ocr"]["text_on"].__setitem__("nowhere", 0.02), "unknown ROIs"),
    (lambda p: p["tuning"]["signals"].pop("base_step_s"), "tuning.signals.base_step_s"),
    (lambda p: p["pick"].__setitem__("both_funny_share", 1.5), "pick.both_funny_share"),
])
def test_validation_catches_mistakes(reg, mutate, needle):
    p = _valid(reg)
    assert profiles.validate(p) == []
    mutate(p)
    assert any(needle in e for e in profiles.validate(p)), profiles.validate(p)


def _write(folder: Path, d: dict):
    (folder / f"{d['id']}.json").write_text(json.dumps(d))


def test_extends_cycle_is_rejected(tmp_path, reg):
    gen = copy.deepcopy(reg.get("generic").data)
    _write(tmp_path, gen)
    _write(tmp_path, {"id": "a", "extends": "b", "schema": profiles.SCHEMA})
    _write(tmp_path, {"id": "b", "extends": "a", "schema": profiles.SCHEMA})
    with pytest.raises(EngineError) as e:
        profiles.Registry(tmp_path)
    assert e.value.code == "PROFILE_INVALID"


def test_file_name_must_equal_id(tmp_path, reg):
    gen = copy.deepcopy(reg.get("generic").data)
    (tmp_path / "generic.json").write_text(json.dumps(gen))
    (tmp_path / "other.json").write_text(json.dumps({**gen, "id": "different"}))
    with pytest.raises(EngineError):
        profiles.Registry(tmp_path)


@pytest.mark.parametrize("path,expect", [
    ("D:/Captures/HELLDIVERS 2_04-12-2024_8-56-29-913.mp4", ("helldivers2", "filename")),
    ("D:/Captures/helldivers ii clutch.mkv", ("helldivers2", "filename")),
    ("D:/Videos/Helldivers 2/2024-12-04 20-56-29.mp4", ("helldivers2", "folder")),
    ("D:/Videos/Other Game/match.mp4", (None, None)),
])
def test_game_from_file_name_then_folder(reg, path, expect):
    m = reg.match(path)
    assert (m["id"], m["source"]) == expect
    assert m["confidence"] == (1.0 if expect[0] else 0.0)


def test_active_events_need_a_measured_roi(reg):
    hd2 = reg.get("helldivers2")
    active = {e["id"] for e in hd2.active_events()}
    for e in hd2["events"]:
        assert (e["id"] in active) == (hd2["rois"][e["roi"]] is not None)
