"""Burned-in captions (docs/02 §12, docs/03 §14): one .ass file per clip and format, drawn by libass.

- Size: the spec's sizes are VISIBLE sizes (EN: cap height of "H", AR: height of alif "ا"). libass
  scales each font by its own metrics, so every font's factors are measured on frames that libass
  rendered (`calibrate`, stored in profile `tuning.captions.fonts`): visible px per \\fs unit and
  em px per \\fs unit.
- Lines: 1–3 words, wrapped by MEASURED width — HarfBuzz shapes the text (Arabic joining included)
  at the em size libass will use, plus the outline on both sides.
- Colours: the current word is highlight yellow, the rest white, black outline, no shadow.
  EN can be UPPERCASE; Arabic never: no case change, no letter-spacing, right-to-left.
- Burn-in filter: `ass=<file>:fontsdir=fonts:shaping=complex` (HarfBuzz). NOT `subtitles=`: in
  ffmpeg 6.1 it shapes "simple" (Unicode presentation forms) and Cairo has no isolated-form
  glyphs (U+FE8D alif, U+FEDD lam, U+FE83 …) → those letters became empty boxes (measured, P2).
- Arabic is only burned in when `verify_arabic` proved on a libass frame that an isolated alif is a
  solid stroke (not a box), words are joined and run right-to-left; otherwise RENDER writes an
  .srt beside the clip instead.
"""

from __future__ import annotations

import functools
import re
import shutil
import subprocess
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

import numpy as np

from . import media
from .procs import CancelToken

ARABIC = re.compile(r"[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]")


# --- small helpers -------------------------------------------------------------------------------
def ass_color(hex_rgb: str) -> str:
    """'#FFD60A' → '&H000AD6FF' (ASS = alpha, blue, green, red)."""
    h = hex_rgb.lstrip("#")
    r, g, b = h[0:2], h[2:4], h[4:6]
    return f"&H00{b}{g}{r}".upper()


def ass_time(t: float) -> str:
    cs = max(0, int(round(t * 100)))
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    s, c = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{c:02d}"


