"""WORDS (docs/02 §4.5): the words of each ranked clip, in VOD time, from faster-whisper large-v3-turbo.

- Range per clip: [in − pad_s[0], out + pad_s[1]] around PICK's span (and the user's trim), so
  every move SNAP can make still has words.
- Skip: when YAMNet hears speech in < `speech_skip` of the range's hops, the clip is not
  transcribed and its captions are off.
- Language: the job's setting (en / ar), or auto = detected ONCE on the earliest clip with
  speech (argmax over the caption languages), then locked in the job options.
- VAD: Silero speech parts of every range (fine settings, `tuning.words.vad`) go into
  words_<job>.json — SNAP's silences are built from them.
- Words the user edited or hid are kept: that clip is not transcribed again.
- Gate (`tuning.words.gate`): a Whisper segment becomes caption words only when it is not a known
  hallucination (blocklist), its text does not come back in ≥ repeat_segments segments of the same clip
  (a decode loop: "يجب أن تأتي معي" ×3 on VOD #1, where other decodes of the same audio said "تباً!" and
  "مرحباً"), it is not a repetition loop inside itself, and its mean word probability is ≥ seg_prob_min.
  Measured on VOD #1 (game mix, no mic): garbage 0.12–0.47, "المترجم…" hallucinations 0.49, the best
  real lines 0.63–0.81. Rejected segments stay in words_<job>.json with the reason (never silently
  lost). A clip with fewer than min_words kept words gets captions off.
"""

from __future__ import annotations

import json
import re
import time
import unicodedata
from collections import Counter
from typing import Any

import numpy as np

from .. import hardware, log, media, models
from ..util import atomic_write_json, utc_now
from . import common, hear

_log = log.get("words")
LANGS = ("en", "ar")
RATE = 16000


class Whisper:
    """faster-whisper behind a tiny interface (tests use a fake with the same two methods)."""

    def __init__(self, paths) -> None:
        self.model = models.load_whisper(paths)
        self.device, self.compute, self.beam = models.whisper_device(paths)

    def detect(self, audio: np.ndarray) -> dict[str, float]:
        try:
            _, _, probs = self.model.detect_language(audio=audio, vad_filter=True)
        except ValueError:  # VAD found no speech at all → nothing to detect on
            return {}
        return {k: float(v) for k, v in probs}

    def transcribe(self, audio: np.ndarray, lang: str) -> list[dict[str, Any]]:
        segs, _ = self.model.transcribe(audio, language=lang, task="transcribe", beam_size=self.beam,
                                        word_timestamps=True, vad_filter=True, condition_on_previous_text=False)
        return [{"t0": float(s.start), "t1": float(s.end),
                 "words": [(float(w.start), float(w.end), w.word, float(w.probability)) for w in (s.words or [])]}
                for s in segs]

    def describe(self) -> dict[str, Any]:
        return {"model": models.WHISPER["name"], "revision": models.WHISPER["revision"], "device": self.device,
                "compute_type": self.compute, "beam": self.beam}


def vram_gate(ctx, need_mb: int, poll_s: float = 5.0, gpus_fn=None) -> None:
    """GPU_BUSY pause (docs/02 §6): while the GPU has less free VRAM than Whisper needs (+ headroom),
    send `job.paused` every poll (a game is probably still running) and wait; cancel stays live.
    When room appears the job goes on and the next `job.progress` clears the pause in the app."""
    gpus_fn = gpus_fn or hardware.nvidia_gpus
    paused = False
    while True:
        gpus = gpus_fn()
        if not gpus:
            return  # nothing to measure → let the load decide
        gpu = max(gpus, key=lambda g: g.get("vram_mb", 0))
        if hardware.gpu_has_room(gpu, need_mb):
            if paused:
                _log.info("job %s: VRAM free again (%d MB), going on", ctx.job_id, gpu.get("free_mb", 0))
                ctx.progress(0, force=True)
            return
        if not paused:
            _log.warning("job %s paused: %d MB free VRAM, Whisper needs %d + %d MB", ctx.job_id,
                         gpu.get("free_mb", 0), need_mb, hardware.VRAM_HEADROOM_MB)
        paused = True
        ctx.emit("job.paused", {"job_id": ctx.job_id, "stage": ctx.stage, "key": "err.gpu_busy",
                                "params": {"need_gb": round((need_mb + hardware.VRAM_HEADROOM_MB) / 1024, 1),
                                           "free_gb": round(gpu.get("free_mb", 0) / 1024, 1)}})
        ctx.token.sleep(poll_s)


def make_transcriber(ctx):
    if not models.whisper_loaded(ctx.paths) and models.whisper_device(ctx.paths)[0] == "cuda":
        vram_gate(ctx, models.WHISPER_VRAM_MB)
    return Whisper(ctx.paths)


def clip_range(row: dict[str, Any], pad: list[float], duration: float) -> tuple[float, float]:
    t0, t1 = common.pick_span(row)
    u = common.user_span(row)
    if u:
        t0, t1 = min(t0, u[0]), max(t1, u[1])
    return round(max(0.0, t0 - pad[0]), 3), round(min(duration, t1 + pad[1]), 3)


