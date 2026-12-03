"""Build the KEEP / DELETE scoreboard page for one finished job (dev tool, reads the job read-only).

Usage (engine venv active):
    python tools/scoreboard/prep_board.py <data_dir> <job_id> <render_json_A> <render_json_C> <out_dir> [extra.json]

- render_json_A / _C: copies of cache/<vod>/render_<job>.json after a layout A run and a layout C run
  (the C run overwrites the cache file, so copy the A one first). A missing C file is fine.
- extra.json: measured facts from the run logs (stage times, WORDS gate counts) and the VOD-specific
  words of the page under "extra.copy" — see vod1_extra.json.
Writes <out_dir>/media/cNN_916.mp4 + cNN_169.mp4 (small preview copies of the real exports) + posters,
cNN_C.* for C_RANKS, the byte-exact exports of FULL_RANK (pick a clip whose 9:16 file is ≤ 15 MB),
<out_dir>/board.json and <out_dir>/scoreboard.html (template.html with the data inside).
Publish scoreboard.html as a private artifact with the media files (≤ 64 MB per publish call, so split
them) and capabilities {"db": {"rules": [{"path": "labels", "read": "view", "write": "admin"}]}, "user": {}}.
Marks land in the artifact's database, collection "labels", documents c01..c10.
VOD media never goes into git: the outputs stay in the scratch folder and the private page.
"""

import glob
import shutil
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

data_dir, job_id, rj_a, rj_c, out = sys.argv[1:6]
out = Path(out)
(out / "media").mkdir(parents=True, exist_ok=True)
db = [d for d in glob.glob(data_dir + "/*.db") if "backup" not in d][0]
c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
c.row_factory = sqlite3.Row
ra = json.loads(Path(rj_a).read_text(encoding="utf-8"))
rc = json.loads(Path(rj_c).read_text(encoding="utf-8")) if Path(rj_c).exists() else {"clips": []}
C_RANKS = (1, 4, 7)  # layout C comparison copies
FULL_RANK = 6        # one real export, byte-exact, so the true sharpness can be judged (≤ 15 MB per file)

NAMES = {"bot_drop": "Bot drop", "rare_sample": "Rare sample", "player_down": "You went down",
         "teammate_down": "Teammate down", "mission_end": "Mission end"}


def ff(args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)


def preview(src, dst, w, h, maxrate):
    # small copy for the page: same picture + sound as the export, lower size only
    ff(["-i", src, "-vf", f"scale={w}:{h}:flags=lanczos", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
        "-maxrate", maxrate, "-bufsize", "2600k", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "96k", dst])


def poster(src, t, dst, w, h):
    ff(["-ss", f"{t:.2f}", "-i", src, "-frames:v", "1", "-vf", f"scale={w}:{h}:flags=lanczos", "-q:v", "4", dst])


def mmss(t):
    t = max(0, int(round(t)))  # same rounding as the engine's file names (util.fmt_mmss)
    return f"{t // 60}:{t % 60:02d}"


