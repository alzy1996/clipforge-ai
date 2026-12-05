"""Command line for the transition reference, so Node (app/scripts/parity.cjs) can use it.

Every command prints ONE JSON line on stdout; errors go to stderr with exit code 2. Pictures are raw files:
``yuv444p`` = n × (Y plane, U plane, V plane) of W × H bytes; ``rgb24`` = n × H × W × 3; ``rgba`` = n × H × W
× 4 (WebGL readPixels; alpha ignored). Run it with the engine's Python (numpy):

  engine/.venv/bin/python tools/parity/xfade_ref_cli.py kinds
  … sources  --w 640 --h 360 --n 15 --out-dir DIR [--rate 30/1] [--synthetic] [--ffmpeg PATH]
  … ref      --kind fade --w 640 --h 360 --a DIR/a.yuv --b DIR/b.yuv --out ref.yuv [--rgb ref.rgb]
  … export   --kind fade --w 640 --h 360 --a DIR/a.yuv --b DIR/b.yuv --out exp.yuv [--rgb exp.rgb]
             [--rate 30/1] [--ffmpeg PATH]
  … compare  --kind fade --w 640 --h 360 --ref ref.yuv --got got.rgba [--ref-format yuv444p]
             [--got-format rgba] [--flip-y]

``sources`` writes the two §8.9 patterns (testsrc2; smptehdbars + moving noise), generated as RGB by ffmpeg
and converted ONCE to BT.709 limited yuv444p with the reference's own matrix: ``a.yuv`` / ``b.yuv`` for the
export side, untagged ``a.rgb`` / ``b.rgb`` (rgb24) for the preview side, so neither side colour-manages.
``--synthetic`` uses the reference's numpy test pictures instead (no ffmpeg; they are yuv only, and the
.rgb files are their BT.709 RGB view).

``compare`` gates on the kind's §8.9 group (minimum RGB PSNR of any frame) and skips k = 0 for pushL,
pushU and whipL (ffmpeg reads one column / row out of bounds there).
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chunks  # noqa: E402

ref = chunks.ref


def _rate(s: str) -> tuple[int, int]:
    num, _, den = s.partition("/")
    return int(num), int(den or 1)


def _frame_bytes(fmt: str, w: int, h: int) -> int:
    return {"yuv444p": 3, "rgb24": 3, "rgba": 4}[fmt] * w * h


def read_frames(path: str, fmt: str, w: int, h: int) -> np.ndarray:
    """Raw file → (n, 3, H, W) uint8 yuv444p for ``yuv444p``, or (n, H, W, 3) RGB for ``rgb24`` / ``rgba``."""
    data = Path(path).read_bytes()
    size = _frame_bytes(fmt, w, h)
    if len(data) % size:
        raise ValueError(f"{path}: {len(data)} bytes is not a whole number of {w}x{h} {fmt} frames")
    n = len(data) // size
    a = np.frombuffer(data, np.uint8)
    if fmt == "yuv444p":
        return a.reshape(n, 3, h, w)
    a = a.reshape(n, h, w, 4 if fmt == "rgba" else 3)
    return np.ascontiguousarray(a[..., :3])


def to_rgb(yuv_frames: np.ndarray) -> np.ndarray:
    return np.stack([ref.yuv709_to_rgb(f) for f in yuv_frames])


def _write(frames: np.ndarray, path: str | None) -> None:
    if path:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(np.ascontiguousarray(frames).tobytes())


def cmd_kinds(_args) -> dict:
    return {
        "thresholds_db": ref.THRESHOLDS_DB,
        "kinds": [{"id": k["id"], "export": k["export"], "psnr": k["psnr"],
                   "threshold_db": ref.THRESHOLDS_DB[k["psnr"]], "skip_k0": k["id"] in ref.SKIP_K0,
                   "xfade": chunks.xfade_name(k["id"])} for k in ref.kinds()],
    }


def _lavfi_rgb(ffmpeg: str, src: str, n: int, w: int, h: int, num: int, den: int) -> np.ndarray:
    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-f", "lavfi", "-i",
           f"{src}=s={w}x{h}:r={num}/{den},format=gbrp" + (",noise=alls=24:allf=t+u" if "bars" in src else "")
           + ",format=rgb24", "-frames:v", str(n), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode("utf-8", "replace")[-600:])
    got = np.frombuffer(r.stdout, np.uint8)
    if got.size != n * h * w * 3:
        raise RuntimeError(f"{src}: got {got.size // (h * w * 3)} frames, wanted {n}")
    return got.reshape(n, h, w, 3)


def cmd_sources(args) -> dict:
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    w, h, n = args.w, args.h, args.n
    if args.synthetic:
        yuv = [ref.synthetic_window(n, h, w, 0), ref.synthetic_window(n, h, w, 1)]
        rgb = [to_rgb(y) for y in yuv]
        how = "numpy synthetic_window (yuv; rgb is its BT.709 view)"
    else:
        ff = chunks.find_ffmpeg(args.ffmpeg)
        if not ff:
            raise RuntimeError("ffmpeg not found (--ffmpeg, CLIPFORGE_FFMPEG or PATH); or use --synthetic")
        num, den = _rate(args.rate)
        rgb = [_lavfi_rgb(ff, "testsrc2", n, w, h, num, den), _lavfi_rgb(ff, "smptehdbars", n, w, h, num, den)]
        yuv = [np.stack([ref.rgb_to_yuv709(f).transpose(2, 0, 1) for f in r]) for r in rgb]
        how = "ffmpeg testsrc2 / smptehdbars + noise as RGB, then rgb_to_yuv709"
    files = {}
    for name, y, r in zip("ab", yuv, rgb):
        _write(y, str(out / f"{name}.yuv"))
        _write(r, str(out / f"{name}.rgb"))
        files[name] = {"yuv": str(out / f"{name}.yuv"), "rgb": str(out / f"{name}.rgb")}
    return {"w": w, "h": h, "n": n, "how": how, "files": files}


def _pair(args) -> tuple[np.ndarray, np.ndarray]:
    a = read_frames(args.a, "yuv444p", args.w, args.h)
    b = read_frames(args.b, "yuv444p", args.w, args.h)
    n = args.n or min(len(a), len(b))
    if len(a) < n or len(b) < n:
        raise ValueError(f"need {n} frames of A and B, have {len(a)} and {len(b)}")
    return a[:n], b[:n]


def cmd_ref(args) -> dict:
    a, b = _pair(args)
    out = ref.window(args.kind, a, b)
    _write(out, args.out)
    if args.rgb:
        _write(to_rgb(out), args.rgb)
    return {"kind": args.kind, "n": len(out), "w": args.w, "h": args.h, "out": args.out, "rgb": args.rgb}


def cmd_export(args) -> dict:
    a, b = _pair(args)
    ff = chunks.find_ffmpeg(args.ffmpeg)
    if not ff:
        raise RuntimeError("ffmpeg not found (--ffmpeg, CLIPFORGE_FFMPEG or PATH)")
    miss = chunks.missing(ff, args.kind)
    if miss:
        return {"kind": args.kind, "skipped": True, "reason": f"this ffmpeg lacks {', '.join(miss)}", "ffmpeg": ff}
    num, den = _rate(args.rate)
    out = chunks.run_chunk(ff, args.kind, a, b, num, den)
    _write(out, args.out)
    if args.rgb:
        _write(to_rgb(out), args.rgb)
    return {"kind": args.kind, "n": len(out), "ffmpeg": ff, "out": args.out, "rgb": args.rgb,
            "graph": chunks.chunk_graph(args.kind, len(a), num, den, args.w, args.h)}


def cmd_compare(args) -> dict:
    def rgb_of(path: str, fmt: str) -> np.ndarray:
        f = read_frames(path, fmt, args.w, args.h)
        f = to_rgb(f) if fmt == "yuv444p" else f
        return f

    want = rgb_of(args.ref, args.ref_format)
    got = rgb_of(args.got, args.got_format)
    if args.flip_y:
        got = got[:, ::-1]
    if len(want) != len(got):
        raise ValueError(f"reference has {len(want)} frames, candidate {len(got)}")
    thr = ref.threshold_db(args.kind)
    frames, worst = [], math.inf
    for k in range(len(want)):
        skipped = k == 0 and args.kind in ref.SKIP_K0
        db = ref.psnr(want[k], got[k])
        mx = int(np.abs(want[k].astype(np.int16) - got[k].astype(np.int16)).max())
        frames.append({"k": k, "psnr_db": None if math.isinf(db) else round(db, 3), "max_abs": mx,
                       "skipped": skipped})
        if not skipped:
            worst = min(worst, db)
    return {"kind": args.kind, "group": ref.kind(args.kind)["psnr"], "threshold_db": thr,
            "min_db": None if math.isinf(worst) else round(worst, 3), "pass": worst >= thr, "frames": frames}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("kinds")

    s = sub.add_parser("sources")
    s.add_argument("--w", type=int, required=True)
    s.add_argument("--h", type=int, required=True)
    s.add_argument("--n", type=int, required=True)
    s.add_argument("--out-dir", required=True)
    s.add_argument("--rate", default="30/1")
    s.add_argument("--synthetic", action="store_true")
    s.add_argument("--ffmpeg")

    for name in ("ref", "export"):
        p = sub.add_parser(name)
        p.add_argument("--kind", required=True)
        p.add_argument("--w", type=int, required=True)
        p.add_argument("--h", type=int, required=True)
        p.add_argument("--a", required=True)
        p.add_argument("--b", required=True)
        p.add_argument("--n", type=int, default=0, help="window length (default: all frames of A and B)")
        p.add_argument("--out", required=True)
        p.add_argument("--rgb")
        if name == "export":
            p.add_argument("--rate", default="30/1")
            p.add_argument("--ffmpeg")

    c = sub.add_parser("compare")
    c.add_argument("--kind", required=True)
    c.add_argument("--w", type=int, required=True)
    c.add_argument("--h", type=int, required=True)
    c.add_argument("--ref", required=True)
    c.add_argument("--got", required=True)
    c.add_argument("--ref-format", default="yuv444p", choices=["yuv444p", "rgb24", "rgba"])
    c.add_argument("--got-format", default="rgba", choices=["yuv444p", "rgb24", "rgba"])
    c.add_argument("--flip-y", action="store_true", help="readPixels rows run bottom-up")

    args = ap.parse_args(argv)
    try:
        if getattr(args, "kind", None):
            ref.kind(args.kind)
        result = {"kinds": cmd_kinds, "sources": cmd_sources, "ref": cmd_ref, "export": cmd_export,
                  "compare": cmd_compare}[args.cmd](args)
    except (ValueError, KeyError, RuntimeError, OSError) as e:
        print(f"xfade_ref_cli: {e}", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
