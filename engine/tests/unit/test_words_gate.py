"""WORDS gate (docs/02 §4.5): which Whisper segments become caption words. Cases are the real VOD #1 lines."""

from __future__ import annotations

import copy

import pytest

from clipforge_engine.paths import DEFAULT_PROFILES_DIR
from clipforge_engine.profiles import Registry, validate
from clipforge_engine.stages import words as WD

GATE = Registry(DEFAULT_PROFILES_DIR).get("generic").tuning["words"]["gate"]


def seg(text: str, probs: list[float], t0: float = 0.0) -> dict:
    toks = text.split()
    assert len(toks) == len(probs)
    return {"t0": t0, "t1": t0 + len(toks) * 0.4,
            "words": [(t0 + 0.4 * i, t0 + 0.4 * i + 0.3, " " + w, p) for i, (w, p) in enumerate(zip(toks, probs))]}


def test_a_confident_real_line_is_kept():
    s = seg("على طول على طول انضارب على طول", [0.08, 0.96, 0.37, 0.99, 0.73, 0.82, 0.99])   # mean 0.706
    kept, rej = WD.gate([s], GATE)
    assert kept == [s] and rej == []


def test_known_hallucinations_are_blocked_even_when_confident():
    lines = [seg("ترجمة نانسي قنقر", [0.72, 0.72, 0.72]),                 # VOD #1 clip 9, mean 0.72
             seg("المترجم للقناة", [0.6, 0.62]),                          # clip 10, mean 0.61
             seg("المترجمات المترجمات", [0.58, 0.75]),
             seg("Thanks for watching!", [0.9, 0.9, 0.9])]
    kept, rej = WD.gate(lines, GATE)
    assert kept == [] and [r["why"] for r in rej] == ["blocklist"] * 4


def test_blocklist_matching_ignores_marks_and_letter_variants():
    assert WD.norm_text("شكراً للمشاهدة") == WD.norm_text("شكرا للمشاهده")
    assert WD.norm_text("إستغراض") == WD.norm_text("استغراض")
    assert WD.norm_text("  THANKS   for Watching ") == "thanks for watching"
    kept, rej = WD.gate([seg("شكراً للمشاهدة", [0.9, 0.9])], GATE)
    assert rej[0]["why"] == "blocklist"


def test_repetition_loops_are_dropped():
    kept, rej = WD.gate([seg("حسنا حسنا حسنا حسنا", [0.9, 0.9, 0.9, 0.9]),
                         seg("تباك هل تباك تباك تباك", [0.8, 0.8, 0.8, 0.8, 0.8])], GATE)
    assert kept == [] and [r["why"] for r in rej] == ["repeat", "repeat"]


def test_a_sentence_coming_back_in_3_segments_is_a_decode_loop():
    """VOD #1 clip 4: the same line 3× (0.38 / 0.56 / ≥ 0.6) where other decodes said "تباً!" / "مرحباً"."""
    loop = [seg("يجب أن تأتي معي", [p] * 4, t0) for p, t0 in ((0.38, 0.0), (0.56, 5.0), (0.9, 10.0))]
    kept, rej = WD.gate(loop, GATE)
    assert kept == [] and [r["why"] for r in rej] == ["repeat_text"] * 3
    kept, rej = WD.gate(loop[1:], GATE)                    # twice is allowed (people do repeat a line)
    assert kept == [loop[2]] and [r["why"] for r in rej] == ["low_prob"]
    kept, rej = WD.gate([seg("ما هذا؟", [0.9, 0.9]), seg("ما هذا", [0.9, 0.9]), seg("ما  هذا!", [0.9, 0.9])], GATE)
    assert kept == [] and {r["why"] for r in rej} == {"repeat_text"}   # punctuation and spaces don't hide it


def test_low_probability_lines_are_dropped_with_their_mean():
    kept, rej = WD.gate([seg("والله كله بلي فراسه", [0.49, 0.54, 0.25, 0.68])], GATE)
    assert kept == [] and rej[0]["why"] == "low_prob" and rej[0]["prob"] == pytest.approx(0.49, abs=0.001)


def test_empty_segments_are_ignored():
    assert WD.gate([{"t0": 0, "t1": 1, "words": [(0, 1, " ", 0.9)]}], GATE) == ([], [])


def test_profile_validation_catches_a_broken_gate():
    prof = Registry(DEFAULT_PROFILES_DIR).get("generic")
    raw = copy.deepcopy(prof.data)
    raw["tuning"]["words"]["gate"]["seg_prob_min"] = 6
    raw["tuning"]["words"]["gate"]["blocklist"] = ["ok", ""]
    errs = validate(raw)
    assert any("seg_prob_min and repeat_share" in e for e in errs)
    assert any("blocklist" in e for e in errs)
