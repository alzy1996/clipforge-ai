# HANDOFF — ClipForge (latest)

**Updated:** 2026-12-04 · Phase 1 **APPROVED** (2026-12-03) · Phase 2 **APPROVED** (2026-12-04: VOD #1 10 / 10 KEEP, PR #1 merged) · **"App first" APPROVED** (2026-12-04) → building the v0.1 Windows app (`docs/04`: step 2 done, steps 1 + 5 in progress) · **AI credits spent:** 0

## 1. Status

| Step | State |
|---|---|
| Step 0 — 6 decisions | DONE (`docs/01_PRD_Review_v1.md` §0) |
| PRD review v1 | DONE (`docs/01`) |
| Phase 1 — architecture + UI spec (text only) | **APPROVED** 2026-12-03 (`docs/02`, `docs/03`) |
| Phase 1 — clickable UI preview | LIVE (private artifact, link in §2) |
| Phase 2 — Clip Brain v0 (command line) | **APPROVED** 2026-12-04. All 9 steps (`docs/02` §19). VOD #1 → 10 clips, 40 / 40 exports pass QC, **Sam: 10 / 10 KEEP** (pass mark ≥ 6 / 10). PR #1 merged. |
| **App first** — v0.1 Windows app + installer (`docs/04`) | **APPROVED** 2026-12-04 · step 2 **DONE** (engine commands + dev bridge, all unit-tested; VOD #1 run end to end through the app protocol) · step 5 **WRITTEN** (Rust shell, engine bundle + smoke test, Windows CI → private pre-release; Windows type-check clean, first CI run waits for the app shell) · **BUILDING:** step 1 (app shell), then step 3 (screens on the real engine) |
| Phases 3–5 | NOT STARTED. New order (Sam, 2026-12-04): App first → P3 vision → the rest of P4 + P5 (`docs/01` §9). |

## 2. Links
- **Repo (private):** https://github.com/alzy1996/clipforge-ai
- **Work branch:** `claude/sweet-babbage-wxpqth`, restarted from `main` after PR #1. App first work goes here, with its own draft PR.
- **PR #1:** https://github.com/alzy1996/clipforge-ai/pull/1 (Phase 1 docs + Phase 2 engine): **merged into `main`** with a merge commit (all 12 step commits kept) on Sam's one-word **MERGE**, 2026-12-03
- **UI preview (private artifact):** https://claude.ai/artifact/E6fRjVgtHQiVNxhPEHjK86
- **VOD #1 scoreboard (private artifact, KEEP / DELETE):** https://claude.ai/artifact/L2572qFCDdSCGGHeKCDwhw
  - Marks save in its database: collection `labels`, documents `c01`…`c10` = `{rank, clip_id, verdict: keep|delete, reasons[], at}`.
  - Sam's 10 marks (all KEEP, 2026-12-03) are saved there, so they outlive this session's scratch data.
  - Read them with the ArtifactData tool (`list`, collection `labels`). Only the owner / editors can write (rule on `labels`: read view, write admin).
- **Claude session:** https://claude.ai/code/session_01KKPjSWGRDGPX7mcUN7JZnj

## 3. Locked decisions (Sam, Step 0)

| Topic | Decision |
|---|---|
| Repo | Private `alzy1996/clipforge-ai`. Nothing in `alzy1996/10-digitals` (public). |
| Name | "ClipForge" = codename only (name taken). Product name chosen before Phase 5, kept in one content file. |
| Minimum spec | RTX 2070 Super class or newer · ≥ 8 GB VRAM · Windows 10/11 64-bit |
| Test PC | RTX 3070 8 GB · Windows 11 (tier T1) |
| UI | Dark editor layout from Sam's reference (layout + colours only) |
| First game | Helldivers 2 (third person) |
| Languages | English + Arabic (UI + captions) |
| Standing rules from Sam's protocol | No AI music · never speed up clips or voices · −14 LUFS / −1 dBTP · H.264 High, BT.709, source fps, AAC 192k · 9:16 = 1080×1920 |

## 4. Locked so far (Phase 1 APPROVED + Phase 2 measured)

**Architecture**
- App ⇄ engine over stdin/stdout JSON lines (no web server). Engine stdout = protocol only. Protocol in `docs/02` §7.
- The engine is the only SQLite writer (WAL). One GPU stage at a time, each in its own process. Free-VRAM check before every GPU stage.
- Pipeline: INGEST → HEAR → SEE → PICK → WORDS → (DIRECTOR, P3) → SNAP → PREVIEW → REVIEW → RENDER.
  - Resume skips finished stages; `--redo a,b` re-runs those stages and everything after them.
- All tuning lives in profile JSON (`engine/profiles/generic.json`; `helldivers2.json` extends it). Never in code.

**Helldivers 2 profile v1 (measured on VOD #1)**
- HUD events: bot_drop · rare_sample · mission_end (end lines only).
- Death cues: player_down (funny 0.6), teammate_down (funny 0.3).
- Rejected: mc_warning (zone warnings), reinforce_call, plain REINFORCE menu text.
- 9:16 captions sit in the upper band (25 %) so the diver and HUD stay clear (checked on VOD #1 frames).

**WORDS (Whisper large-v3-turbo, faster-whisper 1.2.1)**
- Model `dropbox-dash/faster-whisper-large-v3-turbo`, pinned revision, SHA-256 per file.
- CPU int8 beam 1 here; CUDA int8_float16 / int8 beam 5 on NVIDIA.
- Seed fixed at load (`models.WHISPER_SEED`), so words are repeatable.
- Gate (`tuning.words.gate`): blocklist → same text in ≥ 3 segments → repetition loop → mean word probability < 0.6. A clip needs ≥ 2 kept words.

**Export (RENDER)**
- Encoders: `h264_nvenc` → `h264_amf` → `h264_qsv` → `h264_mf` → `libx264` (dev / CI only). The test encode is cached in `encoders.json`.
- Loudness: gain → 4× oversample → `alimiter` −2.0 dBFS → AAC → measure the encoded file → secant steps → stop at −14 ± 0.5, max 4 passes.
- QC: −14 ± 1 LUFS, TP ≤ −1 dBTP, exact frames.
- 9:16 layouts:
  - A: centre crop (404×720 from 720p, lanczos + unsharp).
  - B: facecam split (later).
  - C: full frame 1080×608 at y 656 over a blurred copy.
- Captions: `.ass` burned with `ass=c.ass:fontsdir=fonts:shaping=complex`, style `Encoding` −1.
  - Arabic burn-in only after `verify_arabic` passes 4 checks (solid alif, joined, RTL, first word on the right); otherwise an `.srt` is written.
- Fonts: Montserrat ExtraBold (EN), Cairo Black / Lalezar (AR), fetched by `tools/fetch_fonts.py` (SHA-256 pinned, OFL, git-ignored).
- File names: `<Game>_<Kind>_<rank>_<mmss>_<fmt>.mp4`, with `_v2` / `_v3` instead of overwriting.

**UI** (`docs/03`)
- Tokens: bg `#141517` · panel `#18191B` · panel-2 `#1D1E20` · raised `#222627` · video `#8A35E4` · audio `#3393AF` · captions `#1D9BC1` · playhead `#FC7827` · button `#FFFFFF`.
- Skill = orange `#FC7827`, funny = yellow `#FFD60A`.
- Fonts: Inter (EN) / Cairo (AR) for the UI.

**10× feature:** MARK IT hotkey (default F9) + marked-only mode.

## 5. Phase 2 results on VOD #1 (measured, `docs/02` §18)
- **Clips:** 10 = 5 funny + 5 skill, 9.3–56.5 s long, spread from 0:16 to 33:22.
- **Time:** ≈ 8 min of compute for 37:13 of video on a 4-core cloud CPU with no GPU.
  - INGEST 5.1 · HEAR 35.8 · SEE 72.1 · PICK 0.1 · WORDS 96.7 · SNAP 0.1 · PREVIEW 3.4 · RENDER A 263.9 / C 241.9 s.
- **QC:** 40 / 40 exports pass (layouts A + C): −14.0 to −13.6 LUFS, true peak −1.9 to −1.7 dBTP, frames exact.
- **Captions:** 0 of 10 clips burned.
  - VOD #1 has no mic; Whisper heard teammates in game chat only.
  - The gate removed 33 segments (20 unsure, 9 repeated, 4 hallucinations). The 8 kept words fall outside the final spans.
- **Arabic bugs found and fixed:** letters drawn as boxes (`subtitles` filter) and the highlighted word on the wrong side (`Encoding` 1). Both are now in the Arabic gate and the tests.
- **Sam's verdict (2026-12-03): 10 / 10 KEEP** (funny 5 / 5, skill 5 / 5, DELETE 0). Pass mark ≥ 6 / 10 met on VOD #1.
- **My frame check was wrong on 4:**
  - I called #4, #5, #9, #2 strong, and #6, #8, #10 (mostly running through fog) and #3 (dark, little motion) weak. Sam kept all 10.
  - So "running only = weak" is not a drop rule. DIRECTOR (P3) must agree with Sam's labels before it drops anything; VOD #1's 10 KEEP clips are its first test set (`docs/02` §20).
- **Tests:** 278 engine unit tests pass (2026-12-04). CI runs them on engine changes (fonts are fetched and cached in CI).

## 6. Method that worked
- **VOD #1 download:** Sam's WeTransfer link. The allow-list got `wetransfer.com` + `download.wetransfer.com` (Sam approved). The file is read-only at `/home/user/clipforge-vods/` (outside both repos; lost when the session ends).
- **Engine runs (dev):**
  - `cd engine && . .venv/bin/activate`, then `export CLIPFORGE_YAMNET_DIR=<data>/models/yamnet`.
  - Run: `clipforge --data-dir <data> run "<vod>" --out <folder> --layout A`. Add `--resume <job> --redo words` etc. to re-run stages.
  - Models: `clipforge --data-dir <data> models status` / `models fetch whisper` (Whisper from Hugging Face; YAMNet converted by `tools/yamnet_to_onnx.py`).
  - Sam's verdicts into the job: `clipforge --data-dir <data> label <job> "KEEP 1 2 4 · DELETE 3 5"` (VOD #1 job: `j_4968e5f1a9ef`, scratch data only).
- **Measure, don't guess:** every number in `docs/02` §18 / §20 comes from a run, a probe script or rendered frames. Looking at real rendered frames found the Arabic word-order bug that the tests had missed.
- **Scoreboard:**
  - `tools/scoreboard/prep_board.py` (read-only on the job) makes the preview copies, posters and `scoreboard.html`.
  - Publish privately in ≤ 64 MB parts with the `db` + `user` capabilities; details are in the script's header.
  - `vod1_extra.json` holds the VOD #1 measured extras and page words.
- **Browser UI on the real engine (dev only):** `engine/.venv/bin/python tools/dev_bridge.py --data-dir <data> --media-root <vod folder> --media-root <export folder> --pick-video <vod> --pick-folder <export folder>`. It runs the engine and serves `ws://127.0.0.1:8792/engine` + `/media` (Range) for the app's dev transport. Only the vite origins (`localhost:5173` / `:4173`) and Host `127.0.0.1` / `localhost` are let in.
- **Windows build (step 5):**
  - Folders: program `%LOCALAPPDATA%\ClipForge` (per-user NSIS), data `%LOCALAPPDATA%\com.tendigital.clipforge` (= Tauri identifier = engine `--data-dir`).
  - `python3.12 tools/win/build_bundle.py --out <dir> --yamnet <yamnet dir> --fonts engine/assets/fonts` makes the bundle (works on Linux too: 5,693 files, 686 MB, about 25 s with a warm cache).
  - `python3 tools/win/smoke_bundle.py --bundle <dir> --host-tools` tries the smoke test on Linux (the ffmpeg checks then fail on purpose: the host ffmpeg is GPL).
  - Rust: `cd app/src-tauri && cargo check --target x86_64-pc-windows-msvc --locked` (needs `app/dist/index.html` and `engine-dist/launch.json` placeholders, both git-ignored).
  - Pins: every dependency ≥ 14 days old. `python3 tools/win/lock_age.py app/src-tauri/Cargo.lock --cutoff <date> --allow pin-project-lite@0.2.19` (the one exception, `docs/02` §20) and `python3 tools/win/lock_age.py app/package-lock.json --cutoff <date>`. A new npm lock: move the old one away, then `npm install --before=<date> --package-lock-only`.
  - CI: a push whose commit message contains `[win-build]` runs `.github/workflows/windows-build.yml` → private pre-release `v0.1.0-test.<run>`.
- **Earlier methods** (keyframe scan with passthrough, loudness test, YAMNet level check at −35 LUFS, OCR text-presence trigger): `docs/02` §18–§20.

## 7. Open issues
1. **Merge rule:** every PR merges only on Sam's one-word **MERGE** (PR #1 merged 2026-12-03).
2. **No DELETE examples yet:** VOD #1 is all KEEP, so the P3 weight tuning (precision@10) has nothing to push down. It needs VOD #2's marks.
3. **VOD #2 with Sam's voice on its own mic track** is needed. Funny detection, captions and the Arabic caption test can't be judged on VOD #1.
   - VOD #1's mic track (track 2) was silent, so Sam checks the recorder's separate-mic-track setting first.
4. **720p sources look soft in 9:16** (×2.67). Layout C keeps more detail; the UI warns before export.
5. **CUDA / NVENC paths are untested** (no GPU here). The first run on Sam's RTX 3070 measures them.
6. **Windows LGPL ffmpeg build** (BtbN 8.1 `lgpl-shared`): the smoke test checks its licence flags, the four hardware encoders, and renders Arabic through libass. First real check = the first Windows CI run. On a PC without NVIDIA / AMD / Intel encoders it needs Media Foundation (missing on Windows N without the Media Feature Pack).
7. **VOD #1 file-name date** is ambiguous (04-12-2024). It only matters for MARK IT matching.
8. **Before Phase 5:** payout platform (does it pay out to Oman?) and the brand name. **Phase 5:** an AMD / Intel test PC.
9. **Artifact thumbnails:** none set. Sam can set one from each artifact's Share menu.
10. **Verify list** still open in `docs/02`: hotkey swallow · NVIDIA redistribution terms · Qwen3-VL VRAM · AMD/Intel free-VRAM counter · llama-server `--device` flags · `zscale` / `libplacebo` in the LGPL build.
11. **App first risks** (`docs/04` §5):
    - No Windows PC or GPU here.
    - The installer is unsigned (SmartScreen warning).
    - First launch downloads about 2.2 GB, measured: Whisper 1,622 MB + cuBLAS 553 MB (2 DLLs kept). cuDNN is not needed: the CTranslate2 4.9.0 Windows build never loads it.
    - GitHub Actions minutes.
    - The engine ships as portable CPython 3.12 (Nuitka comes in P5).
12. **Pin exception:** `pin-project-lite` 0.2.19 is 2 days old (soundness fix; all older 0.2.x yanked). Re-run `tools/win/lock_age.py` after 2026-12-16 and drop the `--allow`.
13. **First Windows CI run** costs about 25–35 min × 2 (Windows rate). Report the minutes used after it.

## 8. Next steps
1. ~~**Sam:** mark the 10 VOD #1 clips~~ **DONE** 2026-12-03: all 10 KEEP (on the page + pasted in chat; also stored in the job with `clipforge label`).
2. **Sam:** send **VOD #2**: 20–60 min, your voice on its own mic track, some laughs; say EN / AR / mixed. The VOD #1 WeTransfer link expires **2026-12-06**.
3. ~~**Sam:** APPROVED the App first plan~~ **DONE** 2026-12-04. (~~APPROVED Phase 2~~ done 2026-12-04 · ~~MERGE PR #1~~ done 2026-12-03.)
4. **Claude (in progress):** App first steps 1–7 (`docs/04` §3). Step 2 done (contract: `docs/02` §7.1, real VOD #1 replies: `app/src/engine/fixtures/vod1_samples.json`). Step 5 written (Rust shell + bundle + CI). Step 1 app shell in progress (UI agent, branch `ui-work`); once merged → first `[win-build]` run. Then screens on the real engine with screenshots EN + AR, owner review, and Sam's test on his RTX 3070.
5. **Claude, on VOD #2:**
   - Run the full job and build scoreboard #2.
   - Measure funny precision against the pass mark (≥ 6/10 KEEP).
   - Run the first real caption test (EN / AR).
6. **Phase 3** (after App first): kill feed + gamer tag + game ID + DIRECTOR (vision check; first test: it keeps all 10 VOD #1 clips) + MARK IT reader + weight tuning from Sam's labels. Pass mark: ≥ 7 / 10 KEEP (skill + funny) and ≤ 15 min per 3-h VOD on an 8 GB GPU (`docs/01` §9).

## 9. Re-attach in a new session
- **VOD #1:** the WeTransfer link from the chat (expires 2026-12-06), or send the file again.
- **VOD #2**, when ready.
- **The UI reference screenshot** (not stored in the repo).
- Scratch data (models, job database, renders) is lost with the session. Rebuild it with `clipforge models fetch whisper` + a fresh run. Sam's marks stay safe in the scoreboard's database.