def srt_time(t: float) -> str:
    ms = max(0, int(round(t * 1000)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def is_arabic(text: str) -> bool:
    return bool(ARABIC.search(text))


def clean_word(text: str, lang: str, cfg: dict[str, Any]) -> str:
    """Strip edge punctuation listed in the profile; UPPERCASE for EN when on. Never changes Arabic case."""
    t = unicodedata.normalize("NFC", text.strip())
    t = t.strip(cfg["strip_chars"])
    if lang == "en" and cfg["uppercase_en"]:
        t = t.upper()
    return t


def escape_ass(text: str) -> str:
    return text.replace("\\", "\\\\").replace("{", "(").replace("}", ")").replace("\n", " ")


# --- shaping (HarfBuzz) ----------------------------------------------------------------------------
class Shaper:
    """Shaped advance width of a text run in one font (HarfBuzz; Arabic joining included)."""

    def __init__(self, font_path: Path) -> None:
        import uharfbuzz as hb
        self._hb = hb
        self.face = hb.Face(hb.Blob.from_file_path(str(font_path)))
        self.font = hb.Font(self.face)
        self.upem = self.face.upem

    def _shape(self, text: str):
        hb = self._hb
        buf = hb.Buffer()
        buf.add_str(text)
        buf.guess_segment_properties()
        hb.shape(self.font, buf, {})
        return buf

    def width_em(self, text: str) -> float:
        """Advance width of the shaped run (what libass lays out)."""
        return sum(p.x_advance for p in self._shape(text).glyph_positions) / self.upem

    def ink_em(self, text: str) -> tuple[float, float]:
        """(ink width, ink height) of the shaped run, in em — glyph outlines, not advances."""
        buf = self._shape(text)
        x = 0
        xs, ys = [], []
        for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
            e = self.font.get_glyph_extents(info.codepoint)
            if e.width:
                x0 = x + pos.x_offset + e.x_bearing
                y0 = pos.y_offset + e.y_bearing
                xs += [x0, x0 + e.width]
                ys += [y0, y0 + e.height]
            x += pos.x_advance
        if not xs:
            return 0.0, 0.0
        return (max(xs) - min(xs)) / self.upem, (max(ys) - min(ys)) / self.upem

    def glyph_height_em(self, ch: str) -> float:
        """Ink height of the SHAPED glyph (an isolated form can differ from the cmap glyph)."""
        return self.ink_em(ch)[1]


@functools.lru_cache(maxsize=8)
def shaper(font_path: str) -> Shaper:
    return Shaper(Path(font_path))


# --- layout ----------------------------------------------------------------------------------------
@dataclass
class Style:
    lang: str
    family: str
    font_file: str
    fs: float              # ASS \fs
    em_px: float           # em size libass draws at that \fs
    visible_px: float
    outline_px: float
    max_w_px: float
    x: float
    y: float
    play_w: int
    play_h: int


def style_for(lang: str, w: int, h: int, fmt_key: str, caption_y: float, cfg: dict[str, Any]) -> Style:
    """fmt_key '916' or '169'. caption_y = block centre as a share of height (profile vertical.caption_y)."""
    family = cfg["font"][lang]
    font = cfg["fonts"][family]
    visible = cfg["size_pct"][fmt_key][lang] / 100.0 * h
    fs = visible / font["visible_per_fs"]
    y = caption_y * h
    if fmt_key == "916":
        lo, hi = cfg["safe_y_pct_916"]
        y = min(max(y, lo / 100.0 * h), hi / 100.0 * h)
    return Style(lang=lang, family=family, font_file=font["file"], fs=round(fs, 2),
                 em_px=fs * font["em_per_fs"], visible_px=visible,
                 outline_px=round(cfg["outline_pct"][fmt_key] / 100.0 * h, 2),
                 max_w_px=cfg["line_max_pct_w"] / 100.0 * w, x=w / 2.0, y=round(y, 1), play_w=w, play_h=h)


@dataclass
class Line:
    words: list[dict[str, Any]] = field(default_factory=list)
    t0: float = 0.0
    t1: float = 0.0


def line_width_px(texts: Sequence[str], st: Style, shp: Shaper) -> float:
    return shp.width_em(" ".join(texts)) * st.em_px + 2 * st.outline_px


def make_lines(words: Sequence[dict[str, Any]], st: Style, shp: Shaper, cfg: dict[str, Any],
               clip_len: float) -> list[Line]:
    """Greedy: a line takes words while it has < max words, fits the measured width and no pause
    ≥ gap_new_line_s comes first. Each line shows from its first word until the next line starts
    (or its last word + hold_after_s), at least min_line_s when the next line leaves room."""
    lo, hi = cfg["words_per_line"]
    lines: list[Line] = []
    cur: list[dict[str, Any]] = []
    for w in words:
        if cur and (len(cur) >= hi or w["t0"] - cur[-1]["t1"] >= cfg["gap_new_line_s"]
                    or line_width_px([x["text"] for x in cur] + [w["text"]], st, shp) > st.max_w_px):
            lines.append(Line(cur))
            cur = []
        cur.append(w)
    if cur:
        lines.append(Line(cur))
    for i, ln in enumerate(lines):
        ln.t0 = ln.words[0]["t0"]
        nxt = lines[i + 1].words[0]["t0"] if i + 1 < len(lines) else clip_len
        want = max(ln.words[-1]["t1"] + cfg["hold_after_s"], ln.t0 + cfg["min_line_s"])
        ln.t1 = min(want, nxt, clip_len)
    return [ln for ln in lines if ln.t1 > ln.t0]


# Style "Encoding" -1 = libass picks the base text direction from the text itself. With any other value the
# base direction is left-to-right, and libass runs bidi separately on each run between override tags:
# the highlighted (current) Arabic word then lands on the WRONG side. Measured on libass frames, centre of
# the first word of "لا تقوم بك" (0 = left, 1 = right): 0.06 with Encoding 1, 0.93 with -1. English
# lines are unchanged (0.18 both). verify_arabic() re-checks this before any Arabic burn-in.
ENCODING_AUTO_DIR = -1


def header(st: Style, cfg: dict[str, Any]) -> str:
    c = cfg["colors"]
    return (
        "[Script Info]\nScriptType: v4.00+\nWrapStyle: 2\nScaledBorderAndShadow: yes\nYCbCr Matrix: TV.709\n"
        f"PlayResX: {st.play_w}\nPlayResY: {st.play_h}\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding\n"
        f"Style: Cap,{st.family},{st.fs:.2f},{ass_color(c['text'])},{ass_color(c['current'])},"
        f"{ass_color(c['outline'])},&H00000000,0,0,0,0,100,100,0,0,1,{st.outline_px:.2f},0,5,0,0,0,"
        f"{ENCODING_AUTO_DIR}\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")


def build_ass(words: Sequence[dict[str, Any]], st: Style, cfg: dict[str, Any], fonts_dir: Path,
              clip_len: float) -> tuple[str, list[Line]]:
    """words: clip-relative {t0, t1, text} (already cleaned). One Dialogue per (line, current word)."""
    shp = shaper(str(fonts_dir / st.font_file))
    lines = make_lines(words, st, shp, cfg, clip_len)
    hi, wh = ass_color(cfg["colors"]["current"]), ass_color(cfg["colors"]["text"])
    pos = f"{{\\an5\\pos({st.x:.0f},{st.y:.0f})}}"
    out = [header(st, cfg)]
    for ln in lines:
        for k, w in enumerate(ln.words):
            a = ln.t0 if k == 0 else w["t0"]
            b = ln.words[k + 1]["t0"] if k + 1 < len(ln.words) else ln.t1
            if b <= a:
                continue
            parts = [(f"{{\\1c{hi}}}{escape_ass(x['text'])}{{\\1c{wh}}}" if j == k else escape_ass(x["text"]))
                     for j, x in enumerate(ln.words)]
            out.append(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},Cap,,0,0,0,,{pos}{' '.join(parts)}\n")
    return "".join(out), lines


def build_srt(lines: Sequence[Line]) -> str:
    return "".join(f"{i}\n{srt_time(ln.t0)} --> {srt_time(ln.t1)}\n{' '.join(w['text'] for w in ln.words)}\n\n"
                   for i, ln in enumerate(lines, 1))


def clip_words(rows: Sequence[dict[str, Any]], t_in: float, t_out: float, lang: str,
               cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """DB word rows (VOD time) → clip-relative, cleaned, visible words inside [t_in, t_out]."""
    out = []
    for r in rows:
        if r.get("hidden"):
            continue
        t0, t1 = max(float(r["t0_s"]), t_in), min(float(r["t1_s"]), t_out)
        text = clean_word(r.get("user_text") or r["text"], lang, cfg)
        if t1 <= t0 or not text:
            continue
        out.append({"t0": round(t0 - t_in, 3), "t1": round(t1 - t_in, 3), "text": text})
    return out


# --- rendering checks (libass frames) ------------------------------------------------------------
def burn_filter(ass_name: str, fonts: str = "fonts") -> str:
    """The ONE libass filter used for export and for every check (relative names: run with cwd = work dir)."""
    return f"ass={ass_name}:fontsdir={fonts}:shaping=complex"


def render_gray(ass_text: str, w: int, h: int, fonts_dir: Path, work: Path, token: CancelToken,
                t: float = 0.5) -> tuple[np.ndarray, str]:
    """One libass frame on black → (gray uint8 H×W, ffmpeg's libass log)."""
    work.mkdir(parents=True, exist_ok=True)
    (work / "probe.ass").write_text(ass_text, encoding="utf-8")
    copy_fonts(fonts_dir, work / "fonts")
    args = media.ffmpeg_base() + ["-v", "verbose", "-f", "lavfi", "-i", f"color=black:s={w}x{h}:d=1:r=10",
                                  "-vf", burn_filter("probe.ass"), "-ss", f"{t:.2f}", "-frames:v", "1",
                                  "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]
    r = subprocess.run(args, cwd=work, capture_output=True, timeout=60)
    log = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0 or len(r.stdout) != w * h:
        raise RuntimeError(f"libass render failed: {log[-600:]}")
    return np.frombuffer(r.stdout, np.uint8).reshape(h, w), log


def ink_box(img: np.ndarray, thr: int = 128) -> tuple[int, int, int, int] | None:
    ys, xs = np.nonzero(img >= thr)
    if xs.size == 0:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def _probe_ass(family: str, fs: float, text: str, w: int, h: int) -> str:
    return (f"[Script Info]\nScriptType: v4.00+\nWrapStyle: 2\nPlayResX: {w}\nPlayResY: {h}\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, "
            "Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, "
            "MarginL, MarginR, MarginV, Encoding\n"
            f"Style: P,{family},{fs},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,"
            f"{ENCODING_AUTO_DIR}\n"
            "\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
            f"Dialogue: 0,0:00:00.00,0:00:01.00,P,,0,0,0,,{{\\an5\\pos({w // 2},{h // 2})}}{text}\n")


def copy_fonts(fonts_dir: Path, dst: Path) -> Path:
    """Font files only (libass tries to open every file in fontsdir)."""
    dst.mkdir(parents=True, exist_ok=True)
    for f in fonts_dir.iterdir():
        if f.suffix.lower() in (".ttf", ".otf") and not (dst / f.name).exists():
            shutil.copy2(f, dst / f.name)
    return dst


def font_used(log: str, family: str) -> str | None:
    """The font libass picked for `family` (its fontselect log line): a bundled font shows its file
    stem, a system fallback shows a full path. Returns the stem, or None."""
    m = re.search(r"fontselect: \(" + re.escape(family) + r", [^)]*\) -> ([^,]+),", log)
    if not m:
        return None
    used = m.group(1).strip()
    return None if ("/" in used or "\\" in used) else Path(used).stem


def calibrate(fonts_dir: Path, fonts: dict[str, dict[str, Any]], work: Path, token: CancelToken | None = None,
              fs: float = 200.0) -> dict[str, dict[str, Any]]:
    """Measure every caption font on libass frames: visible px per \\fs (glyph 'visible_glyph') and em px
    per \\fs (that glyph's measured height ÷ its height in the font). Raises if libass fell back to
    another file."""
    token = token or CancelToken()
    out = {}
    for family, f in fonts.items():
        img, log = render_gray(_probe_ass(family, fs, f["visible_glyph"], 1200, 800), 1200, 800, fonts_dir,
                               work / "cal", token)
        used = font_used(log, family)
        if used != Path(f["file"]).stem:
            raise RuntimeError(f"libass used {used!r} for {family!r}, expected {f['file']}")
        box = ink_box(img)
        h_px = box[3] - box[1]
        glyph_em = shaper(str(fonts_dir / f["file"])).glyph_height_em(f["visible_glyph"])
        out[family] = {"file": f["file"], "visible_glyph": f["visible_glyph"],
                       "visible_per_fs": round(h_px / fs, 4), "em_per_fs": round(h_px / glyph_em / fs, 4)}
    return out


def inner_fill(img: np.ndarray, thr: int = 128) -> float:
    """Share of lit pixels in the middle 60 % of the ink box: a solid stroke ≈ 1, an empty box ≈ 0."""
    b = ink_box(img, thr)
    if b is None:
        return 0.0
    m = img[b[1]:b[3], b[0]:b[2]] >= thr
    h, w = m.shape
    inner = m[int(h * .2):max(int(h * .8), int(h * .2) + 1), int(w * .2):max(int(w * .8), int(w * .2) + 1)]
    return float(inner.mean())


def verify_arabic(fonts_dir: Path, family: str, font_file: str, work: Path, token: CancelToken | None = None,
                  fs: float = 160.0, tol: float = 0.06, solid_min: float = 0.9) -> dict[str, Any]:
    """Prove on libass frames that Arabic renders right before burning it in:
    1. an isolated alif 'ا' is a SOLID stroke (a missing glyph draws an empty box — measured 1.00 vs 0.00);
    2. 'اشراقة' (wide) then 'من' (narrow): the width ratio matches HarfBuzz's JOINED shaping, not the
       letters one by one;
    3. RIGHT-TO-LEFT: the first (wide) word sits on the right;
    4. HIGHLIGHT ORDER: with override tags between words (as in every caption line, one colour per word)
       the first word alone, drawn visible, still sits on the right of the full line."""
    token = token or CancelToken()
    alif, _ = render_gray(_probe_ass(family, 300, "ا", 600, 600), 600, 600, fonts_dir, work / "ar1", token)
    wide, narrow = "اشراقة", "من"
    w, h = 1600, 600
    img, log = render_gray(_probe_ass(family, fs, f"{wide} {narrow}", w, h), w, h, fonts_dir, work / "ar", token)
    shp = shaper(str(fonts_dir / font_file))
    res: dict[str, Any] = {"font_used": font_used(log, family), "alif_inner_fill": round(inner_fill(alif), 3)}
    cols = np.nonzero((img >= 128).any(axis=0))[0]
    if cols.size == 0 or res["font_used"] != Path(font_file).stem:
        return {**res, "ok": False, "why": "no ink or wrong font"}
    # split the ink into the two words at the widest empty column run (the space)
    gaps = np.diff(cols)
    k = int(np.argmax(gaps))
    left_w, right_w = cols[k] + 1 - cols[0], cols[-1] + 1 - cols[k + 1]
    # ink-width ratio wide ÷ narrow: rendered vs HarfBuzz joined vs letters drawn one by one (unjoined)
    joined_r = shp.ink_em(wide)[0] / shp.ink_em(narrow)[0]
    unjoined_r = shp.ink_em(" ".join(wide))[0] / shp.ink_em(" ".join(narrow))[0]
    rtl = right_w > left_w  # the wide FIRST word sits on the right
    seen = (right_w / max(1, left_w)) if rtl else (left_w / max(1, right_w))
    joined = abs(seen - joined_r) < abs(seen - unjoined_r) and abs(seen - joined_r) / joined_r <= tol
    res.update({"left_px": int(left_w), "right_px": int(right_w), "ratio_rendered": round(float(seen), 3),
                "ratio_joined": round(joined_r, 3), "ratio_unjoined": round(unjoined_r, 3)})
    solid = res["alif_inner_fill"] >= solid_min
    hide, show = "{\\1a&HFF&\\3a&HFF&}", "{\\1a&H00&\\3a&H00&}"
    first, _ = render_gray(_probe_ass(family, fs, f"{show}{wide}{hide} {narrow} {narrow}", w, h), w, h, fonts_dir,
                           work / "ar2", token)
    full, _ = render_gray(_probe_ass(family, fs, f"{wide} {narrow} {narrow}", w, h), w, h, fonts_dir,
                          work / "ar2", token)
    bf, bl = ink_box(first), ink_box(full)
    order = None if not (bf and bl) else ((bf[0] + bf[2]) / 2 - bl[0]) / max(1, bl[2] - bl[0])
    order_ok = order is not None and order >= 0.6
    res.update({"first_word_pos": None if order is None else round(float(order), 3), "solid": bool(solid),
                "joined": bool(joined), "rtl": bool(rtl), "order": bool(order_ok),
                "ok": bool(solid and joined and rtl and order_ok)})
    return res