def speech_share(t: np.ndarray, speech: np.ndarray, a: float, b: float, hop_min: float) -> float:
    """Share of YAMNet hops in [a, b] whose speech score is ≥ hop_min (0 when HEAR has no speech)."""
    if t.size == 0 or speech.size != t.size:
        return 0.0
    m = (t >= a) & (t <= b)
    return float((speech[m].astype(np.float64) >= hop_min).mean()) if m.any() else 0.0


def vad_parts(audio: np.ndarray, knobs: dict[str, Any]) -> list[tuple[float, float]]:
    """Silero speech parts (seconds, relative) with fine settings: short pauses stay visible."""
    if audio.size < RATE // 10:
        return []
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    opts = VadOptions(threshold=knobs["threshold"], min_silence_duration_ms=knobs["min_silence_ms"],
                      speech_pad_ms=knobs["pad_ms"])
    return [(round(p["start"] / RATE, 3), round(p["end"] / RATE, 3)) for p in get_speech_timestamps(audio, opts)]


def flatten(segs: list[dict[str, Any]], offset: float, a: float, b: float) -> tuple[list[dict[str, Any]],
                                                                                    list[list[float]]]:
    """Words in VOD time (clamped to the range, empty text dropped) + segments [t0, t1, first_i, last_i]."""
    words: list[dict[str, Any]] = []
    out_segs: list[list[float]] = []
    for s in segs:
        first = len(words)
        for w0, w1, text, prob in s["words"]:
            txt = text.strip()
            if not txt:
                continue
            t0 = min(max(a, offset + w0), b)
            t1 = min(max(t0, offset + w1), b)
            words.append({"t0": round(t0, 3), "t1": round(t1, 3), "text": txt, "prob": round(prob, 3)})
        if len(words) > first:
            out_segs.append([words[first]["t0"], words[-1]["t1"], first, len(words) - 1])
    return words, out_segs


_AR_MARKS = re.compile("[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]")  # tashkeel + tatweel
_AR_FOLD = str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ى": "ي", "ة": "ه"})
_NOT_WORD = re.compile(r"[^\w]+")


def norm_text(text: str) -> str:
    """Compare form: NFKC, casefold, Arabic marks / tatweel removed, alef / yaa / taa-marbuta folded,
    spaces collapsed. Blocklist entries and Whisper text are both compared in this form."""
    t = _AR_MARKS.sub("", unicodedata.normalize("NFKC", text).casefold()).translate(_AR_FOLD)
    return " ".join(t.split())


