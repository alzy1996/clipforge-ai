#!/usr/bin/env python3
"""Run the engine bundle exactly the way the app does (launch.json) and check that it works.

    python tools/win/smoke_bundle.py --bundle app/src-tauri/engine-dist [--report smoke.json]

Windows CI runs it on the real bundle. On Linux, `--host-tools` swaps in this machine's python3.12
and ffmpeg so the checks themselves can be tried; the bundle's Windows binaries never run there.

1. ffmpeg: an LGPL build (no --enable-gpl / --enable-nonfree) that has every encoder, filter and
   decoder the engine calls (the lists come from the engine's filter graphs, docs/02 §12).
2. Inside the engine's Python (same -I flags + env as the app), on the shipped files:
   - native libraries load: numpy, onnxruntime, OpenCV, CTranslate2, PyAV, faster-whisper, HarfBuzz;
   - YAMNet passes its SHA-256 manifest and hears white noise as noise;
   - the engine's RapidOCR set-up reads a HUD-like line;
   - libass draws every caption font at the stored size factors (±3 %) and Arabic joined,
     right-to-left and in highlight order (captions_ass.calibrate + verify_arabic).
3. Engine over the protocol: hello / system.hardware / models.status / job.list answer ok (each one
   with nothing more sent until its reply, as the app does), system.hardware names an H.264 encoder
   that passed its test encode with the export arguments, a heartbeat arrives, stdin EOF ends it with
   exit code 0, and stderr shows no traceback.
4. .pyc: the run writes no new or changed .pyc, so the pre-compiled files are valid and used.
5. stdin (Windows): which calls on the stdin pipe wait while the main thread reads it, with fd 0 as the
   engine had it before stdio.py ("plain") and as it has it now ("detached"); printed for the docs/02
   decision log. A call that waits in "detached" is a problem: the app's next command would hold it up.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

#: Every filter in the engine's graphs (see.py, hear.py, preview.py, render.py, media.py,
#: captions_ass.py, encoders.py). A missing one fails that stage on the user's PC. GPL-only filters
#: (boxblur, eq …) are never in an LGPL build: tests/unit/test_ffmpeg_lgpl.py keeps them out of the engine.
FILTERS = {"aformat", "alimiter", "amix", "anull", "aresample", "ass", "asplit", "avgblur", "color", "crop",
           "ebur128", "format", "fps", "lutyuv", "overlay", "pad", "scale", "setsar", "showinfo", "split",
           "unsharp", "volume", "vstack",
           # T3 montage export (docs/05 §8.5, §8.8; catalog.json "filters".lgpl_new)
           "concat", "reverse", "sendcmd", "setpts", "settb", "trim", "xfade",
           # T4 export (docs/05 §9.1: transforms, looks, effects, freeze, PiP; mirrored pushL / pushU)
           "alphamerge", "blend", "colorchannelmixer", "hflip", "lut3d", "lutrgb", "null", "rgbashift", "rotate", "tpad",
           "vflip"}
#: The montage's text sprites come in through an ffconcat list of PNGs (docs/05 §8.6). T5 imports (docs/05
#: §9.2, engine/clipforge_engine/assets.py CONTAINERS): MP3, WAV, FLAC, Ogg, MP4 / MOV, MKV and single images
#: (ffmpeg probes a .png / .jpg as png_pipe / jpeg_pipe). WebP stays out until smoke proves libwebp.
DEMUXERS = {"concat", "image2", "mp3", "wav", "flac", "ogg", "mov", "matroska", "png_pipe", "jpeg_pipe",
            # T6 whole-montage export (docs/05 §9.3): chunks are MPEG-TS, read back by the concat demuxer
            "mpegts"}
#: Muxers of the montage export: MP4 for the file, MPEG-TS for its chunks (T6, joined with -c copy).
MUXERS = {"mp4", "mpegts"}
#: aac for every export + the four H.264 encoders the profile tries (libx264 is GPL: never shipped);
#: png / mjpeg write the imported pictures' copies (T5).
ENCODERS = {"aac", "h264_nvenc", "h264_amf", "h264_qsv", "h264_mf", "png", "mjpeg"}
#: What OBS / ShadowPlay / Game Bar record, + T5 imports (music, SFX WAVs, images; assets.py *_CODECS).
DECODERS = {"h264", "hevc", "aac", "png", "mjpeg", "mp3float", "flac", "pcm_s16le", "pcm_s24le", "pcm_f32le",
            "vorbis", "opus"}
AV1_DECODERS = {"libdav1d", "av1"}
#: The catalog the app and the engine share: every xfade transition a T3 preset runs must be one this
#: ffmpeg's xfade knows (`-h filter=xfade`), by name.
CATALOG = Path(__file__).resolve().parents[2] / "engine" / "clipforge_engine" / "data" / "catalog.json"
CONF_NEED = {"--enable-version3", "--enable-libass"}
CONF_DENY = {"--enable-gpl", "--enable-nonfree"}
#: clipforge_engine.stdio_probe.PROBES (the bundle's Python runs them; this script may run on another one).
STDIN_PROBES = ("GetFileType", "PeekNamedPipe", "fstat(0)", "import numpy")
#: The probes start 0.5 s after their process does; the line that ends the read is written after this.
STDIN_PAUSE_S = 6.0

IN_ENGINE_CHECK = r"""
import json, os, sys, time
from pathlib import Path
t0 = time.time()
import numpy as np, onnxruntime, cv2, ctranslate2, av, faster_whisper, uharfbuzz
from PIL import Image, ImageDraw, ImageFont
out = {"imports_s": round(time.time() - t0, 2), "onnxruntime": onnxruntime.get_available_providers(),
       "ctranslate2_cuda_devices": ctranslate2.get_cuda_device_count(), "av": av.__version__}
