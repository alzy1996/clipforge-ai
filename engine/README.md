# ClipForge engine (Python 3.12)

Finds skill + funny clips in a gameplay recording, offline. The desktop app (Phase 4) starts it as
a child process and talks JSON lines over stdin/stdout (`docs/02` §7). Phase 2 also gives a command line.

## Setup (dev, Linux or Windows)
1. Install Python 3.12 and FFmpeg (`ffmpeg` + `ffprobe` on PATH).
2. In this folder:
   ```
   python -m venv .venv
   .venv\Scripts\activate          (Windows)   ·   . .venv/bin/activate   (Linux)
   pip install -e ".[dev]"
   ```
3. YAMNet (sound events, needed by HEAR), once:
   ```
   pip install -e ".[tools]"
   python ../tools/yamnet_to_onnx.py --out "<data-dir>/models/yamnet"
   ```
   Downloads Google's weights (SHA-256 pinned), converts them to ONNX and checks the result.
4. Run the tests: `python -m pytest -q` (set `CLIPFORGE_YAMNET_DIR` to the folder above to include the model tests).

## Command line (Phase 2)
| Command | What it does |
|---|---|
| `clipforge probe "<vod>"` | INGEST only: probe, track roles, game from the file name |
| `clipforge run "<vod>" --mode both --formats 16x9,9x16` | Full pipeline |
| `clipforge clips <job_id>` | List a job's clips |
| `clipforge label <job_id> "KEEP 1 2 4 · DELETE 3 5"` | Store Sam's verdict line |

`--data-dir` picks the data folder (default `%LOCALAPPDATA%\com.tendigital.clipforge` = the app's own data folder; Linux `~/.local/share/ClipForge`). The Windows program itself installs to `%LOCALAPPDATA%\ClipForge` (docs/02 §8).

## Protocol mode
`python -m clipforge_engine --data-dir <folder>` reads one JSON command per line on stdin and writes
replies + events on stdout. Logs go to stderr and `logs\engine-YYYYMMDD.log` (kept 7 days).

## Rules (from `CLAUDE.md`)
- Recorded videos are read-only.
- stdout = protocol only.
- Every weight, threshold, ROI and clip window lives in `profiles/*.json`.