def gate(segs: list[dict[str, Any]], knobs: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split one clip's Whisper segments into (kept, rejected). rejected: [{t0, t1, text, prob, why}] in
    segment time; why = blocklist | repeat_text | repeat | low_prob (checked in that order)."""
    block = [b for b in (norm_text(x) for x in knobs["blocklist"]) if b]
    kept: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    items = []
    for sg in segs:
        ws = [w for w in sg["words"] if w[2].strip()]
        if ws:
            text = " ".join(w[2].strip() for w in ws)
            items.append((sg, ws, text, _NOT_WORD.sub(" ", norm_text(text)).strip()))
    seen = Counter(key for *_, key in items if key)
    for sg, ws, text, key in items:
        prob = float(np.mean([w[3] for w in ws]))
        flat = norm_text(text)
        toks = [t for t in (_NOT_WORD.sub("", norm_text(w[2])) for w in ws) if t]
        why = None
        if any(b in flat for b in block):
            why = "blocklist"
        elif key and seen[key] >= knobs["repeat_segments"]:
            why = "repeat_text"
        elif len(toks) >= knobs["repeat_min_words"] and \
                Counter(toks).most_common(1)[0][1] / len(toks) >= knobs["repeat_share"]:
            why = "repeat"
        elif prob < knobs["seg_prob_min"]:
            why = "low_prob"
        if why:
            rejected.append({"t0": float(sg["t0"]), "t1": float(sg["t1"]), "text": text, "prob": round(prob, 3),
                             "why": why})
        else:
            kept.append(sg)
    return kept, rejected


def has_user_words(store, clip_id: str) -> bool:
    return bool(store.one("SELECT 1 AS x FROM words WHERE clip_id=? AND (user_text IS NOT NULL OR hidden=1) LIMIT 1",
                          (clip_id,)))


def run(ctx) -> str:
    name = f"words_{ctx.job_id}.json"
    tun = ctx.profile.tuning["words"]
    duration = float(ctx.vod["duration_s"])
    rows = common.ranked_clips(ctx)
    track = common.voice_track(ctx)
    ha, _ = hear.load(ctx.cache) if (ctx.cache / "hear.npz").exists() else ({}, {})
    t = np.asarray(ha.get("t", np.zeros(0)), np.float64)
    sp = np.asarray(ha.get("speech", np.zeros(0)), np.float32)
    body: dict[str, Any] = {"lang": None, "lang_source": None, "lang_probs": {}, "asr": None,
                            "track": track["index"] if track else None, "clips": {}}
    if track is None or not rows:
        atomic_write_json(ctx.cache / name, body)
        return name

    plan = []
    for r in rows:
        a, b = clip_range(r, tun["pad_s"], duration)
        plan.append({"row": r, "a": a, "b": b, "share": speech_share(t, sp, a, b, tun["speech_hop_min"]),
                     "user": has_user_words(ctx.store, r["id"])})
    todo = [p for p in plan if p["share"] >= tun["speech_skip"] and not p["user"]]
    asr = make_transcriber(ctx) if todo else None
    if asr is not None:
        body["asr"] = asr.describe()
    audio_cache: dict[str, np.ndarray] = {}

    def audio_of(p: dict[str, Any]) -> np.ndarray:
        cid = p["row"]["id"]
        if cid not in audio_cache:
            audio_cache.clear()  # one clip in memory at a time
            audio_cache[cid] = media.decode_audio(ctx.vod["path"], ctx.token, track["index"], p["a"], p["b"] - p["a"],
                                                  rate=RATE)
        return audio_cache[cid]

    lang = ctx.job["caption_lang"] if ctx.job["caption_lang"] in LANGS else ctx.options.get("caption_lang_locked")
    body["lang_source"] = "setting" if ctx.job["caption_lang"] in LANGS else ("locked" if lang else None)
    if lang is None and todo:
        first = min(todo, key=lambda p: p["a"])
        probs = asr.detect(audio_of(first))
        lang = max(LANGS, key=lambda k: probs.get(k, 0.0))
        body["lang_source"] = "detected"
        body["lang_probs"] = {k: round(probs.get(k, 0.0), 4) for k in LANGS}
        body["lang_detected_on"] = first["row"]["id"]
        opts = {**ctx.options, "caption_lang_locked": lang}
        ctx.store.run("UPDATE jobs SET options_json=? WHERE id=?", (json.dumps(opts), ctx.job_id))
        ctx.options.update(opts)
    body["lang"] = lang

    t_asr = 0.0
    for k, p in enumerate(plan):
        r, a, b = p["row"], p["a"], p["b"]
        audio = audio_of(p)
        entry: dict[str, Any] = {"rank": r["rank"], "range": [a, b], "speech_share": round(p["share"], 4),
                                 "vad": [[round(a + s, 3), round(a + e, 3)] for s, e in vad_parts(audio, tun["vad"])],
                                 "skipped": p["share"] < tun["speech_skip"], "user_words": p["user"]}
        if p["user"]:
            entry["segments"] = []
        elif entry["skipped"]:
            ctx.store.run("DELETE FROM words WHERE clip_id=?", (r["id"],))
            entry["segments"] = []
        else:
            t0 = time.monotonic()
            raw = asr.transcribe(audio, lang)
            dt = time.monotonic() - t0
            kept, rejected = gate(raw, tun["gate"])
            words, segs = flatten(kept, a, a, b)
            t_asr += dt
            with ctx.store.tx() as c:
                c.execute("DELETE FROM words WHERE clip_id=?", (r["id"],))
                c.executemany("INSERT INTO words (clip_id, i, t0_s, t1_s, text, prob) VALUES (?,?,?,?,?,?)",
                              [(r["id"], i, w["t0"], w["t1"], w["text"], w["prob"]) for i, w in enumerate(words)])
            entry.update({"segments": segs, "n_words": len(words), "asr_s": round(dt, 2),
                          "rtf": round(dt / max(1e-6, b - a), 3),
                          "rejected": [{**x, "t0": round(a + x["t0"], 3), "t1": round(a + x["t1"], 3)}
                                       for x in rejected]})
        if p["user"]:  # what the user set stays: their words and their captions switch
            ctx.store.run("UPDATE clips SET caption_lang=COALESCE(caption_lang, ?) WHERE id=?", (lang, r["id"]))
        else:
            n_words = ctx.store.one("SELECT COUNT(*) AS n FROM words WHERE clip_id=? AND hidden=0",
                                    (r["id"],))["n"]
            entry["captions_on"] = int(n_words >= tun["gate"]["min_words"])
            ctx.store.run("UPDATE clips SET captions_on=?, caption_lang=?, updated_at=? WHERE id=?",
                          (entry["captions_on"], lang, utc_now(), r["id"]))
        body["clips"][r["id"]] = entry
        ctx.progress(100.0 * (k + 1) / len(plan))
    body["asr_total_s"] = round(t_asr, 2)
    atomic_write_json(ctx.cache / name, body)
    n_on = sum(1 for e in body["clips"].values() if e.get("captions_on"))
    n_rej = sum(len(e.get("rejected", [])) for e in body["clips"].values())
    _log.info("WORDS: %d clips, %d transcribed, lang %s (%s), ASR %.1f s, captions on %d, %d segments gated out",
              len(plan), len(todo), lang, body["lang_source"], t_asr, n_on, n_rej)
    return name


def load(cache_dir, job_id: str) -> dict[str, Any]:
    p = cache_dir / f"words_{job_id}.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {"clips": {}}
