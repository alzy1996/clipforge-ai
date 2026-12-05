"""The 10 colour looks (docs/05 §9.1 "Looks") as closed-form functions and their 33³ ``.cube`` files.

Each look maps an RGB triple in [0, 1] (BT.709 full range, the gbrp picture the export's look chain
works on) to another, with only + − × / min max: no pow, exp or trig, so every platform computes the
same doubles and the files are byte-for-byte reproducible. ``data/looks/<id>.cube`` are committed;
``tests/unit/test_looks.py`` regenerates them and compares the bytes (``python -m clipforge_engine.looks``
writes them again after a deliberate change).

The export applies a file with ``lut3d=file=…:interp=trilinear`` (timeline.py); the app imports the same
files through vite and the shader does the same trilinear lookup by hand.

File format (Adobe / Resolve ``.cube``): ``TITLE``, ``LUT_3D_SIZE 33``, ``DOMAIN_MIN 0 0 0``,
``DOMAIN_MAX 1 1 1``, then 33³ lines ``r g b`` with 6 decimals, red varying fastest. LF line endings.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Callable

#: Grid size of every look (catalog.json looks.size).
SIZE = 33
#: Where the committed files live (package data).
LOOKS_DIR = Path(__file__).resolve().parent / "data" / "looks"
#: BT.709 luma weights (the same as the saturation step of the look chain).
WR, WG, WB = 0.2126, 0.7152, 0.0722

RGB = tuple[float, float, float]


def _clip(x: float) -> float:
    return 0.0 if x < 0.0 else 1.0 if x > 1.0 else x


def _luma(r: float, g: float, b: float) -> float:
    return WR * r + WG * g + WB * b


def _smooth(x: float) -> float:
    """smoothstep(0, 1, x)."""
    x = _clip(x)
    return x * x * (3.0 - 2.0 * x)


def _sat(r: float, g: float, b: float, s: float) -> RGB:
    y = _luma(r, g, b)
    return y + (r - y) * s, y + (g - y) * s, y + (b - y) * s


def _contrast(x: float, c: float, pivot: float = 0.5) -> float:
    return (x - pivot) * c + pivot


def _s_curve(x: float, k: float) -> float:
    """A gentle S around 0.5: mix(x, smoothstep(x), k)."""
    x = _clip(x)
    return x + (_smooth(x) - x) * k


def warm(r: float, g: float, b: float) -> RGB:
    return r * 1.06 + 0.02, g * 1.01 + 0.005, b * 0.88


def cool(r: float, g: float, b: float) -> RGB:
    return r * 0.9, g * 0.98 + 0.01, b * 1.08 + 0.02


def teal_orange(r: float, g: float, b: float) -> RGB:
    y = _luma(r, g, b)
    w = _smooth(y)                                   # 0 in the shadows, 1 in the highlights
    dr = -0.06 + 0.14 * w
    dg = 0.03 - 0.01 * w
    db = 0.08 - 0.18 * w
    r, g, b = _sat(r, g, b, 1.1)
    return r + dr, g + dg, b + db


def vivid(r: float, g: float, b: float) -> RGB:
    r, g, b = _sat(r, g, b, 1.35)
    return _s_curve(r, 0.35), _s_curve(g, 0.35), _s_curve(b, 0.35)


def matte(r: float, g: float, b: float) -> RGB:
    r, g, b = _sat(r, g, b, 0.85)
    return 0.07 + 0.86 * _clip(r), 0.07 + 0.86 * _clip(g), 0.08 + 0.84 * _clip(b)


def noir(r: float, g: float, b: float) -> RGB:
    y = _s_curve(_contrast(_luma(r, g, b), 1.2), 0.5)
    return y, y, y


def bleach(r: float, g: float, b: float) -> RGB:
    """Bleach bypass: half desaturated, harder contrast."""
    r, g, b = _sat(r, g, b, 0.45)
    return _contrast(r, 1.25), _contrast(g, 1.25), _contrast(b, 1.25)


def sunset(r: float, g: float, b: float) -> RGB:
    y = _luma(r, g, b)
    w = _smooth(y)
    return r * 1.08 + 0.03 + 0.03 * w, g * 0.96 + 0.01 * w, b * 0.86 + 0.06 * (1.0 - w)


def night(r: float, g: float, b: float) -> RGB:
    r, g, b = _sat(r, g, b, 0.6)
    return r * 0.62, g * 0.74 + 0.01, b * 0.95 + 0.05


def helldiver(r: float, g: float, b: float) -> RGB:
    """Super-Earth yellow over hard blacks."""
    r, g, b = _sat(r, g, b, 1.15)
    w = _smooth(_luma(r, g, b))
    r, g, b = r + 0.07 * w, g + 0.045 * w, b - 0.09 * w
    return _contrast(r, 1.15, 0.45), _contrast(g, 1.15, 0.45), _contrast(b, 1.15, 0.45)


#: Look id (catalog.json looks.kinds) → function. Order is the catalog's.
LOOKS: dict[str, Callable[[float, float, float], RGB]] = {
    "warm": warm, "cool": cool, "tealOrange": teal_orange, "vivid": vivid, "matte": matte, "noir": noir,
    "bleach": bleach, "sunset": sunset, "night": night, "helldiver": helldiver,
}


def _num(x: float) -> str:
    s = f"{_clip(x):.6f}"
    return "0.000000" if s == "-0.000000" else s


def cube_text(look_id: str, size: int = SIZE) -> str:
    """The .cube file of one look, as text (LF endings, trailing newline)."""
    fn = LOOKS[look_id]
    lines = [f'TITLE "ClipForge {look_id}"', f"LUT_3D_SIZE {size}", "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"]
    step = size - 1
    for bi in range(size):
        for gi in range(size):
            for ri in range(size):
                r, g, b = fn(ri / step, gi / step, bi / step)
                lines.append(f"{_num(r)} {_num(g)} {_num(b)}")
    return "\n".join(lines) + "\n"


def cube_bytes(look_id: str) -> bytes:
    return cube_text(look_id).encode("ascii")


def cube_path(look_id: str) -> Path:
    if look_id not in LOOKS:
        raise KeyError(look_id)
    return LOOKS_DIR / f"{look_id}.cube"


def write_all(dst: Path = LOOKS_DIR) -> list[Path]:
    dst.mkdir(parents=True, exist_ok=True)
    out = []
    for lid in LOOKS:
        p = dst / f"{lid}.cube"
        p.write_bytes(cube_bytes(lid))
        out.append(p)
    return out


if __name__ == "__main__":  # pragma: no cover
    for p in write_all(Path(sys.argv[1]) if len(sys.argv) > 1 else LOOKS_DIR):
        print(p)