from clipforge_engine import captions_ass as C, models
from clipforge_engine.paths import Paths
from clipforge_engine.profiles import Registry
from clipforge_engine.stages.see import ocr_engine, ocr_lines
work = Path(sys.argv[1])
fonts_dir, profiles_dir = Path(os.environ["CLIPFORGE_FONTS"]), Path(os.environ["CLIPFORGE_PROFILES"])
# YAMNet: the shipped files pass their SHA-256 manifest, onnxruntime runs them, white noise is heard as noise.
ym = models.load_yamnet(Paths.make(work / "data"))
sc = ym.waveform_scores(np.random.default_rng(0).uniform(-1, 1, 32000).astype(np.float32)).mean(axis=0)
out["yamnet_top3"] = [ym.class_names[i] for i in np.argsort(sc)[::-1][:3]]
# OCR: the engine's own RapidOCR set-up reads a HUD-like line drawn with a shipped font.
img = Image.new("L", (520, 90), 20)
ImageDraw.Draw(img).text((14, 12), "MISSION 42", fill=235, font=ImageFont.truetype(str(fonts_dir / "Montserrat-ExtraBold.ttf"), 56))
out["ocr"] = " ".join(str(r[0]) for r in ocr_lines(ocr_engine(64), np.asarray(img)))  # [[text, conf, box]]
# libass (the LGPL ffmpeg): every caption font at its stored size factors + Arabic joined, RTL, in order.
cap = Registry(profiles_dir).get("generic").tuning["captions"]
fonts = {k: {"file": v["file"], "visible_glyph": v["visible_glyph"]} for k, v in cap["fonts"].items()}
cal = C.calibrate(fonts_dir, fonts, work)
out["font_drift"] = {k: max(abs(v["visible_per_fs"] / cap["fonts"][k]["visible_per_fs"] - 1),
                            abs(v["em_per_fs"] / cap["fonts"][k]["em_per_fs"] - 1)) for k, v in cal.items()}