rows = {r["rank"]: r for r in c.execute("SELECT * FROM clips WHERE job_id=? AND rank IS NOT NULL", (job_id,))}
cl_c = {x["rank"]: x for x in rc.get("clips", [])}
clips = []
for x in ra["clips"]:
    k = x["rank"]
    r = rows[k]
    sig = json.loads(r["signals_json"])
    anchors = sig.get("anchors", [])
    why = []
    for a in anchors:
        if a["kind"] == "hud":
            nm = NAMES.get(a.get("name"), a.get("name", "HUD"))
            if nm not in why:
                why.append(nm)
    if any(a["kind"] == "laugh" for a in anchors):
        why.insert(0, "Laugh")
    n_loud = sum(1 for a in anchors if a["kind"] == "loud")
    if n_loud:
        why.append(f"{n_loud} loud spike" + ("s" if n_loud > 1 else ""))
    if any(a["kind"] == "action" for a in anchors):
        why.append("Gunfire / explosions")
    if not any(a["kind"] == "hud" for a in anchors) and sig["signals"].get("event_s", 0) > 0:
        why.append("HUD event")
    ex = {e["format"]: e for e in x["exports"]}
    t_rel = min(max(float(r["anchor_s"]) - x["in"], 0.2), x["out"] - x["in"] - 0.2)
    base = f"c{k:02d}"
    preview(ex["9x16"]["path"], str(out / "media" / f"{base}_916.mp4"), 540, 960, "1300k")
    preview(ex["16x9"]["path"], str(out / "media" / f"{base}_169.mp4"), 854, 480, "1100k")
    poster(ex["9x16"]["path"], t_rel, str(out / "media" / f"{base}_916.jpg"), 360, 640)
    poster(ex["16x9"]["path"], t_rel, str(out / "media" / f"{base}_169.jpg"), 640, 360)
    has_c = False
    if k in C_RANKS and k in cl_c:
        ec = {e["format"]: e for e in cl_c[k]["exports"]}
        if "9x16" in ec:
            preview(ec["9x16"]["path"], str(out / "media" / f"{base}_C.mp4"), 540, 960, "1300k")
            poster(ec["9x16"]["path"], t_rel, str(out / "media" / f"{base}_C.jpg"), 360, 640)
            has_c = True
    full = {}
    if k == FULL_RANK:
        for f, tag in (("9x16", "916"), ("16x9", "169")):
            dst = out / "media" / f"{base}_full_{tag}.mp4"
            shutil.copyfile(ex[f]["path"], dst)
            full[f] = {"file": dst.name, "bytes": dst.stat().st_size}
    q = ex["9x16"]["qc"]
    clips.append({
        "rank": k, "id": r["id"], "kind": r["kind"], "in": round(x["in"], 2), "out": round(x["out"], 2),
        "start": mmss(x["in"]), "end": mmss(x["out"]), "len": round(x["out"] - x["in"], 1),
        "why": why, "score": round(float(r["s_pre"]), 3), "motion": round(sig["signals"].get("motion", 0), 2),
        "files": {f: Path(e["path"]).name for f, e in ex.items()},
        "qc": {f: {"lufs": e["qc"]["lufs"], "tp": e["qc"]["true_peak_db"], "frames": e["qc"]["frames"],
                   "pass": e["qc"]["pass"]} for f, e in ex.items()},
        "passes": len(x["audio"].get("passes", [])), "captions": x["captions"], "has_c": has_c, "full": full,
        "bytes": {f: e["size"] for f, e in ex.items()}, "bitrate": {f: e["bitrate"] for f, e in ex.items()},
    })
vod = c.execute("SELECT v.duration_s, v.path FROM vods v JOIN jobs j ON j.vod_id=v.id WHERE j.id=?",
                (job_id,)).fetchone()
stages = {r["stage"]: r["duration_s"] for r in c.execute("SELECT stage, duration_s FROM stage_runs WHERE job_id=?",
                                                         (job_id,))}
board = {"job": job_id, "vod": Path(vod["path"]).name, "duration": vod["duration_s"], "encoder": ra["encoder"],
         "stages": stages, "clips": clips}
if len(sys.argv) > 6:  # extra measured facts (timings from the run logs, gate counts)
    board.update(json.loads(Path(sys.argv[6]).read_text(encoding="utf-8")))
(out / "board.json").write_text(json.dumps(board, ensure_ascii=False, indent=1), encoding="utf-8")
tpl = Path(__file__).with_name("template.html").read_text(encoding="utf-8")
assert tpl.count("/*BOARD*/null") == 1
data = json.dumps(board, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
(out / "scoreboard.html").write_text(tpl.replace("/*BOARD*/null", data), encoding="utf-8")
total = sum(f.stat().st_size for f in (out / "media").iterdir())
print(f"clips {len(clips)} · media {total / 1e6:.1f} MB")
for f in sorted((out / "media").iterdir()):
    print(f"  {f.name} {f.stat().st_size / 1e6:.2f} MB")
