# HANDOFF — ClipForge (latest)

**Updated:** 2026-12-05 · Phase 1 **APPROVED** (2026-12-03) · Phase 2 **APPROVED** (2026-12-04: VOD #1 10 / 10 KEEP, PR #1 merged) · **"App first" APPROVED** (2026-12-04) → v0.1 Windows app (`docs/04`): steps 1–6 **DONE**; newest test installer `v0.1.0-test.16` (with the T2 editor), Sam's install test (step 7) still open · **Timeline + Montage v0.2 APPROVED** (2026-12-04, `docs/05`): T1 look test **OK** (Sam, 2026-12-04) · **T2 real timeline DONE** (2026-12-05), Sam said **ALL PHASES** (2026-12-05): T3 → T6 are built without stops, then T7 · **T3 DONE** (2026-12-05, `766bdb9`) · **T4 DONE** (`16c84c4`) · **T5 DONE** (`f58bcac`) · **T6 DONE** (`a5ded5f`) · **T7 installer v0.1.30 ready, waiting for Sam's install verdict** · Sam (2026-12-05): **light checks only** (opens, exports, no crash, Arabic right, no data loss); no deep multi-lens reviews · updater built (needs Sam's `updates` environment secret + MERGE) · **AI credits spent:** 0

## 1. Status

| Step | State |
|---|---|
| Step 0 — 6 decisions | DONE (`docs/01_PRD_Review_v1.md` §0) |
| PRD review v1 | DONE (`docs/01`) |
| Phase 1 — architecture + UI spec (text only) | **APPROVED** 2026-12-03 (`docs/02`, `docs/03`) |
| Phase 1 — clickable UI preview | LIVE (private artifact, link in §2) |
| Phase 2 — Clip Brain v0 (command line) | **APPROVED** 2026-12-04. All 9 steps (`docs/02` §19). VOD #1 → 10 clips, 40 / 40 exports pass QC, **Sam: 10 / 10 KEEP** (pass mark ≥ 6 / 10). PR #1 merged. |
| **App first** — v0.1 Windows app + installer (`docs/04`) | **APPROVED** 2026-12-04. Steps 1–3 (shell, engine commands, S1–S5 on the real engine) merged with PR #2. Step 4 (S0 + S6 on the real engine) **DONE**. Step 5 **DONE**: windows-build 7 green → private pre-release `v0.1.0-test.7`. Step 6 **DONE**: owner review verdict FIXES (8 must-fix, 18 should-fix), all 26 fixed and re-shot in EN + AR; windows-build 11 green → `v0.1.0-test.11`; windows-build 16 green → `v0.1.0-test.16` (adds the T2 editor). Step 7 (install on a real Windows PC) **NEXT**. |
| **Timeline + Montage v0.2** (`docs/05`) | **APPROVED** 2026-12-04. **T1** look test (static editor, fake data, EN + AR) **OK'd by Sam** 2026-12-04. **T2** real timeline **DONE** 2026-12-05 (spec `docs/05` §7): built, reviewed by 5 lenses (56 findings: 14 must, 25 should, 17 nit), every must + should fixed, 6 verification rounds (last: browser + real video both APPROVED), demo link updated. **T3 DONE** 2026-12-05 (`766bdb9`): 27 transitions (GLSL = numpy = ffmpeg n8.1.3, 25 bit-exact), text animations, word-by-word captions, inspector, montage export (VOD #1 test: 1800/1800 frames, −13.9 LUFS, −1.3 dBTP both formats; sent to Sam directly, never on GitHub). Join gate green; open: blur/whip preview cost 4.2× crossfade on SwiftShader (measure on the RTX 3070 in T7). **T4 DONE** (`16c84c4`): keyframes, zoom punch, speed ramps, effects, stickers, 10 looks (.cube, `.gitattributes *.cube -text`), crop, 9:16 fit, PiP. **T5 DONE** (`f58bcac`): music + own imports, SFX made in code, fades, volume line, ducking (mic track only), waveforms. **T6 DONE** (`a5ded5f`): Auto Montage (Calm / Fast, All / Fit), beats.py (Ellis DP + kick-band half-beat phase fix), beat/word snap, chunked export; VOD #1 proof Calm 4:16 −14.0 LUFS, Fast 40 s −13.8 LUFS, sent to Sam (made before the phase fix). CI fixes: parity VP9 fallback, CRLF test, .cube byte check. **T7:** windows-build 30 green, smoke 0 problems → `v0.1.30`; Sam installs + verdict. |
| Phases 3–5 | NOT STARTED. Order (Sam, 2026-12-04): App first → P3 vision → the rest of P4 + P5 (`docs/01` §9). |

## 2. Links
- **Repo (public since 2026-12-05, Sam made it public for the no-login download):** https://github.com/alzy1996/clipforge-ai
- **Work branch:** `claude/sweet-babbage-wxpqth`.
- **PR #1** (Phase 1 docs + Phase 2 engine): merged into `main` on Sam's **MERGE**, 2026-12-03.
- **PR #2** (App first steps 1–3 + the Windows build pipeline): **merged by Sam on GitHub**, 2026-12-04 08:53 UTC, at `a6578f7` (before the Windows fix).
- **PR #3 (draft, open):** https://github.com/alzy1996/clipforge-ai/pull/3: the Windows fix (`702b2d1`), builds 7 + 11, the owner-review fixes, the rest of App first, the browser demo build, **T1** (`2f9f26f`) and **T2** (the real timeline).
  - Same branch as PR #2. A force-push and a new branch were both refused, so the branch keeps `702b2d1` (the commit the installer was built from) and only adds commits on top. Its diff against `main` is exactly the new work.
- **Installer (pre-release, test build):** https://github.com/alzy1996/clipforge-ai/releases/tag/v0.1.0-test.16 (built from `ce81c76`: App first + the owner-review fixes + T1 + **the T2 editor**)
  - `ClipForge_0.1.0_x64-setup.exe`, 189 MiB (197,977,835 bytes), SHA-256 `67d25939359fbf2e06533400c93f9d419f9a786a954d148ad004e590091af47f`. Unsigned: Windows SmartScreen warns ("More info" → "Run anyway").
  - **Use only test.16.** `v0.1.0-test.11` (no editor) and `v0.1.0-test.7` are older.
  - **Direct download, no login** (repo public, checked 2026-12-05): https://github.com/alzy1996/clipforge-ai/releases/download/v0.1.0-test.16/ClipForge_0.1.0_x64-setup.exe. First open downloads the Whisper model once (1.6 GB, needs internet); then it works offline.
  - This cloud session cannot install on a PC: no computer is connected. Sam installs it himself, or turns on Remote Control (Claude desktop app → Settings → Claude Code → Remote Control, share the Downloads folder) so a session can attach.
- **Clickable demo of the app (private artifact, no install):** https://claude.ai/artifact/Fo5a1tXQsQ2wNyYRJN7RpQ (republished 2026-12-05 with T2, built from the same code as PR #3's head)
  - The real app UI (every screen, EN + AR) on the fake engine, which starts from VOD #1's real engine replies. The marks in it are sample marks, not Sam's. Pictures are our neutral art and the player runs on a fake clock (no video). The editor (T2) saves into the fake engine for the visit; a reload starts over.
  - Below 1280 px wide the whole window scales down to fit (best on a laptop; on a phone, turn it sideways). Scanning a new recording needs the Windows app (GPU).
  - Rebuild + republish: §6.
- **UI preview (private artifact, older):** https://claude.ai/artifact/E6fRjVgtHQiVNxhPEHjK86
- **VOD #1 scoreboard (private artifact, KEEP / DELETE):** https://claude.ai/artifact/L2572qFCDdSCGGHeKCDwhw
  - Marks save in its database: collection `labels`, documents `c01`…`c10` = `{rank, clip_id, verdict: keep|delete, reasons[], at}`.
  - Sam's 10 marks (all KEEP, 2026-12-03) are saved there, so they outlive this session's scratch data.
  - Read them with the ArtifactData tool (`list`, collection `labels`). Only the owner / editors can write (rule on `labels`: read view, write admin).
- **Claude session:** https://claude.ai/code/session_01KKPjSWGRDGPX7mcUN7JZnj

## 3. Locked decisions (Sam, Step 0)

| Topic | Decision |
|---|---|
| Repo | `alzy1996/clipforge-ai`, **public** since 2026-12-05 (Sam's choice, for the no-login installer download). Anything committed is visible to everyone: keep the never-commit list (§7) strict. Nothing in `alzy1996/10-digitals`. |
| Name | "ClipForge" = codename only (name taken). Product name chosen before Phase 5, kept in one content file. |
| Minimum spec | RTX 2070 Super class or newer · ≥ 8 GB VRAM · Windows 10/11 64-bit |
| Test PC | RTX 3070 8 GB · Windows 11 (tier T1) |
| UI | Dark editor layout from Sam's reference (layout + colours only) |
| First game | Helldivers 2 (third person) |
| Languages | English + Arabic (UI + captions) |
| Standing rules from Sam's protocol | No AI music · never speed up clips or voices · −14 LUFS / −1 dBTP · H.264 High, BT.709, source fps, AAC 192k · 9:16 = 1080×1920 |

## 4. Locked so far (Phase 1 APPROVED + Phase 2 measured + App first)

**Architecture**
- App ⇄ engine over stdin/stdout JSON lines (no web server). Protocol in `docs/02` §7.
  - The engine reads commands from a private copy of fd 0 and writes replies to a private copy of fd 1 (`stdio.py`). fd 0 and the standard input handle point at NUL, fd 1 at stderr; children inherit NUL. Without this, the first commands to load numpy hung on Windows (run 4). Measured in run 11: while a read of the pipe is pending, `PeekNamedPipe`, the C runtime's `fstat(0)` and numpy's first import on it all wait for that read.
  - `vod.add` makes the recording's picture `cache/<fingerprint>/poster.jpg` (320×180, ~10 % in, most typical of 30 frames; `thumb_path` null when ffmpeg can't, never an error). `export.file` carries the sound check's own targets (`target_lufs`, `tp_max_db`).
  - A command running 120 s or more writes every thread's stack to the log once.
- The engine is the only SQLite writer (WAL). One GPU stage at a time, each in its own process. Free-VRAM check before every GPU stage.
- Pipeline: INGEST → HEAR → SEE → PICK → WORDS → (DIRECTOR, P3) → SNAP → PREVIEW → REVIEW → RENDER.
  - Resume skips finished stages; `--redo a,b` re-runs those stages and everything after them.
  - App jobs stop after PREVIEW (540p proxies); RENDER runs only for the clips exported from the app.
- All tuning lives in profile JSON (`engine/profiles/generic.json`; `helldivers2.json` extends it). Never in code.

**Helldivers 2 profile v1 (measured on VOD #1)**
- HUD events: bot_drop · rare_sample · mission_end (end lines only).
- Death cues: player_down (funny 0.6), teammate_down (funny 0.3).
- Rejected: mc_warning (zone warnings), reinforce_call, plain REINFORCE menu text.
- 9:16 captions sit in the upper band (25 %) so the diver and HUD stay clear (checked on VOD #1 frames).

**WORDS (Whisper large-v3-turbo, faster-whisper 1.2.1)**
- Model `dropbox-dash/faster-whisper-large-v3-turbo`, pinned revision, SHA-256 per file. The app downloads it on first launch (resumable, checked).
- CPU int8 beam 1 here; CUDA int8_float16 / int8 beam 5 on NVIDIA.
- Seed fixed at load (`models.WHISPER_SEED`), so words are repeatable.
- Gate (`tuning.words.gate`): blocklist → same text in ≥ 3 segments → repetition loop → mean word probability < 0.6. A clip needs ≥ 2 kept words.

**Export (RENDER)**
- Encoders: `h264_nvenc` → `h264_amf` → `h264_qsv` → `h264_mf` → `libx264` (dev / CI only).
  - The first one whose 1-s test encode passes **with the export's own video arguments** is used (20 s limit per test). Cached in `encoders.json` per ffmpeg build + NVIDIA driver + test arguments.
  - `h264_mf` spells High profile as `-profile:v 100` (it rejects `high`).
- Loudness: gain → 4× oversample → `alimiter` −2.0 dBFS → AAC → measure the encoded file → secant steps → stop at −14 ± 0.5, max 4 passes.
- QC: −14 ± 1 LUFS, TP ≤ −1 dBTP, exact frames.
- 9:16 layouts:
  - A: centre crop (404×720 from 720p, lanczos + unsharp).
  - B: facecam split (later).
  - C: full frame 1080×608 at y 656 over a blurred copy (`avgblur` + `lutyuv`: the LGPL ffmpeg has no `boxblur` / `eq`).
- Captions: `.ass` burned with `ass=c.ass:fontsdir=fonts:shaping=complex`, style `Encoding` −1.
  - Arabic burn-in only after `verify_arabic` passes 4 checks (solid alif, joined, RTL, first word on the right); otherwise an `.srt` is written.
- Fonts: Montserrat ExtraBold (EN), Cairo Black / Lalezar (AR), fetched by `tools/fetch_fonts.py` (SHA-256 pinned, OFL, git-ignored).
- File names: `<Game>_<Kind>_<rank>_<mmss>_<fmt>.mp4`, with `_v2` / `_v3` instead of overwriting.

**UI** (`docs/03`)
- Tokens: bg `#141517` · panel `#18191B` · panel-2 `#1D1E20` · raised `#222627` · video `#8A35E4` · audio `#3393AF` · captions `#1D9BC1` · playhead `#FC7827` · button `#FFFFFF`.
- Skill = orange `#FC7827`, funny = yellow `#FFD60A`.
- Fonts: Inter (EN) / Cairo (AR) for the UI.
- Owner-review rules now in the code and `docs/03`: every text button 44 px, icon buttons 44×44 · Delete never beside Keep (Review: Delete at the start of the row, Keep at the end) · no gradients (solid sticky footers) · one primary button · long file names cut in the middle · Arabic numbers kept with their units (no-break spaces) · AR terms التسميات التوضيحية · احتفاظ · مضحك.

**Windows app (v0.1)**
- Folders: program `%LOCALAPPDATA%\ClipForge` (per-user NSIS, no admin), data `%LOCALAPPDATA%\com.tendigital.clipforge`.
- Engine bundle: portable CPython 3.12.16 + 31 hashed wheels + FFmpeg 8.1 LGPL + YAMNet + fonts (5,693 files, 686 MB).
- First launch downloads about 2.2 GB once: Whisper 1,622 MB + the NVIDIA cuBLAS pack 553 MB (only on NVIDIA PCs).

**10× feature:** MARK IT hotkey (default F9) + marked-only mode.

**Editor (v0.2, `docs/05`)**
- Layout + colours = Sam's reference picture (T1, OK'd). Only 3 differences: our logo/name, readable grey text, Arabic mirrors the panels (the timeline and the video controls stay left → right).
- T2 model (`app/src/editor/model/`, pure functions, `docs/05` §7.2): positions in whole frames at the recording's fps; MEDIA 1 is magnetic (packed from 0, ripple); free tracks never overlap (nearest free slot, ties right); min item 6 frames; speed 0.25–4× keeps the clip's source length (`srcLen`), sound silent at speed ≠ 1; locked tracks untouchable, hidden ones not drawn or heard; an op that cannot apply returns the same object (no undo step).
- First open = the kept clips in rank order, named `Funny_01`, `Skill_02` …; Start over is one undo step.
- Saving (engine): `project.get` / `project.save`, tables `projects` (0003) + `project_backups` (0004, a project the app could not open is copied there first). Autosave 600 ms after the last change, flush on leave; up to 900 000 bytes of project + history; history trimmed to fit. Switching scans with unsaved changes asks first.
- Preview: the 540p proxies, built one at a time, newest request first; while one is being made the clip's own picture shows dimmed under "Loading the clip…". Glass pills over a text step aside (come back on hover / keyboard focus).
- Not in T2 (honest "comes in Tn" labels in the app): transitions + text animations (T3); keyframes, zoom punch, ramps, effects, stickers, looks, crop (T4); music + SFX (T5); Auto Montage + montage export (T6).

## 5. Results so far (measured)

**Phase 2 on VOD #1** (`docs/02` §18)
- **Clips:** 10 = 5 funny + 5 skill, 9.3–56.5 s long, spread from 0:16 to 33:22.
- **Time:** ≈ 8 min of compute for 37:13 of video on a 4-core cloud CPU with no GPU.
  - INGEST 5.1 · HEAR 35.8 · SEE 72.1 · PICK 0.1 · WORDS 96.7 · SNAP 0.1 · PREVIEW 3.4 · RENDER A 263.9 / C 241.9 s.
- **QC:** 40 / 40 exports pass (layouts A + C): −14.0 to −13.6 LUFS, true peak −1.9 to −1.7 dBTP, frames exact.
- **Captions:** 0 of 10 clips burned.
  - VOD #1 has no mic; Whisper heard teammates in game chat only.
  - The gate removed 33 segments (20 unsure, 9 repeated, 4 hallucinations). The 8 kept words fall outside the final spans.
- **Sam's verdict (2026-12-03): 10 / 10 KEEP** (funny 5 / 5, skill 5 / 5). Pass mark ≥ 6 / 10 met.
- **My frame check was wrong on 4** (I called #3, #6, #8, #10 weak; Sam kept all 10). "Running only = weak" is not a drop rule; DIRECTOR (P3) must agree with Sam's labels before it drops anything.

**App first**
- **S1–S5 on the real engine (VOD #1):** 6 exported files with the right size, fps, BT.709 tags and audio; Arabic captions burn in; an existing file gets `_v2`. Fixes found by using the screens: un-keep sent DELETE (now `NONE`), queue position 1 vs 0, a running export showing a frozen 0 %.
- **S0 + S6 on the real engine:** real 1.6 GB Whisper download; Pause stops the file (590,348,288 bytes, unchanged 4 s later); Resume continues from the partial file (not from 0); the SHA-256 matches the pinned value; setup finishes to Home. Same in Arabic. Screenshots of every state, EN + AR.
- **Windows CI:**
  - Run 3 (`0d797e5`): failed. The LGPL ffmpeg has no `boxblur` / `eq` (fixed: layout C).
  - Run 4 (`07f56f2`): failed. Engine hang on the stdin pipe + `h264_mf` profile (fixed in `702b2d1`).
  - **Run 7 (`702b2d1`): every step green.** Smoke OK (`system.hardware` answers: `h264_mf` test encode 0.2 s), 284 engine tests pass on the bundled Python, NSIS installer 188 MiB, pre-release `v0.1.0-test.7`.
  - **Run 11 (`9e7eb2d`, owner-review fixes): every step green.** Smoke OK: hello 0.24 s, clean exit, `h264_mf` test encode 0.2 s (NVENC / AMF / QSV fail at once on the GPU-less runner), YAMNet hears white noise, OCR reads `MISSION 42`, libass fonts + Arabic gate OK, 0 `.pyc` written into the program folder. 288 engine tests pass on the bundled Python (10 skip: the stdin probe's Linux-only twin + 9 caption-render tests, see §7). NSIS installer 188 MiB, pre-release `v0.1.0-test.11`.
  - **Run 16 (`ce81c76`, T2 editor + caption tests on `CLIPFORGE_FONTS`): every step green** (13 min 9 s). Smoke OK: hello 0.17 s, `h264_mf` test encode 0.2 s, OCR `MISSION 42`, libass font drift 0.0 + Arabic OK. **342 engine tests pass on the bundled Python, 1 skip** (the 9 caption-render tests now run there). Installer 189 MiB, pre-release `v0.1.0-test.16`.
  - **The run-4 hang, measured in run 11** (`stdio_probe.py`): with fd 0 as before `stdio.py`, `PeekNamedPipe` (5.27 s), the C runtime's `fstat(0)` (5.28 s) and numpy's first import (5.36 s) each waited until the pending read returned; `GetFileType` 0.0 s. With fd 0 as the engine has it now, none waits (numpy's import 0.08 s). Run 4's circle: the read waited for the smoke test's next line, the smoke test for `system.hardware`'s reply, and that command, in numpy's import, for the read. Two earlier explanations were wrong (run 3's "4 encoders × 60 s"; run 4's `GetFileType`).
  - Windows job time: run 3 = 6 min 6 s · run 4 = 22 min 8 s · run 7 = 14 min 8 s · run 11 = 11 min 14 s (Windows minutes bill ×2).
- **Owner review (step 6):** verdict FIXES, 8 must-fix + 18 should-fix, all fixed (report kept in scratch: `owner_review_v01.md`). Each item checked against the code and on screenshots in EN + AR at 1280×800, 1920×1080 and 1280×720. On the real engine through the dev bridge, Home shows VOD #1's picture (a combat frame, made in 0.3 s) in EN and AR.
- **Tests:** 296 engine unit tests pass on Linux (2 Windows-only skip); app 57 vitest + typecheck + build; Rust 4. CI runs them on every push; the Windows build runs the engine tests on the bundled Python.

**T2 (real timeline, 2026-12-05)**
- **Review:** 5 independent lenses (logic, browser clicks EN + AR, real engine with VOD #1 video through the dev bridge, saving / data safety, T1 look + Arabic + accessibility) → 56 findings (14 must, 25 should, 17 nit). Three fixers, then 6 independent verification rounds (each: a browser lens EN + AR and a real-video lens on VOD #1), each round's findings fixed before the next. Round 6: **both lenses APPROVED**; its 2 actionable nits (a press up to 6 px outside a caption at the frame's edge did nothing; the first mouse drag in typed words was cancelled) fixed and re-run. Round 7 (final replay): browser FIXES (1 must: a press on the typing box's edge ended typing; 2 should: a number field took dropped words, no move cursor beside the frame) → all 3 fixed and re-measured EN + AR (19 / 19 pass each); real video APPROVED. All must + should fixed; small nits deferred (§7 item 14).
- **Preview pills (measured, 1280×800 + 1920×1080, EN + AR):** 100 grip drags 0 fails; pointer grazing the pills 0 fails; no page text selected by a picture drag; Delete hands focus to the next block.
- **Logic fuzz:** 24,000 random actions through the real store: 0 rule breaks; undo / redo exact on all 9,988 changing actions.
- **Real video (VOD #1 proxies):** paused frames match the playhead exactly (+0 frames); play drift after a cut median 0.058 s; save → reload → undo round-trips.
- **Tests:** app 444 vitest + typecheck + demo build; engine 336 unit tests pass (7 skip: Windows-only + YAMNet model).

## 6. Method that worked
- **VOD #1 download:** Sam's WeTransfer link. The allow-list got `wetransfer.com` + `download.wetransfer.com` (Sam approved). The file is read-only at `/home/user/clipforge-vods/` (outside both repos; lost when the session ends).
- **Engine runs (dev):**
  - `cd engine && . .venv/bin/activate`, then `export CLIPFORGE_YAMNET_DIR=<data>/models/yamnet`.
  - Run: `clipforge --data-dir <data> run "<vod>" --out <folder> --layout A`. Add `--resume <job> --redo words` etc. to re-run stages.
  - Models: `clipforge --data-dir <data> models status` / `models fetch whisper` (Whisper from Hugging Face; YAMNet converted by `tools/yamnet_to_onnx.py`).
  - Sam's verdicts into the job: `clipforge --data-dir <data> label <job> "KEEP 1 2 4 · DELETE 3 5"` (VOD #1 job: `j_4968e5f1a9ef`, scratch data only).
- **Measure, don't guess:** every number in `docs/02` §18 / §20 comes from a run, a probe script or rendered frames. Looking at real rendered frames found the Arabic word-order bug that the tests had missed. A Windows measurement disproved a mechanism I had written down as fact: write "not measured yet" until it is.
- **Scoreboard:** `tools/scoreboard/prep_board.py` (read-only on the job) makes the preview copies, posters and `scoreboard.html`. Publish privately in ≤ 64 MB parts with the `db` + `user` capabilities; details in the script's header.
- **Browser UI on the real engine (dev only):** `engine/.venv/bin/python tools/dev_bridge.py --data-dir <data> --media-root <vod folder> --media-root <export folder> --pick-video <vod> --pick-folder <export folder>` serves `ws://127.0.0.1:8792/engine` + `/media` (Range) for the app's dev transport; then `cd app && npm run dev` (vite on :5173, or `npx vite preview --port 4173` on a build) and drive it with headless Chromium. A fresh `--data-dir` without models shows S0.
  - Pass `--python` as an **absolute** path (the engine starts inside the data folder, so a relative path fails).
  - A data folder that has the models but no `setup.done` still opens S0: click "Continue on CPU" → "Continue" → "Start" to reach Home. The UI language is saved by the engine, so it survives a new browser.
- **Browser demo link (§2):** `cd app && npm run build:demo` builds the fake-engine app into `app/dist-demo/` (git-ignored) and writes `clipforge-demo.html`. Publish that page with every file the script lists (`assets/…`, `mock/…`, same relative paths; never `dist-demo/index.html`) to the same artifact URL, so Sam's link stays the same. Check it first in headless Chromium at 1280×800 and at a narrow size, EN + AR.
- **Windows build (step 5):**
  - `python3.12 tools/win/build_bundle.py --out <dir> --yamnet <yamnet dir> --fonts engine/assets/fonts` makes the bundle (works on Linux too).
  - `python3 tools/win/smoke_bundle.py --bundle <dir> --host-tools` tries the smoke test on Linux (the ffmpeg checks then fail on purpose: the host ffmpeg is GPL).
  - Rust: `cd app/src-tauri && cargo check --target x86_64-pc-windows-msvc --locked` (needs `app/dist/index.html` and `engine-dist/launch.json` placeholders, both git-ignored).
  - Pins: every dependency ≥ 14 days old (`tools/win/lock_age.py`; one exception: `pin-project-lite@0.2.19`, `docs/02` §20).
  - CI: a push whose head commit message contains `[win-build]` runs `.github/workflows/windows-build.yml` → pre-release `v0.1.0-test.<run>` (public: the repo is public). Read a job's log with `gh api repos/alzy1996/clipforge-ai/actions/jobs/<job id>/logs`.
- **Earlier methods** (keyframe scan with passthrough, loudness test, YAMNet level check at −35 LUFS, OCR text-presence trigger): `docs/02` §18–§20.

## 7. Open issues
1. **Merge rule:** Claude merges only on Sam's one-word **MERGE** (Sam merged PR #2 himself on GitHub; that is his call).
2. **No DELETE examples yet:** VOD #1 is all KEEP, so the P3 weight tuning (precision@10) has nothing to push down. It needs VOD #2's marks.
3. **VOD #2 with Sam's voice on its own mic track** is needed. Funny detection, captions and the Arabic caption test can't be judged on VOD #1. VOD #1's mic track (track 2) was silent, so Sam checks the recorder's separate-mic-track setting first.
4. **720p sources look soft in 9:16** (×2.67). Layout C keeps more detail; the UI warns before export.
5. **CUDA / NVENC paths are untested** (no GPU here or on the CI runner). Sam's RTX 3070 test (step 7) is the first real check.
6. **The installed app's UI has not run on Windows yet:** CI builds the installer and smoke-tests the engine bundle, but nobody has clicked through the installed app (WebView2) on Windows, including the recording pictures (asset protocol, scope `$APPLOCALDATA/cache/**`) and "Show the logs folder". Step 7 covers it.
7. **Caption-render tests on Windows CI:** fixed 2026-12-05: `test_captions_render.py` reads `CLIPFORGE_FONTS` (as the engine does), so the next `[win-build]` runs all 9 on the bundled fonts. (Run 4's stdin hang is measured: §5.)
8. **VOD #1 file-name date** is ambiguous (04-12-2024). It only matters for MARK IT matching.
9. **Before Phase 5:** payout platform (does it pay out to Oman?) and the brand name. **Phase 5:** an AMD / Intel test PC, code signing.
10. **Artifact thumbnails:** none set. Sam can set one from each artifact's Share menu.
11. **Verify list** still open in `docs/02`: hotkey swallow · NVIDIA redistribution terms · Qwen3-VL VRAM · AMD/Intel free-VRAM counter · llama-server `--device` flags · `zscale` / `libplacebo` in the LGPL build.
12. **Pin exception:** `pin-project-lite` 0.2.19 (soundness fix; all older 0.2.x yanked). Re-run `tools/win/lock_age.py` after 2026-12-16 and drop the `--allow`.
13. **Windows N editions** need the Media Feature Pack for `h264_mf` when the PC has no NVIDIA / AMD / Intel encoder.
14. **T2 deferred nits:** (a) after a cut the picture runs ~0.06 s behind the clock and jumps a little on Pause: tune `SYNC_S` on the real Windows app (no way to measure it here); (b) moving / trimming a timeline block from the keyboard needs its own spec (today: trim-to-playhead menu, cut / paste at the playhead). (c) small feel items: the words under a pill read clear ~0.4 s after the mouse leaves the preview (250 ms grace + fade); the next clip's trim start zone begins 7 px inside it; the dimmed poster reaches full dim at ~0.3 s; a `clip.preview.cancel` that arrives before its request registered stops nothing (never seen in a real run); the bottom corner handles of a text pushed into the frame's very corner are partly cut by the picture's 18 px rounded corner (the centre still grabs); at 1920×1080 a selected text that covers a whole small pill (aspect, tools) makes it reachable only after deselecting (Esc), as rule 6 says. (d) the press reach around a selected text is 7 px on its right / bottom side and ~8 px on its left / top (browser edge rounding; harmless). (e) at 1280×720 in 9:16 the frame is 0.07–0.27 px taller than its panel (rounding), so the last fraction of a pixel of the bottom reach falls outside it; fix idea: floor the frame size.
15. **Editor speed on first open:** the 540p proxies are built one at a time on demand (CPU here: up to ~94 s for one reply while 9 queue). Measure on the RTX 3070; T6 may pre-build them after a scan.
16. **Text Setting at 1280×800** is 47 px taller than the panel: the cut edge fades and a chevron scrolls to the rest (fits from a 900 px high window).

## 8. Next steps
- **Now (Claude):** T4 (keyframes, zoom punch, speed ramps, effects, stickers, looks, crop) → T5 audio → T6 Auto Montage → T7 installer. Light checks only (Sam).
- **Sam, updater:** GitHub → Settings → Environments → `updates` (deployment branches: `main` only) → secret `CLIPFORGE_UPDATE_SEED` (32+ chars, typed only there) → reply **MERGE**. Then Claude pins the pubkey from the first signed `main` build and asks for GO LIVE.
- **Current installer:** v0.1.30 (T6, all editor phases) https://github.com/alzy1996/clipforge-ai/releases/download/v0.1.30/ClipForge_0.1.30_x64-setup.exe (keep the default install folder; a OneDrive folder is moved to `%LOCALAPPDATA%\ClipForge`). Open T6 items: NVENC chunk stitching on Windows, 2,700-caption case, song-ends path, Crop Done pill over the bottom handle, preview lacks the 9:16 blurred background, looks chunks ~970 kB each.
0. **Sam: try T2** on the demo link (§2) → **T2 OK** (Claude builds T3, then stops) or **ALL PHASES** (Claude builds T3 → T6 without stopping, then T7 installer for the RTX 3070), or `FIX: <what>`.
1. **Sam (step 7), after Sam's GO:** install `v0.1.0-test.16` (link in §2) on the RTX 3070 and use it on a recording → one verdict line, e.g. `INSTALL OK` or `PROBLEM: <screen> – <what happened>`.
2. **Claude, after Sam's verdict:** fix what step 7 finds (and §7 issue 7 in the same `[win-build]` run). Claude merges PR #3 only on Sam's one-word **MERGE**.
3. **Sam:** send **VOD #2**: 20–60 min, your voice on its own mic track, some laughs; say EN / AR / mixed. The VOD #1 WeTransfer link expires **2026-12-06**.
4. **Claude, on VOD #2:** run the full job and build scoreboard #2; measure funny precision against the pass mark (≥ 6 / 10 KEEP); run the first real caption test (EN / AR).
5. **Phase 3** (after App first): kill feed + gamer tag + game ID + DIRECTOR (vision check; first test: it keeps all 10 VOD #1 clips) + MARK IT reader + weight tuning from Sam's labels. Pass mark: ≥ 7 / 10 KEEP (skill + funny) and ≤ 15 min per 3-h VOD on an 8 GB GPU (`docs/01` §9).

## 9. Re-attach in a new session
- **VOD #1:** the WeTransfer link from the chat (expires 2026-12-06), or send the file again.
- **VOD #2**, when ready.
- **The UI reference screenshot** (not stored in the repo; T1 matches it).
- Scratch data (models, job database, renders, screenshots) is lost with the session. Rebuild it with `clipforge models fetch whisper` + a fresh run. Sam's marks stay safe in the scoreboard's database; the installer stays on the GitHub pre-release.