ar = C.verify_arabic(fonts_dir, "Cairo Black", "Cairo-Black.ttf", work)
out["arabic_ok"], out["arabic"] = bool(ar["ok"]), ar
out["seconds"] = round(time.time() - t0, 1)
print(json.dumps(out, default=str))
"""


class Smoke:
    def __init__(self, bundle: Path, host_tools: bool) -> None:
        self.bundle = bundle
        self.launch = json.loads((bundle / "launch.json").read_text(encoding="utf-8"))
        self.python = str(bundle / self.launch["python"])
        self.env = dict(os.environ)
        for k, rel in self.launch["env_paths"].items():
            self.env[k] = str(bundle / rel)
        if host_tools:  # Linux try-out only: this machine's interpreter + ffmpeg
            self.python = os.environ.get("SMOKE_PYTHON") or shutil.which("python3.12") or sys.executable
            self.env["CLIPFORGE_FFMPEG"] = shutil.which("ffmpeg") or "ffmpeg"
            self.env["CLIPFORGE_FFPROBE"] = shutil.which("ffprobe") or "ffprobe"
        self.report: dict = {"problems": []}

    def problem(self, msg: str) -> None:
        print(f"PROBLEM  {msg}", flush=True)
        self.report["problems"].append(msg)

    def ffmpeg(self, *args: str) -> str:
        r = subprocess.run([self.env["CLIPFORGE_FFMPEG"], "-hide_banner", *args], capture_output=True, timeout=60)
        return r.stdout.decode("utf-8", "replace") + r.stderr.decode("utf-8", "replace")

    @staticmethod
    def names(listing: str) -> set[str]:
        """Names from ffmpeg's -encoders / -decoders tables (rows after the ' ------' line) or its
        -filters table (rows ' TSC name  A->V  description', no separator line)."""
        out, body = set(), False
        for line in listing.splitlines():
            parts = line.split()
            if parts and set(parts[0]) == {"-"}:
                body = True
            elif body and len(parts) >= 2:
                out.update(parts[1].split(","))  # -demuxers rows name several: "mov,mp4,m4a,3gp,3g2,mj2"
            elif len(parts) >= 3 and len(parts[0]) == 3 and set(parts[0]) <= set("TSC.") and "->" in parts[2]:
                out.add(parts[1])
        return out

    @staticmethod
    def xfade_names(help_text: str) -> set[str]:
        """The transition names in `ffmpeg -h filter=xfade` (the constant rows under `transition`)."""
        out, inside = set(), False
        for line in help_text.splitlines():
            parts = line.split()
            if not parts:
                continue
            if parts[0] == "transition":
                inside = True
                continue
            if inside:
                if len(parts) >= 3 and parts[1].lstrip("-").isdigit() and parts[2].startswith("."):
                    out.add(parts[0])
                else:
                    break
        return out

    def check_ffmpeg(self) -> None:
        conf = self.ffmpeg("-buildconf")
        flags = {w for w in conf.split() if w.startswith("--")}
        filters, encoders, decoders, demuxers, muxers = (self.names(self.ffmpeg(f"-{k}"))
                                                         for k in ("filters", "encoders", "decoders", "demuxers",
                                                                   "muxers"))
        want_xfade = set(json.loads(CATALOG.read_text(encoding="utf-8"))["filters"]["xfade_names"])
        self.report["ffmpeg"] = {"version": self.ffmpeg("-version").splitlines()[0],
                                 "missing_filters": sorted(FILTERS - filters),
                                 "missing_encoders": sorted(ENCODERS - encoders),
                                 "missing_decoders": sorted(DECODERS - decoders),
                                 "missing_demuxers": sorted(DEMUXERS - demuxers),
                                 "missing_muxers": sorted(MUXERS - muxers),
                                 "missing_xfade": sorted(want_xfade - self.xfade_names(self.ffmpeg("-h", "filter=xfade"))),
                                 "av1_decoders": sorted(AV1_DECODERS & decoders),
                                 "gpl_flags": sorted(CONF_DENY & flags), "missing_flags": sorted(CONF_NEED - flags)}
        f = self.report["ffmpeg"]
        print(f"ffmpeg   {f['version']}", flush=True)
        for key in ("missing_filters", "missing_encoders", "missing_decoders", "missing_demuxers", "missing_muxers",
                    "missing_xfade",
                    "gpl_flags", "missing_flags"):
            if f[key]:
                self.problem(f"ffmpeg {key}: {f[key]}")
        if not f["av1_decoders"]:
            self.problem("ffmpeg has no AV1 decoder (libdav1d / av1)")

    def check_in_engine(self, work: Path) -> None:
        r = subprocess.run([self.python, "-I", "-X", "utf8", "-c", IN_ENGINE_CHECK, str(work)], env=self.env,
                           capture_output=True, timeout=600)
        if r.returncode != 0:
            self.problem("in-engine check crashed: " + r.stderr.decode("utf-8", "replace")[-2000:])
            return
        res = json.loads(r.stdout.decode("utf-8").strip().splitlines()[-1])
        self.report["in_engine"] = res
        print(f"imports  {res['imports_s']} s, onnxruntime {res['onnxruntime']}, "
              f"ctranslate2 CUDA devices {res['ctranslate2_cuda_devices']}, av {res['av']}", flush=True)
        print(f"yamnet   white noise heard as {res['yamnet_top3']}", flush=True)
        print(f"ocr      read {res['ocr']!r}", flush=True)
        print(f"libass   font drift {json.dumps({k: round(v, 4) for k, v in res['font_drift'].items()})}, "
              f"arabic ok={res['arabic_ok']} ({res['seconds']} s in all)", flush=True)
        if not any("noise" in n.lower() for n in res["yamnet_top3"]):
            self.problem(f"YAMNet: white noise not in the top 3 {res['yamnet_top3']}")
        if "MISSION" not in res["ocr"].upper():
            self.problem(f"OCR did not read 'MISSION 42': {res['ocr']!r}")
        for fam, d in res["font_drift"].items():
            if d > 0.03:
                self.problem(f"libass: {fam} renders {d:.1%} off the stored size factors")
        if not res["arabic_ok"]:
            self.problem(f"libass: Arabic check failed {res['arabic']}")

    def check_engine(self, data_dir: Path) -> None:
        problems_before = len(self.report["problems"])
        cmd = [self.python, *self.launch["args"], self.launch["data_dir_flag"], str(data_dir)]
        flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW, as the app starts it
        t0 = time.time()
        p = subprocess.Popen(cmd, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, creationflags=flags, cwd=data_dir)
        lines: queue.Queue = queue.Queue()
        err: list[bytes] = []
        threading.Thread(target=lambda: [lines.put(ln) for ln in p.stdout] + [lines.put(None)], daemon=True).start()
        threading.Thread(target=lambda: err.extend(p.stderr), daemon=True).start()
        seen: dict = {"events": {}}

        def call(i: int, name: str, args: dict, timeout: float = 120) -> dict | None:
            try:
                p.stdin.write((json.dumps({"v": 1, "id": f"s{i}", "cmd": name, "args": args}) + "\n").encode())
                p.stdin.flush()
            except OSError as e:
                self.problem(f"engine stdin closed before {name}: {e}")
                return None
            end = time.time() + timeout
            while time.time() < end:
                try:
                    raw = lines.get(timeout=max(0.1, end - time.time()))
                except queue.Empty:
                    break
                if raw is None:
                    self.problem(f"engine exited while waiting for {name}")
                    return None
                msg = json.loads(raw)
                if "event" in msg:
                    seen["events"][msg["event"]] = seen["events"].get(msg["event"], 0) + 1
                elif msg.get("id") == f"s{i}":
                    if not msg.get("ok"):
                        self.problem(f"{name} failed: {msg.get('error')}")
                    return msg.get("data")
            self.problem(f"{name}: no reply in {timeout:.0f} s")
            return None

        hello = call(1, "hello", {"app_version": "smoke"})
        self.report["start_to_hello_s"] = round(time.time() - t0, 2)
        hw = call(2, "system.hardware", {}, timeout=300)
        ms = call(3, "models.status", {})
        call(4, "job.list", {})
        end = time.time() + 8  # heartbeat every 5 s, idle too
        while not seen["events"].get("engine.heartbeat") and time.time() < end:
            try:
                raw = lines.get(timeout=0.5)
            except queue.Empty:
                continue
            if raw is None:
                break
            msg = json.loads(raw)
            if "event" in msg:
                seen["events"][msg["event"]] = seen["events"].get(msg["event"], 0) + 1
        try:
            p.stdin.close()
        except OSError:
            pass
        try:
            code = p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()
            code = "killed after 20 s"
        stderr = b"".join(err).decode("utf-8", "replace")
        self.report["engine"] = {"hello": hello, "hardware": hw, "models": ms, "events": seen["events"],
                                 "exit_code": code}
        print(f"engine   hello in {self.report['start_to_hello_s']} s, exit {code}, events {seen['events']}",
              flush=True)
        if hw is not None:
            print(f"hardware {json.dumps(hw)[:400]}", flush=True)
            if not hw.get("encoders"):
                self.problem("system.hardware: no H.264 encoder passed its test encode with the export arguments")
        for line in stderr.splitlines():
            if "test encode" in line:  # one line per encoder tried, with ffmpeg's reason when it failed
                print(f"  {line.strip()[-240:]}", flush=True)
        if not isinstance(ms, dict) or not isinstance(ms.get("models"), list):
            self.problem(f"models.status: unexpected reply {ms}")
        if not seen["events"].get("engine.heartbeat"):
            self.problem("no engine.heartbeat within 8 s of idle")
        if code != 0:
            self.problem(f"engine exit code {code} after stdin EOF (want 0)")
        if "Traceback" in stderr:
            self.problem("traceback on engine stderr:\n" + stderr[-2000:])
        elif len(self.report["problems"]) > problems_before and stderr.strip():
            # The engine logs each step to stderr (e.g. every encoder probe): show where it stopped.
            print("engine stderr (last 4000 characters):\n" + stderr[-4000:], flush=True)

    def check_stdin(self) -> None:
        """Item 5: one process per probe and mode, all started together, then one line to each."""
        flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW, as the app starts the engine
        runs = {(mode, name): subprocess.Popen(
                    [self.python, "-I", "-X", "utf8", "-m", "clipforge_engine.stdio_probe", mode, name],
                    env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    creationflags=flags)
                for mode in ("plain", "detached") for name in STDIN_PROBES}
        time.sleep(STDIN_PAUSE_S)
        res: dict[str, dict] = {}
        for (mode, name), p in runs.items():
            try:
                out, err = p.communicate(b"line\n", timeout=60)
                r = json.loads(out.decode("utf-8", "replace").strip().splitlines()[-1])
            except Exception as e:  # noqa: BLE001 — reported below as a problem
                p.kill()
                r = {"error": f"{type(e).__name__}: {e}"}
            res[f"{mode} {name}"] = r
        self.report["stdin"] = res
        for mode, label in (("plain", "fd 0 as before stdio.py"), ("detached", "fd 0 as the engine has it now")):
            parts = []
            for name in STDIN_PROBES:
                r = res[f"{mode} {name}"]
                parts.append(f"{name} {r['probe_s']} s{' (WAITED for the read)' if r.get('waited') else ''}"
                             if r.get("probe_s") is not None else f"{name} {r.get('error') or r.get('result')}")
            print(f"stdin    {mode} ({label}): " + " · ".join(parts), flush=True)
        for name in STDIN_PROBES:
            r = res[f"detached {name}"]
            if r.get("error") or r.get("waited") or r.get("line") != "line":
                self.problem(f"stdin: {name} with the detached stdin: {r}")

    def pyc_state(self) -> dict[str, tuple[int, int]]:
        root = self.bundle / "python"
        return {str(p.relative_to(root)): (p.stat().st_size, p.stat().st_mtime_ns)
                for p in root.rglob("*.pyc")}

    def run(self) -> int:
        before = self.pyc_state()
        self.check_ffmpeg()
        with tempfile.TemporaryDirectory(prefix="cf-smoke-") as tmp:
            self.check_in_engine(Path(tmp) / "checks")
            data = Path(tmp) / "data"
            data.mkdir()
            self.check_engine(data)
        if sys.platform == "win32":
            self.check_stdin()
        after = self.pyc_state()
        changed = sorted(k for k in after if before.get(k) != after[k])
        self.report["pyc"] = {"files": len(before), "new_or_changed": changed[:50]}
        print(f"pyc      {len(before)} pre-compiled, {len(changed)} written by the run", flush=True)
        if changed:
            self.problem(f"the run wrote {len(changed)} .pyc files (pre-compile not used): {changed[:10]}")
        print("SMOKE OK" if not self.report["problems"] else f"SMOKE FAILED: {len(self.report['problems'])} problems",
              flush=True)
        return 0 if not self.report["problems"] else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--bundle", type=Path, required=True)
    ap.add_argument("--report", type=Path, help="write the full results as JSON here")
    ap.add_argument("--host-tools", action="store_true", help="Linux try-out: this machine's python3.12 + ffmpeg")
    a = ap.parse_args(argv)
    s = Smoke(a.bundle.resolve(), a.host_tools)
    code = s.run()
    if a.report:
        a.report.write_text(json.dumps(s.report, indent=1, default=str), encoding="utf-8")
    return code


if __name__ == "__main__":
    sys.exit(main())
