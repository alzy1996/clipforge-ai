# ClipForge — Phase 1 Architecture (v1.2)

**Date:** 2026-12-03 · **Phase:** 2 of 5 built · **Version:** v1.2 (Phase 2 measurements — §18, §20) · **Status:** Phase 1 APPROVED · Phase 2 waiting for Sam's KEEP / DELETE + MERGE
**Type:** text only — no product code is written in Phase 1.
**Reads with:** `01_PRD_Review_v1.md` (why each fix exists) · `03_Phase1_UI_Spec.md` (screens).

> "ClipForge" is a codename (the name is taken — review S2). The product name lives in ONE content file.

---

## 0. TL;DR

- **App:** Tauri v2 + React. It talks to a Python **engine** over stdin/stdout (JSON lines). No web server, no ports, no CORS.
- **Engine:** it runs the pipeline **INGEST → HEAR → SEE → PICK → WORDS → DIRECTOR → SNAP → PREVIEW**, then the user REVIEWs, then RENDER.
- **GPU:** one GPU stage at a time, and each stage runs in its own process. When that process exits, its VRAM is free again, so stages never stack up in video memory. Before each GPU stage the engine checks the PC's free VRAM (a running game counts); if it is too low, the job pauses and asks instead of failing.
- **Audio first:** sound (laughs, screams, loud spikes) and HUD text pick ~10–20 windows. Only those windows go to Whisper and the vision AI. Measured in P2: Whisper heard 359 s of the 37:13 VOD #1 (16 %, ≈ 6× less than all of it). The vision AI share is measured in P3.
- **Scoring:** every signal is defined 0–1 with exact math (§5). Weights live in per-game JSON, never in code. The weights are tuned on Sam's KEEP/DELETE labels, and the score that counts is **precision@10**.
- **Data:** SQLite (WAL) with the engine as the only writer. Every cut is stored in VOD time, so trims never break captions. What the user sets is never overwritten.
- **10× feature, MARK IT:** a hotkey while playing guarantees a clip. "Marked-only" mode gives clips in ~1–2 min (estimate).
- **Measured on VOD #1 (§18):**
  - 720p30, keyframe every 1.0 s over the whole file (CFR), so a keyframe-only scan gives ~1 fps — it needs `-fps_mode passthrough` (§4.3).
  - No usable mic track, so funny tuning needs **VOD #2 with Sam's voice**.
  - 720p makes the 9:16 output soft (2.67× upscale).
- **Phase 2 result (§18, §19):** the command-line engine turns VOD #1 into 10 clips (5 funny + 5 skill) in ≈ 8 min of compute on a 4-core cloud CPU with no GPU.
  - 40 exports (2 formats × layouts A and C) all pass QC: −14.0 to −13.6 LUFS, true peak −1.9 to −1.7 dBTP, exact frame counts.
  - Captions: 0 of 10 clips got burned captions. VOD #1 has only teammates in game chat, and the WORDS gate (§4.5) drops what Whisper is unsure of.
  - Arabic captions: two bugs found and fixed before any real use (letters drawn as boxes; highlighted word on the wrong side). Both are now checked before every Arabic burn-in (§12, §20).
  - **Sam's verdict: 10 / 10 KEEP** (funny 5 / 5, skill 5 / 5), above the ≥ 6 / 10 pass mark. VOD #1 has no voice on it, so VOD #2 is still the real funny + caption test (§19).

---

## 1. Decisions locked in Step 0

| # | Decision | Answer |
|---|---|---|
| 1 | Repo | NEW private repo `alzy1996/clipforge-ai`. Nothing goes into `alzy1996/10-digitals` (public). |
| 2 | Minimum spec | RTX 2070 Super class or newer · **≥ 8 GB VRAM** · Windows 10/11 64-bit |
| 3 | Test PC | RTX 3070 8 GB · Windows 11 → tier **T1** (§6) |
| 4 | UI | Dark video-editor layout from Sam's reference image (layout + colours only; nothing copied, image not committed) |
| 5 | First game | Helldivers 2 (third-person co-op) · test VOD #1 received 2026-12-03 |
| 6 | Languages | **EN + AR**: UI (RTL mirror) and captions (Whisper transcribes what is spoken) |

---

## 2. Architecture map

```
┌───────────────────────────── ClipForge app (Tauri v2) ─────────────────────────────┐
│  React UI (WebView2)                    Rust core                                  │
│  screens · timeline · strings.json  ⇄   relays commands/events to the engine        │
│  plays proxy MP4s via asset://          MARK IT hotkey → marks.jsonl (append only)  │
│                                         tray · single instance                      │
└───────────────────────────────────────────┬────────────────────────────────────────┘
                                            │ stdin / stdout · JSON lines · UTF-8
                                            │ engine runs inside a Windows Job Object
                                            ▼
┌──────── engine: portable CPython 3.12 · python -m clipforge_engine (Nuitka: P5) ───┐
│  protocol loop · work queue (1 heavy task at a time) · SQLite (ONLY writer)        │
│  INGEST → HEAR → SEE → PICK → WORDS → DIRECTOR → SNAP → PREVIEW ┊ REVIEW ┊ RENDER  │
└──────┬──────────────────────────┬─────────────────────────────┬────────────────────┘
       │                          │                             │
 clipforge-ffmpeg.exe       whisper worker                clipforge-llm.exe
 clipforge-ffprobe.exe      (same engine Python,          (llama-server, Vulkan build)
 decode · frames · encode   --worker whisper;             127.0.0.1 · random port
 NVENC → AMF → QSV → MF     exits → VRAM freed)           + random API key · per job
                                                          · killed in finally

 %LOCALAPPDATA%\com.tendigital.clipforge\   data: clipforge.db · models\ · cache\<vod> · marks\ · logs\
 %LOCALAPPDATA%\ClipForge\                  program: ClipForge.exe · engine\ (per-user install)
```

How the PRD's 6 agents map to these stages (nothing is lost):

| PRD agent | Now |
|---|---|
| 1 Ingest & Orchestrator | INGEST + HEAR + SEE (inactive parts) + work queue |
| 2 Game Classifier | INGEST (file/folder name) → DIRECTOR game ID only if unknown (P3) |
| 3 Hype & Skill | SEE (HUD OCR events, kill feed in P3) + skill score |
| 4 Comedy & Reaction | HEAR (laugh/scream/contrast) + WORDS + funny score |
| 5 Director & Scoring | PICK + DIRECTOR + SNAP |
| 6 Auto-Editor & Renderer | PREVIEW + RENDER |

---

## 3. Processes & lifecycle

| Rule | How |
|---|---|
| App ↔ engine without HTTP | The Rust core starts the engine itself (`std::process::Command`, pipes) from the engine bundle shipped as app resources (`<install>\engine\`, started the way its `launch.json` says: portable CPython 3.12 with `-I -u -X utf8 -m clipforge_engine --data-dir <data>`) — no Tauri shell plugin. JSON lines both ways (review fix B1). No other program can drive the engine. |
| Engine can't outlive the app | Rust core creates a **Job Object** (`KILL_ON_JOB_CLOSE`), starts the engine with `CREATE_NO_WINDOW`, assigns it to the job **before** the `hello` handshake. The engine starts no child process before `hello` → no race. Every child the engine starts (ffmpeg, whisper worker, llama-server) inherits the job. App closes or crashes → all die. |
| Second safety layer | stdin EOF (parent gone) → engine stops children and exits within 2 s. |
| The app itself is NOT in the job | So a video player the user opens from ClipForge is not killed when ClipForge closes. |
| stdin / stdout = protocol only | At start (`stdio.py`, before any thread or library) the engine keeps private copies of fd 0 and fd 1 for the protocol, points fd 1 at stderr and fd 0 at NUL, and on Windows sets the process's standard input handle to NUL. Any stray `print` from a library goes to the log, never into the protocol. Nothing else can touch the command pipe. On Windows, while the main thread waits in a read of that pipe, `PeekNamedPipe` and the C runtime's `fstat(0)` on it wait until the read returns, and so does numpy's first import (measured in Windows CI run 11). In run 4 that left the first commands to load numpy unanswered (see the decision log). Children inherit NUL as stdin. |
| Stuck command | A command still running after 120 s puts every thread's stack in the engine log, once ("Export logs" carries it). Jobs and exports run on the heavy lane, not on command threads. |
| Logs | Engine → `logs\engine-YYYYMMDD.log` (7 days). Rust core captures engine stderr (Python tracebacks) into `logs\app-YYYYMMDD.log`. |
| Hung engine | The engine sends `engine.heartbeat` every 5 s, idle too (§7.1). No line from the engine for 60 s → Rust core calls `TerminateJobObject` (the engine and all its children die together), creates a NEW Job Object, starts the engine again, and the job resumes (§13). 3 restarts within 60 s → the core stops trying and the app shows a Restart button. Exit code 0 (asked to stop) or 2 (start-up error, `engine.fatal`) is never restarted automatically. |
| llama-server | Started only in DIRECTOR. `-m <model.gguf> --mmproj <mmproj.gguf> -ngl 99 --device <dGPU> --host 127.0.0.1 --port <free port> --api-key <random 32 bytes> -c 4096 --parallel 1`. `--device` names the discrete GPU from `--list-devices`, so an integrated GPU is never used (flag names checked against the pinned build in P3). Poll `/health` (timeout 120 s). `finally`: terminate → wait 5 s → kill. |
| Whisper | P3: `<engine python> -m clipforge_engine --worker whisper <task.json>` child process (v0.1 runs WORDS in-process). Loads the model once, does all windows, writes JSON, exits → CUDA memory returned. |
| ffmpeg / ffprobe | One subprocess per operation, args as a list (never a shell string), `-nostdin -hide_banner`, progress read from ffmpeg's own pipe. Unique exe names (review fix B3). Every child (ffmpeg, ffprobe, nvidia-smi) starts through `procs.CancelToken`: `CREATE_NO_WINDOW`, stdin NUL, cancel-aware, and at most 5 s of waiting after a kill. |
| Work queue | **Heavy lane:** jobs + exports, one at a time (GPU). **Light lane:** proxy/thumbnail regeneration and words for a trim extension; runs between heavy steps. The UI shows the queue position: `queue_position` (from `job.start`, `job.resume`, `job.status`, `export.start`) is 0 when the item runs now and n when it is n-th in line; the UI shows "queued" only for n > 0. |
| Cancel | Flag + terminate the current child process → stage marked `cancelled`, partial files deleted. |
| Resume | Each stage writes its artifact to `tmp\` then renames it into place (atomic) and records a `stage_runs` row. On restart, finished stages with a valid artifact are skipped. |
| User files | VODs are **read-only**. The engine never writes, moves or renames them. |

---

## 4. Pipeline stages

| # | Stage | What it does | Runs on | Output | Built in | KPI |
|---|---|---|---|---|---|---|
| 1 | INGEST | probe, fingerprint, audio track roles, game from file name, OBS chapters, still-recording check | CPU | `probe.json` + `vods` row | P2 | accuracy |
| 2 | HEAR | ONE audio decode → YAMNet sound groups + momentary loudness | CPU | `hear.npz` | P2 | speed |
| 3 | SEE | keyframes → motion, black/frozen parts, HUD text events | GPU decode + CPU | `see.npz`, `ocr.jsonl` | P2 basic · P3 kill feed | accuracy |
| 4 | PICK | anchors → windows → scores (§5) → top N | CPU | candidate clips | P2 | accuracy |
| 5 | WORDS | Whisper on candidate windows only | GPU (NVIDIA) or CPU | `words\<clip>.json` | P2 | speed |
| 6 | DIRECTOR | vision AI: keep/drop, skill/funny, title; game ID if unknown | GPU (Vulkan) | `director.json` | P3 | accuracy |
| 7 | SNAP | cuts land on silence / sentence ends; tail follows the laugh | CPU | final in/out | P2 | accuracy |
| 8 | PREVIEW | 540p proxy MP4s, thumbnails, waveforms | GPU encode | `proxies\` | P2 thumbs · P4 proxies | speed |
| 9 | REVIEW | user trims, edits words, keeps/deletes | UI | clip updates | P4 (P2 = scoreboard) | accuracy |
| 10 | RENDER | 16:9 + 9:16, word captions, −14 LUFS | GPU encode | MP4 files | P2 | speed |

### 4.1 INGEST
- `ffprobe` gives duration, streams, `avg_frame_rate` vs `r_frame_rate` (VFR check), audio tracks and chapters (OBS markers).
- **Still recording?**
  - Signs: file size changes within 2 s, the file is locked, or the `moov`/index is missing.
  - Result: error `VOD_STILL_RECORDING`.
- **Fingerprint** = SHA-256 of (size + first, middle and last 1 MiB).
  - Used as the cache folder name, for duplicate detection, and as the label key.
- **Audio track roles**, using 3 × 60 s samples per track:
  - `silent`: integrated < −60 LUFS.
  - `duplicate`: same loudness stats and waveform correlation > 0.95 with another track.
  - `mic`: speech-dominant. High YAMNet "Speech" share and few game-sound classes.
  - `game` / `mix`: everything else.
  - If unsure, the Job sheet asks once, with a 5-s sample per track. The answer is remembered per track-layout signature.
- **Game from file name or folder:** profile `match.filename` regexes (e.g. `(?i)hell\s*divers\s*(2|ii)`).
  - On a hit: source = `filename`, confidence 1.0.
  - No match: VLM (P3), then the manual dropdown.
- **Recording start time:** used by MARK IT (§11).

### 4.2 HEAR (CPU)
- **Track choice:**
  - If there is a mic track: decode the mic for laugh/scream/contrast, and the game track for explosion/gunfire. Game sounds can't fake a laugh.
  - Otherwise: decode the mix (VOD #1).
- **Analysis level:** YAMNet scores change with input level. So the 16 kHz feed gets one fixed gain that puts the track at about **−35 LUFS** (from INGEST's sample loudness; profile `tuning.analysis_lufs`, gain capped at ±`analysis_gain_max_db` = 30 dB). Measured in P2 (§20): laughs over game audio score best with the mix at −45…−35 LUFS and 20–25 % lower at −23 (false laughs double), laughs alone are flat from −40 to −23, explosions need ≥ −40. VOD #1 (−35.6 LUFS sampled) gets +0.6 dB. Loudness signals (M, loud, contrast) use the un-gained track; they are relative dB anyway.
- **One ffmpeg decode per track** feeds two outputs:
  - 16 kHz mono float32 PCM → **YAMNet** (ONNX).
    - Frames are 0.96 s with a 0.48 s hop, 521 class scores per frame.
  - `ebur128` → **momentary loudness M(t)** (400 ms window) every 100 ms.
- **Sound groups:** group score = max of its member classes. The class names come from YAMNet's class map, are verified in P2, and live in config.

  | Group | YAMNet classes |
  |---|---|
  | laugh | Laughter · Baby laughter · Giggle · Snicker · Belly laugh · Chuckle, chortle |
  | scream | Screaming · Shout · Yell · Bellow · Whoop |
  | cheer | Cheering · Applause · Crowd |
  | explosion | Explosion · Boom |
  | gunfire | Gunshot, gunfire · Machine gun · Fusillade · Artillery fire · Cap gun |
  | speech | Speech · Conversation · Narration, monologue |

- **VAD** runs only on candidate windows, via the Silero VAD that ships inside faster-whisper (verified in P2: faster-whisper 1.2.1 bundles `silero_vad_v6.onnx`). It is not run on the whole VOD.
- **Output `hear.npz`:**
  - Arrays: hop times, group scores (float16), loudness times, M (float32).
  - Size: < 1 MB per 3 h.
  - No WAV is cached. Whisper re-cuts audio straight from the VOD, which saves ~350 MB per 3 h.

### 4.3 SEE (GPU decode + CPU)
- **Decode keyframes only** (`-skip_frame nokey` + `-fps_mode passthrough`) when the max keyframe gap is ≤ 2 s.
  - `-fps_mode passthrough` is required. Without it ffmpeg pads the output back to the source rate (measured on VOD #1: 599 frames out for 20 s instead of 20).
  - Frame times come from packet timestamps: ffprobe packets with the `K` flag (or `showinfo`), matched in order.
  - VOD #1: gap 1.0 s in the first 120 s → ~1 fps (full-file check in P2).
  - Otherwise use `fps=1` (full decode, slower).
- **Pack each keyframe into one small frame inside ffmpeg:**
  - Contents: a 320×180 grey thumbnail + every profile ROI cropped at full resolution, stacked into one frame.
  - Everything goes down one pipe, so 4K stays cheap.
- **Motion** = mean |thumbnail − previous thumbnail| (0–255).
- **Inactive parts**, saved to `segments` (start values in profile `tuning.inactive`):
  - black: mean luma < 0.07 and std < 0.03, on a 0–1 scale.
  - frozen: motion < 0.5 for ≥ 3 s.
  - menu/lobby detection: P3, using the VLM on samples.
- **HUD OCR**, per profile ROI (P2, measured — the change + stable gate missed most cues, §20):
  - ROI crops are scaled to a **720p reference** inside ffmpeg (`ocr.ref_height`), so every threshold holds at any resolution.
  - **Text present** = share of pixels with an edge ≥ `ocr.edge_min` (60, max of |∂x|, |∂y|) is ≥ the ROI's `ocr.text_on` (HD2: banner 0.06 · comms 0.015 · pickup 0.03 · world 0.008).
  - **OCR with RapidOCR** (CPU, grey, no angle classifier, detection side 160) when text appears, then every `ocr.refresh_s` (5 s) while it stays.
  - The text is matched against the profile's event regexes (+ optional `exclude`) → `events`; hits of one event within `ocr.event_merge_s` (10 s) merge.
  - Budget: ≤ 3,000 OCR calls per 3 h VOD (`ocr.max_calls_per_3h`). VOD #1: 586 calls (budget 621), SEE 72 s for 37 min.
  - The OCR is off for a VOD that isn't 16:9 (ROIs are measured on 16:9).
- **P3 kill feed:** kill-feed ROI → OCR → fuzzy match of the player's in-game name (typed once; similarity ≥ 0.8) → only **YOUR** kills count (fix B7).

### 4.4 PICK (CPU)
1. **Anchors:**
   - Local maxima of each signal above its threshold, non-max suppression ±5 s.
   - Thresholds: audio groups and action ≥ 0.35 · contrast ≥ 0.30 · loud ≥ 0.40 · every HUD event with weight > 0 · every kill · every mark (always).
   - At a single time t, "loud" and "contrast" use the same formulas as §5, evaluated at t instead of over a window.
2. **Window per anchor** = [t − pre, t + post], with pre/post from the profile:

   | Anchor | pre s | post s |
   |---|---|---|
   | laugh · scream | 10 | 5 |
   | contrast | 8 | 6 |
   | loud · action | 6 | 6 |
   | kill | 4 | 4 |
   | HUD event | per event (e.g. bot_drop 2 / 20) | |
   | **mark (MARK IT)** | **25** | **5** |

3. **Merge** windows that overlap or have a gap < 3 s. Max length 60 s: a longer merge is split around its two highest anchors. Min length 6 s: shorter windows are widened evenly.
   - **Settle (P2):** widened neighbours that overlap merge when the result is ≤ 60 s, else they meet halfway through the overlap. No two windows share a second (VOD #1 before: 56 of 130 neighbours overlapped).
4. **Drop** windows with > 50 % inactive time. Marks are never dropped.
5. **Score** with §5 → keep the top **N = clamp(⌈8 × hours⌉, 10, 20)** + ALL marks.
   - **Mode "both" (P2):** half the slots (`pick.both_funny_share` = 0.5, rounded up) go to windows with **funny evidence** — a laugh / scream / contrast anchor or a funny HUD event — ranked by S_funny. The rest go to all other windows, ranked by S_skill. A short funny list gives its slots to skill.
   - **Funny clip = the funny part (P2):** a funny clip exports the union of its funny anchors' own spans (laugh 10 s / 5 s, death 15 s / 5 s), ≥ 6 s, inside the window — not the whole window (VOD #1: one laugh had merged into a 59-s fight).
   - **Rank order:** marks, then funny 1, skill 1, funny 2, skill 2 … A clip's kind and S_pre are its slot's.
   - `pick_<job>.json` keeps EVERY window with both scores and its funny view, for the weight search.
   - A re-run keeps what the user set: a user-touched clip is updated in place when a new clip matches it (IoU ≥ 0.5), else kept unranked. Engine-only clips are replaced.
6. **Diversity:** max 3 clips per 5-min block (knob; marks exempt).

### 4.5 WORDS (GPU on NVIDIA, else CPU)
- **Model:** faster-whisper **large-v3-turbo**: the CTranslate2 conversion `dropbox-dash/faster-whisper-large-v3-turbo` at a pinned revision (MIT, 1.62 GB). Every file is SHA-256 checked, and the download resumes (`models.py`). Options: `word_timestamps=True`, `vad_filter=True`, `condition_on_previous_text=False`.
- **Device:**
  - NVIDIA with the "speed pack" (CUDA libs) installed: CUDA. The compute type comes from `ctranslate2.get_supported_compute_types("cuda")`: int8_float16 when listed, else int8 (e.g. older Pascal 8 GB cards).
  - Otherwise: CPU int8.
  - Beam: 5 on GPU, 1 on CPU (knob).
- **Range per clip:** [in − 3 s, out + 8 s] around PICK's span and the user's trim. This covers every move SNAP can make.
- **Skip** a window when fewer than 5 % of its YAMNet hops hear speech ≥ 0.3 (`tuning.words.speech_skip`, `speech_hop_min`). Captions are off for that clip.
- **Language:**
  - Setting: Auto / English / Arabic.
  - Auto detects once on the earliest clip with speech (argmax over EN / AR). The result is locked for the job (`caption_lang_locked` in the job options), so there is no flip-flopping.
  - VOD #1: ar 0.71 vs en 0.23 on the first clip. A per-clip check gave Arabic on all 10 clips (0.62–0.99), so the lock was right: the voices are teammates speaking Gulf Arabic in the game's voice chat.
- **Gate (`tuning.words.gate`, added in P2):** a Whisper segment becomes caption words only when all four hold:
  1. It contains no known Whisper hallucination. The blocklist holds subtitle credits and outros such as "المترجم…", "ترجمة نانسي قنقر" and "thanks for watching". Matching ignores Arabic marks and letter variants.
  2. Its text does not come back in ≥ 3 segments of the same clip. That is a decode loop: on VOD #1, "يجب أن تأتي معي" appeared 3 times where other decodes of the same audio said "تباً!" and "مرحباً".
  3. It is not a repetition loop inside itself (≥ 4 words with one word ≥ 50 % of them).
  4. Its mean word probability is ≥ 0.6.
  - A clip with fewer than 2 kept words gets captions off.
  - Rejected segments stay in `words_<job>.json` with the reason. Nothing is silently lost.
  - `captions_on` is decided on the WORDS range ([in − 3 s, out + 8 s]). RENDER burns only the kept words inside the final span and reports the real status per export (`burned` / `srt` / `none`). On VOD #1, clip 3 kept a 7-word sentence that starts 5 s after its end, so nothing was burned.
  - Measured on VOD #1 (game mix, no mic): garbage lines scored 0.12–0.47, "المترجم…" 0.49, and the best real lines 0.63–0.81.
  - Two hallucinations scored above 0.6 ("ترجمة نانسي قنقر" 0.72, "المترجم للقناة" 0.61), so only the blocklist stops them.
  - faster-whisper's avg_logprob, no_speech and compression ratio belong to the whole 30-s decode window (every segment in it gets the same value), so the gate uses word probabilities instead.
  - A per-segment language check was tested and rejected. On 1–3-s segments Whisper's language ID flips with ±0.5 s of padding (ar 0.54 ↔ 0.94; en 0.25 ↔ ar 0.76).
- **Repeatable:** Whisper's temperature fallback samples at random. The CTranslate2 seed is fixed when the model loads, and two separate processes gave identical words (verified).
- **Word times** are stored in **VOD time**.
- **Arabic (Gulf dialect) accuracy** is tested on a VOD with Arabic voice. If it's poor, AR captions ship as "beta".
  - VOD #1 only has teammates over in-game chat (no mic), and Whisper is unsure of them. The real test is VOD #2 with Sam's mic.
- **CPU speed** (cloud box, 4 CPUs, int8, beam 1): 10 clips = 359 s of audio. First run 134 s (RTF 0.37, 0.10–0.91 per clip); final run with the seed fixed 90.4 s (RTF 0.25, 0.09–0.65 per clip). The model loads in 4.7 s.
- **CPU vs speed pack:**
  - P2 measures CPU speed on Sam's PC.
  - If CPU is too slow and the speed pack is too big, switch WORDS to whisper.cpp (Vulkan) after a timestamp-accuracy bake-off.

### 4.6 DIRECTOR (P3 · GPU · llama-server Vulkan)
- **Only for the top-N candidates.**
- **Input per clip:**
  - 3 JPEG frames, 640 px wide, at t_a − 1.5 s, t_a and t_a + 1.5 s.
  - The window transcript (≤ 400 chars), the top 3 signals and the game title.
- **Output** is enforced with a JSON schema: `{"keep": bool, "kind": "skill|funny|other", "vlm_score": 0–1, "title": "≤60 chars", "hook": "≤80 chars", "reason": "≤120 chars"}`. `kind` is stored in `clips.vlm_kind`. It never changes the clip's own `kind`; "Why this clip?" shows both.
- **Titles/hooks:** English in v1. Arabic titles are tested in P3 because the 4B model's Arabic quality is unverified.
- **Game ID (only if INGEST failed):**
  - 6 frames from active parts → `{game, confidence}`.
  - Accepted only if it matches a known profile with confidence ≥ 0.7.
  - Otherwise the user picks; default `generic`.
- **Failures:**
  - Timeout is 60 s per call. A clip whose call fails keeps S_pre.
  - If the server fails to start (e.g. old driver) → `DRIVER_OLD` warning, and every clip keeps S_pre. The job never dies here.

### 4.7 SNAP (CPU)
All numbers below are start values in profile `tuning.snap`.
- **Silence** = Silero VAD non-speech (fine settings, `tuning.words.vad`) AND momentary loudness M below the baseline B, for ≥ 0.3 s.
  - M is a 400-ms window ending at t, so it stands for t − 0.2 s.
  - Voice track = the mic, else the mix.
- **In-point:** kept if it already sits in a silence. Otherwise it moves to the middle of the nearest silence inside [in − 2 s, in + 1 s]. Never inside a word (it moves to the word's start).
- **Out-point:**
  1. At least 0.4 s after the last word that starts before out. If that word's sentence (its Whisper segment) ends within 6 s (`speech_max_extend_s`), out waits for the end of the sentence.
  2. If a laugh or scream is still running (max of s_laugh / s_scream ≥ 0.2), extend until it stays < 0.2 for 1 s (max +6 s).
  3. Then move to the nearest silence in [out, out + 2 s].
  4. Never inside a word.
- **Repeatable:** PICK's own span is stored (`pick_span`), so a re-run snaps from the same start.
- **Frame alignment:** in and out are rounded to frame boundaries.
- **User trims are never re-snapped.**

### 4.8 PREVIEW (GPU encode)
- **Thumbnail** 320×180 JPG at the anchor (clamped into the clip). Built in P2.
- **Waveform JSON:** peak per 20 ms of the mic (or mix) over [in − 10 s, out + 10 s]. Built in P2.
- **Proxy:** [in − 10 s, out + 10 s], 960×540, H.264, keyframe every 0.5 s (smooth scrubbing), AAC 128 kbps, mixed audio.
  - Fixes WebView2 not playing MKV/HEVC/multi-track (B4).
  - Built in **P4**, together with the Review screen that plays it. Nothing reads it before then, so P2 does not spend the encode time.
- **Made only for final candidates**, after DIRECTOR.

### 4.9 RENDER (GPU encode)
- Per clip, the loudness passes run first on audio-only encodes (fast). Then one ffmpeg run per format reuses the chosen gain. Full spec in §12.
- v1 said one run with `split` for both formats. Separate runs keep each file's QC apart and let one failed format be redone alone.

---

## 5. Scoring math (fix B13)

All signals are **0–1**. Times are in seconds of VOD time. `clip(x, 0, 1)` caps x between 0 and 1.

```
INPUTS
  p_g(t)   YAMNet group score, hop 0.48 s, g ∈ {laugh, scream, cheer, explosion, gunfire, speech}
  M(t)     momentary loudness in LUFS, every 0.1 s
  mot(t)   motion per keyframe (0–255)

AUDIO GROUP SIGNAL
  base_g(t) = median of p_g over [t − 150 s, t + 150 s]          ← local baseline
  s_g(t)    = clip( (p_g(t) − base_g(t) − a_g) / d_g , 0, 1 )    ← a_g noise margin, d_g full-scale lift
  g(W)      = mean of the 3 highest s_g(t) inside window W        ← ≈1.4 s sustained, kills 1-hop blips

LOUDNESS SPIKE
  B(t)      = median of M over [t − 60 s, t + 60 s]  (frames below −70 LUFS ignored)
  loud(t)   = clip( (M(t) − B(t) − 3) / 12 , 0, 1 )       ← anchors only: +3 dB → 0 · +15 dB → 1
  x(W)      = max over W of (M(t) − B(t))
  loud(W)   = 0 if x(W) < +3 dB, else percentile rank of x(W) among the same max of every
              ACTIVE 10-s block of this VOD                ← P2: the +3/12 scale saturated (§20)

CONTRAST (calm → outburst of YOUR voice), at anchor t_a — MIC TRACK ONLY (P2, §20)
  before    = mean M over [t_a − 6 s, t_a − 1 s]
  after     = max  M over [t_a, t_a + 3 s]
  contrast  = clip( (after − before − 4) / 12 , 0, 1 )                   +4 dB → 0 · +16 dB → 1
  anchor    = the loudest moment of the after-span (the outburst itself, not up to 3 s before it)
  no mic track → contrast cannot fire (re-scaled away)

ACTION (fight intensity, game track or mix)
  action(W) = mean of the 3 highest max(s_explosion(t), s_gunfire(t)) inside W

MOTION
  motion(W) = percentile rank of mean(mot) over W among all ACTIVE 10-s blocks of this VOD

HUD EVENT
  event_s(W) = max weight of matched "skill" HUD events inside W   (0 if none)
  event_f(W) = max weight of matched "funny" HUD events inside W   (0 if none)

KILLS (games with a kill feed — P3)
  k         = max count of YOUR kills inside any 10-s span of W
  kills(W)  = 0 (k=0) · 0.2 (1) · 0.5 (2) · 0.8 (3) · 1.0 (≥4)

SCORES
  S_funny = Σ w_f,i · signal_i      signals: laugh, scream, contrast, loud, event_f
  S_skill = Σ w_s,i · signal_i      signals: kills, event_s, action, loud, motion
  Signals that CANNOT fire for this profile (no events with weight > 0, no kill feed, no audio)
  are removed and the remaining weights are re-scaled to sum 1.0.

  S_pre = max(S_funny, S_skill) ;  kind = the larger one      (a window's own kind)
  Mode "both": the two scores are not on one scale, so the slots are split (§4.4 step 5);
               a chosen clip's kind / S_pre = the slot it fills (funny: S_funny of its funny part).
  MARK IT window: S_pre = max(S_pre, mark_floor = 0.9) ; kind = "mark" ; ranked first

DIRECTOR (P3)
  keep = true   →  S_final = S_pre × (0.4 + 0.6 × vlm_score)
  keep = false  →  S_final = S_pre × 0.2     (still visible under "Rejected by AI")
  marks         →  S_final = max(S_final, 0.9)   (AI can't drop what you marked)
  no Director (P2 or tier T0) → S_final = S_pre
```

**No magic numbers in code.** Every constant in the box above is a start value in the profile's `tuning` block (§10):
- baselines 150 s / 60 s;
- the +3 / 12 dB loud scale and the +4 / 12 dB contrast scale;
- the −6…−1 s / 0…3 s contrast spans;
- 0.4 / 0.6 / 0.2 for the Director, and the 0.9 mark floor.

**Starting weights.** Each column sums to 1.00. They are tuned in P2/P3 and stored in the profile.

| Signal | Generic · funny | Generic · skill | Helldivers 2 · funny | Helldivers 2 · skill |
|---|---|---|---|---|
| laugh | 0.40 | – | 0.40 | – |
| scream | 0.15 | – | 0.15 | – |
| contrast | 0.25 | – | 0.25 | – |
| loud | 0.10 | 0.10 | 0.10 | 0.20 |
| event | 0.10 | 0.20 | 0.10 | 0.35 |
| kills | – | 0.45 | – | 0.00 (no kill feed) |
| action | – | 0.15 | – | 0.25 |
| motion | – | 0.10 | – | 0.20 |

- **Helldivers 2 · funny** inherits generic. Its funny HUD events are only candidates at weight 0 (death/respawn cues, §10), so its event weight is re-scaled away (rule above) until one is verified on footage in P2.
- **Noise margins / full-scale lift (a_g / d_g):**
  - laugh, scream, cheer: 0.05 / 0.35
  - explosion, gunfire: 0.10 / 0.40
  - "cheer" is computed but weighted 0 by default (tuning knob).
- **KPI = precision@10** = KEEP count among the top 10 by S_final, divided by 10.
  - A run's clip matches a label when the time overlap (IoU) is ≥ 0.5.
  - **Unlabelled clips:** during the weight search, a top-10 clip with no matching label counts as DELETE (pessimistic). New weights are accepted only after Sam labels every unlabelled clip in the new top 10.
  - P2 pass: ≥ 6/10 (funny). P3 pass: ≥ 7/10 (skill + funny).
- **Tuning:**
  - Coordinate search, step 0.05, maximising mean precision@10 over labelled VODs.
  - Leave-one-VOD-out check, so we don't over-fit one session.
  - New weights mean a profile `version` bump.

---

## 6. Hardware tiers & VRAM

| Tier | Detected | DIRECTOR (llama.cpp Vulkan) | WORDS (faster-whisper) | Status |
|---|---|---|---|---|
| **T1** | RTX 2070 Super class or newer, 8–11 GB | Qwen3-VL-4B-Instruct Q4_K_M + mmproj, all layers on GPU, ctx 4096 | large-v3-turbo · CUDA int8_float16 (speed pack) else CPU int8 | **Supported** — Sam's RTX 3070 8 GB |
| **T2** | ≥ 12 GB | Qwen3-VL-8B-Instruct Q4_K_M + mmproj | same | Supported |
| AMD / Intel | ≥ 8 GB + Vulkan driver | as T1 / T2 | CPU int8 | "Should work" — tested in P5 |
| **T0** | < 8 GB or no Vulkan | off by default · button "Run AI check on CPU (slow)" | CPU int8 | Below minimum — warning banner |

- **Detecting VRAM** (fix B2):
  - `nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version --format=csv,noheader,nounits`.
  - Else DXGI `DedicatedVideoMemory` (64-bit; all vendors).
  - Never WMI `AdapterRAM` (capped at 4 GB).
- **Free VRAM before every GPU stage** — system-wide, so a running game counts:
  - NVIDIA: `nvidia-smi` memory.total − memory.used.
  - Other vendors: the Windows performance counter `\GPU Adapter Memory(*)\Dedicated Usage` vs the card's total (verify in P2).
  - Not DXGI `QueryVideoMemoryInfo`: it reports only our own process's budget and usage.
  - If free < need + 0.5 GB → job `paused`, with "Close your game to continue" + "Use CPU instead (slower)".
- **Slow instead of crash:** on Windows the NVIDIA driver can spill CUDA memory into system RAM (sysmem fallback) instead of failing. So the engine logs every stage's speed (e.g. audio-seconds per second) and warns when a GPU stage runs below its measured floor (floors set from P2/P3 runs).

| Stage | VRAM — estimate, measured in P3 |
|---|---|
| INGEST · HEAR · PICK · SNAP | 0 (CPU) |
| SEE (hardware decode) | ~0.3 GB |
| WORDS on CUDA | ~1.5 GB |
| DIRECTOR 4B | ~4–5 GB = weights ~2.5 + vision ~0.6–1.0 + KV cache ctx 4096 ~0.6 + buffers |
| DIRECTOR 8B | ~7–8 GB → needs a 12 GB card |
| PREVIEW · RENDER (NVENC) | ~0.3–0.5 GB |

**Speed target:** ≤ 15 min per 3-h 1080p VOD on 8 GB (measured in P3, not promised). Rough budget, all estimates:

| Stage | Time |
|---|---|
| INGEST | < 10 s |
| HEAR | ~1–2 min |
| SEE | ~3–5 min |
| PICK | < 5 s |
| WORDS | ~1–3 min GPU / ~5–10 min CPU |
| DIRECTOR | ~1–2 min |
| PREVIEW | ~1 min |

---

## 7. IPC protocol (app ⇄ engine)

One JSON object per line · UTF-8 · `\n` · ≤ 1 MiB per line · `"v": 1` on every message. A longer line is skipped unread and answered `LINE_TOO_LONG {max_bytes}` with the request's `id` when its first 256 bytes carry one (else `id: null`); the app never sends one (its client refuses it at once with the same code).

```json
{"v":1,"id":"c17","cmd":"job.start","args":{"vod_id":"v_3f2a9c1e0b7d","mode":"both","formats":["16x9","9x16"],"caption_lang":"auto"}}
{"v":1,"id":"c17","ok":true,"data":{"job_id":"j_9c1e44a0f2b1"}}
{"v":1,"id":"c18","ok":false,"error":{"code":"VOD_STILL_RECORDING","key":"err.vod_still_recording","params":{}}}
{"v":1,"event":"job.progress","data":{"job_id":"j_9c1e44a0f2b1","stage":"hear","stage_pct":42.5,"overall_pct":18.0,"eta_s":610}}
```

The four lines are, in order: a command from the app, a success reply, an error reply, and an event sent at any time.

**Commands** (exactly one reply each; long work replies at once, then sends events):

| cmd | args → data |
|---|---|
| `hello` | `{app_version}` → `{engine_version, protocol, pid}` |
| `system.hardware` | → `{gpus[{name,vendor,vram_mb,driver}], tier, vulkan_ok, cuda_ok, driver_min, encoders[], disk_free_mb}` (`cuda_ok` includes the driver check; `driver_min` is the CUDA 12 minimum for this OS: 527.41 on Windows) |
| `models.status` · `models.download` · `models.cancel` | → model list · progress via events (exact shapes: §7.1) |
| `vod.add` | `{path}` → `{vod_id, probe, game{id,source,confidence}, tracks[{index,role,lufs}], warnings[keys], existing, thumb_path}`. `thumb_path`: the recording's picture, a 320×180 JPEG taken about 10 % in (the most typical of 30 frames), absolute path, or `null` when ffmpeg could not make one (never an error). A recording added before pictures existed gets one the next time it is added. |
| `vod.list` · `vod.remove` | `vod.list` rows carry `thumb_path` too (`null` when the picture is missing) · `vod.remove {vod_id, delete_cache}` |
| `job.start` | `{vod_id, mode, formats, game_id?, mic_track?, caption_lang}` → `{job_id, queue_position}` |
| `job.cancel` · `job.resume` · `job.status` | `{job_id}` |
| `clips.list` | `{job_id, filter?}` → `[clip]` |
| `clip.update` | `{clip_id, user_in_s?, user_out_s?, keep?, title?, captions_on?, words[{i, text?, hidden?}]?}` → `{clip}` |
| `clip.preview` | `{clip_id}` → `{proxy_path}` (re-made in the light lane if a trim left the ±10 s range; v0.1 shape: §7.1) |
| `layout.set` | `{vod_id, crop_x?, facecam?}` |
| `export.start` · `export.cancel` | `{clip_ids, formats, layout, caption_style, out_dir}` → `{batch_id}` (v0.1 has no `caption_style`: §7.1) |
| `settings.get` · `settings.set` | `{key, value}` |
| `marks.import` | → `{imported, matched}` |
| `labels.set` | `{clip_id, verdict: "KEEP"/"DELETE"/"NONE"}` (scoreboard + tuning). `NONE` = un-keep (Enter toggles keep, docs/03 §9): the clip is a candidate again and no label is left, so an un-ticked clip never counts as a DELETE |
| `logs.export` | → `{zip_path}` (user decides where to send it) |
| `shutdown` | → engine stops children, closes DB, exits |

**Events:**
- `job.progress`, `job.stage_done {stage, duration_s}`, `job.candidates {count}`, `job.paused` (shape: §7.1), `job.done`, `job.failed`
- `export.progress`, `export.file`, `export.done`, `export.failed` (shapes: §7.1)
- `models.progress`, `models.done`, `models.failed` (§7.1)
- `engine.heartbeat` (every 5 s, idle too; shape: §7.1)

**Rules:**
- The engine **never sends UI text**, only `key` + `params`. EN/AR text lives in `app/src/content/strings.json`.
- Times are VOD seconds (float). The UI formats them.
- Paths are absolute UTF-8 strings.
- Protocol mismatch → "Please reinstall" screen.

### 7.1 Added for "App first" v0.1 (2026-12-04, `docs/04`)

The app uses these exact shapes. Real samples from VOD #1 are in `app/src/engine/fixtures/vod1_samples.json`; paths there are rewritten Windows-style examples.

**Jobs started over the protocol stop after PREVIEW.** The clips then wait for Review, and RENDER runs only through `export.start`. The command line (`clipforge run`) still renders at the end. For these jobs PREVIEW also makes a 540p proxy per clip (see below).

| cmd | args → data |
|---|---|
| `models.status` | → `{models[{name, kind: "model"\|"gpu_lib", size_bytes, done_bytes, state: "missing"\|"partial"\|"downloading"\|"ready"\|"broken", needed}], ready}`. `whisper` is needed on every PC. `cuda` is needed only on Windows with an NVIDIA GPU: NVIDIA cuBLAS only, 2 DLLs (`cublas64_12.dll` + `cublasLt64_12.dll`) unpacked from one 553 MB download. No cuDNN: the CTranslate2 4.9.0 Windows build loads only `nvcuda.dll` + `cublas64_12.dll` (measured 2026-12-04). Without the pack, Windows runs Whisper on the CPU. `ready` = every needed one is ready. |
| `models.download` | `{name}` → `{name, state: "downloading"}`. Events: `models.progress {name, done_bytes, total_bytes, pct}`, then `models.done {name}` or `models.failed {name, code, key, params}`. Resumes a partial download. |
| `models.cancel` | `{name}` → `{name, state: "cancelling"}` while it downloads, else its current state. The partial file is kept for resume; the download then ends with `models.failed {code: "CANCELLED"}`. |
| `vod.remove` | `{vod_id, delete_cache?: false}` → `{vod_id, removed: true}`. Refused with `BUSY` while a job of that VOD is queued or running. |
| `clips.list` | each clip row also carries `thumb_path`, `proxy_path` (absolute, or `null` if not made) and `proxy_t0_s` (the VOD time of the proxy's first frame) |
| `clip.preview` | `{clip_id}` → `{clip_id, proxy_path, proxy_t0_s, proxy_duration_s, thumb_path, wave_path}`. Re-makes the proxy if it is missing, no longer covers the clip, or was made before `proxy.json` version 2. Proxy: H.264 + AAC MP4, 540 px high, `[in − 10 s, out + 10 s]`. Builds run one at a time, the newest request first, and one clip is never built twice at once (T2 review: nine at once took 38 to 62 s each on 4 cores); a proxy that exists answers at once. The app allows `clip.preview` 10 minutes. `proxy_t0_s` is exact (to the µs): the start is snapped to the source frame k at or before `in − 10 s` and ffmpeg seeks a quarter frame before it, so frame k is the first frame whether the file stores exact or millisecond-rounded frame times (the old `-ss` rounded to 3 decimals started a frame late on one kind and 0.3 ms early on the other). |
| `clip.preview.cancel` | `{clip_id}` → `{clip_id, cancelled}`. Stops every `clip.preview` of that clip still waiting for the build slot or building (ffmpeg is stopped, the part file removed); each answers `CANCELLED`, and `cancelled` counts them (0: nothing to stop). The editor sends it for a clip the playhead has left while the clip under it still needs its proxy (T2 review REAL-1 / R1-2). |
| `export.start` | `{clip_ids, formats, layout: "A"\|"C", out_dir}` → `{batch_id, queue_position}`. Same encode + QC as RENDER (§12). Files are never overwritten (`_v2`, `_v3`). |
| `export.cancel` | `{batch_id}` → `{batch_id, status: "cancelled"\|"cancelling"}`. A batch still in the queue is `cancelled` at once and also sends `export.failed {code: "CANCELLED"}`; a running one stops after the current file is cleaned up (no `.part` file left). |
| `job.list` | `{limit?: 20}` → `{jobs[{job_id, vod_id, vod_name, vod_path, status, stage, mode, formats, created_at, finished_at, error_code, clips, kept, deleted}]}`, newest first (Home) |
| `settings.get` | `{key}` → `{key, value, is_default}`. An unset key the app uses returns its default with `is_default: true` (e.g. `export.out_dir` = `<Videos>\ClipForge`). |
| `logs.export` | → `{zip_path}` (a zip of the log folder in `<data>\exports\`; the user decides where to send it) |
| `project.get` | `{job_id}` → `{project, rev, history, updated_at}`: the scan's saved editor project (T2, `docs/05` §7.4). Never saved: `project: null`, `rev: 0`, `history: null`, `updated_at: null`. `NOT_FOUND` when the job does not exist. |
| `project.save` | `{job_id, project, history?, backup?: false}` → `{rev, updated_at}`. Replaces the project and its undo history (no `history` = none kept); `rev` goes up by one per save. With `backup: true` the row being replaced is first copied to `project_backups` (migration 0004; the app asks for it when it could not open the saved project, so nothing is lost silently); `BAD_ARGS {arg: "backup"}` when it is not a boolean. `BAD_ARGS {arg: "project"}` unless `project.v == 1`, `project.jobId == job_id` and `tracks` / `items` are lists; `BAD_ARGS {arg: "history"}` when `history` is not an object. The JSON of project + history may be at most 900 000 bytes (so the `project.get` reply stays under the 1 MiB line), else `BAD_ARGS` naming the one that passed it. `NOT_FOUND` when the job does not exist. Table `projects` (migration 0003), one row per job; removing the recording removes it. |

**Export events:**
- `export.progress {batch_id, clip_id, format, files_done, files_total, overall_pct}`: as each file starts (a clip's first file starts with its loudness passes, so its row shows a progress bar from the first second, not "queued")
- `export.file {batch_id, clip_id, format, path, lufs, true_peak_db, qc_pass, target_lufs, tp_max_db, captions: "burned"\|"srt"\|"none"}`, one per file. `target_lufs` and `tp_max_db` are the sound check's own targets from the game profile (the app shows them under a failed check, never its own copy); `null` when the file failed before the check. A file that failed has `path: null` and `error {code, key, params}`; the batch goes on with the next file.
- `export.done {batch_id, out_dir, files_ok, files_failed}`, once per batch
- `export.failed {batch_id, code, key, params}`, when the batch stops

**Job + engine events:**
- `job.paused {job_id, stage, key: "err.gpu_busy", params{need_gb, free_gb}}`: before Whisper loads on an NVIDIA GPU, the engine checks free video memory (needs 2.5 GB + 0.5 GB headroom, to be confirmed on Sam's PC). Too little → this event every 5 s while it waits (a game is probably open). The next `job.progress` means it goes on; the app clears the message then.
- `engine.heartbeat {job_id?, batch_id?, stage?, downloads[]}`: every 5 s, idle too. Shows what the heavy lane is doing and which models are downloading.
- Before a job or an export starts, the engine checks free disk space (estimate + 1 GB reserve) → `DISK_LOW {need_gb, free_gb, path}`.

**Settings keys the app uses:** `ui.lang` (`"en"` / `"ar"`) · `export.out_dir` · `job.mode` · `job.formats` · `job.caption_lang` · `job.layout` · `setup.done`.

**Media in the UI:**
- The app shows thumbnails and proxies through `bridge.mediaUrl(path)`.
- Real app: Tauri's asset protocol, limited to the data folder and the export folder.
- Dev only: the local bridge on the cloud computer serves them.

**Error codes → message keys** (examples; full list built with the engine):

| code | EN | AR |
|---|---|---|
| `VOD_STILL_RECORDING` | Still recording — try again when the recording stops. | التسجيل ما زال جاريًا — حاول مرة أخرى بعد إيقافه. |
| `VOD_UNREADABLE` | This file can't be read ({codec}). | تعذّرت قراءة هذا الملف ({codec}). |
| `GPU_BUSY` | Close your game to continue — needs {need_gb} GB of video memory, {free_gb} GB free. | أغلق اللعبة للمتابعة — نحتاج {need_gb} جيجابايت من ذاكرة الفيديو، والمتاح {free_gb} جيجابايت. |
| `DISK_LOW` | Not enough space — free {need_gb} GB on {drive}. | المساحة غير كافية — وفّر {need_gb} جيجابايت على القرص {drive}. |
| `DRIVER_OLD` | Update your graphics driver to turn on the AI clip check. | حدّث تعريف كرت الشاشة لتفعيل فحص المقاطع بالذكاء الاصطناعي. |
| `MODEL_MISSING` | A model file is missing — open Settings › Models › Repair. | ملف نموذج مفقود — افتح الإعدادات › النماذج › إصلاح. |
| `ENGINE_RESTARTED` | The engine stopped and restarted — your scan continues where it stopped. | توقّف المحرّك وأُعيد تشغيله — سيُستأنف التحليل من حيث توقّف. |

---

## 8. Data model — SQLite + folders

`<data>\clipforge.db` (data folder: **Folders** below) · WAL · foreign keys ON · **engine = only writer**.
- Migrations are numbered SQL files, run at start inside a transaction. The DB is backed up first with `VACUUM INTO 'clipforge-backup-v<N>.db'` — a consistent copy in WAL mode (a plain file copy can miss the `-wal` part).
- Audit: top-level rows carry their own UTC ISO-8601 times (`created_at` / `updated_at` / `started_at` / `finished_at`). `events`, `segments` and `words` are job output and inherit the job's times. A user edit (trim, word fix, keep/delete, title) sets the clip's `updated_by = 'user'` and `updated_at`.

```sql
CREATE TABLE schema_version (version INTEGER NOT NULL);

CREATE TABLE settings (
  key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE vods (
  id TEXT PRIMARY KEY,                         -- 'v_' + 12 hex
  fingerprint TEXT NOT NULL UNIQUE,            -- sha256(size + first/middle/last 1 MiB)
  path TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_utc TEXT,
  duration_s REAL NOT NULL, width INTEGER, height INTEGER,
  fps_num INTEGER, fps_den INTEGER, is_vfr INTEGER NOT NULL DEFAULT 0,
  vcodec TEXT, keyframe_gap_s REAL,
  tracks_json TEXT NOT NULL,                   -- [{index,codec,channels,rate,lufs,role}]
  mic_track INTEGER,                           -- NULL = no mic → mix mode
  start_utc TEXT, start_source TEXT CHECK (start_source IN ('filename','obs','mtime','ctime','manual')),
  game_id TEXT, game_source TEXT CHECK (game_source IN ('filename','folder','vlm','manual')),
  game_confidence REAL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','processing','ready','interrupted','failed','missing')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  vod_id TEXT NOT NULL REFERENCES vods(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('skill','funny','both','marked_only')),
  formats_json TEXT NOT NULL, caption_lang TEXT NOT NULL DEFAULT 'auto',
  profile_id TEXT NOT NULL, profile_version INTEGER NOT NULL,
  tier TEXT NOT NULL, engine_version TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('queued','running','paused','done','failed','cancelled','interrupted')),
  stage TEXT, error_code TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  options_json TEXT NOT NULL DEFAULT '{}'      -- 0002: out_dir, layout, top, caption_lang_locked (survive a resume)
);

CREATE TABLE stage_runs (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','done','failed','skipped','cancelled')),
  artifact TEXT, started_at TEXT, finished_at TEXT, duration_s REAL,
  PRIMARY KEY (job_id, stage)
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  t_s REAL NOT NULL, dur_s REAL NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,                          -- laugh|scream|cheer|explosion|gunfire|loud|contrast|hud|kill|mark
  name TEXT,                                   -- e.g. 'bot_drop'
  value REAL NOT NULL,                         -- 0–1
  source TEXT NOT NULL,                        -- yamnet|loudness|ocr|obs|hotkey
  payload_json TEXT                            -- e.g. OCR text + ROI
);
CREATE INDEX events_job_t ON events(job_id, t_s);

CREATE TABLE segments (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('black','frozen','menu','speech')),
  source TEXT NOT NULL
);

CREATE TABLE clips (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  rank INTEGER, kind TEXT NOT NULL CHECK (kind IN ('skill','funny','mark')),
  anchor_s REAL NOT NULL,
  in_s REAL NOT NULL, out_s REAL NOT NULL,     -- engine cut (after SNAP)
  user_in_s REAL, user_out_s REAL,             -- user trim: wins when set, never overwritten
  s_funny REAL, s_skill REAL, s_pre REAL NOT NULL,
  vlm_keep INTEGER, vlm_score REAL,
  vlm_kind TEXT CHECK (vlm_kind IN ('skill','funny','other')),   -- DIRECTOR's view (P3)
  s_final REAL NOT NULL,
  signals_json TEXT NOT NULL,                  -- feeds "Why this clip?"
  title TEXT, hook TEXT, reason TEXT,
  captions_on INTEGER NOT NULL DEFAULT 1, caption_lang TEXT,
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate','kept','deleted','exported')),
  updated_by TEXT NOT NULL DEFAULT 'engine' CHECK (updated_by IN ('engine','user')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE words (
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  i INTEGER NOT NULL,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,      -- VOD time
  text TEXT NOT NULL, prob REAL,
  user_text TEXT, hidden INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (clip_id, i)
);

CREATE TABLE marks (
  id INTEGER PRIMARY KEY,
  t_utc TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hotkey','obs','manual')),
  vod_id TEXT REFERENCES vods(id) ON DELETE SET NULL,
  t_vod_s REAL,                                -- NULL until matched
  label TEXT,
  UNIQUE (t_utc, source)
);

CREATE TABLE layouts (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL UNIQUE,                  -- 'vod:<id>' or 'res:1920x1080'
  crop_x REAL,                                 -- 9:16 crop centre, 0–1
  facecam_json TEXT,                           -- {"x","y","w","h"} as fractions
  confirmed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);

CREATE TABLE exports (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('16x9','9x16')),
  layout TEXT, path TEXT, encoder TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  lufs REAL, true_peak_db REAL, size_bytes INTEGER, duration_s REAL, error_code TEXT,
  created_at TEXT NOT NULL, finished_at TEXT,
  qc_json TEXT                                 -- 0002: measured QC (I, TP, frames, passes); a fail is flagged, never hidden
);

CREATE TABLE labels (                          -- Sam's KEEP / DELETE = ground truth
  id INTEGER PRIMARY KEY,
  vod_fingerprint TEXT NOT NULL,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('KEEP','DELETE')),
  kind TEXT CHECK (kind IN ('skill','funny','other')),
  note TEXT, created_at TEXT NOT NULL
);

CREATE TABLE models (
  name TEXT PRIMARY KEY, version TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('missing','downloading','ready','corrupt')),
  updated_at TEXT NOT NULL
);

-- 0003 (T2, docs/05 §7.4): the editor project of a scan, one row per job, autosaved by the app.
CREATE TABLE projects (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  project_json TEXT NOT NULL,                  -- timeline model v 1 (app/src/editor/model/types.ts)
  history_json TEXT,                           -- last undo steps, or NULL
  rev INTEGER NOT NULL DEFAULT 0,              -- +1 per save
  updated_at TEXT NOT NULL
);

-- 0004 (T2): a saved project the app could not open is copied here before it is replaced.
CREATE TABLE project_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_json TEXT NOT NULL, history_json TEXT,
  rev INTEGER NOT NULL, updated_at TEXT NOT NULL, backed_up_at TEXT NOT NULL
);
CREATE INDEX project_backups_job ON project_backups(job_id);
```

**Folders**
```
%LOCALAPPDATA%\ClipForge\                  the program (per-user install, no admin)
├─ ClipForge.exe · uninstall.exe
└─ engine\                         python\ · ffmpeg\ · models\yamnet\ · fonts\ · profiles\ · licenses\ · launch.json

%LOCALAPPDATA%\com.tendigital.clipforge\    the data (Tauri app-local-data = --data-dir)
├─ clipforge.db (+ -wal, -shm)
├─ models\<name>\…                  ~4–5 GB at T1 · ~8 GB at T2 (approx — exact sizes + SHA-256 in the manifest)
├─ cache\<fingerprint>\
│  ├─ probe.json · poster.jpg · hear.npz · see.npz · ocr.jsonl · director.json
│  ├─ words\<clip>.json
│  ├─ proxies\<clip>.mp4 · <clip>.jpg · <clip>.wave.json      ~3–6 MB per clip
│  └─ tmp\                         emptied after every stage
├─ marks\marks.jsonl                written by the app (hotkey), read by the engine
└─ logs\                            engine-*.log · app-*.log (kept 7 days)

Exports → <Videos known folder>\ClipForge\<Game>\<VOD file name>\
          (FOLDERID_Videos — can be redirected, e.g. into OneDrive; see §13)
```
- **Two folders on purpose:** an update replaces the program folder, never the data. The uninstaller's "Delete the application data" box removes exactly the data folder (`%LOCALAPPDATA%\<identifier>`); left unticked, models and jobs stay for a reinstall. `engine/tests/unit/test_paths.py` checks that the engine default, the Tauri identifier and the install mode agree.
- **Cache rules:**
  - Kept 30 days (setting), with a "Clear cache" button in Settings.
  - Recorded VODs are never touched.
- **Model downloads:**
  - HTTPS from pinned upstream revisions (Hugging Face).
  - HTTP Range resume + SHA-256 check against a manifest shipped inside the signed app.

---

## 9. `edl.json` — portable job result (`clipforge.edl/1`)

SQLite is the truth. `edl.json` is a snapshot written at job end and after every export, to `cache\<fingerprint>\edl.json`. It is also the hook for later integrations: export to Premiere/DaVinci (FCPXML/EDL) and the CLI.

```json
{
  "schema": "clipforge.edl/1",
  "engine_version": "0.1.0",
  "vod": {"path": "D:\\Captures\\HELLDIVERS 2_04-12-2024_8-56-29-913.mp4", "fingerprint": "sha256:…",
          "duration_s": 2233.0, "fps": "30/1", "width": 1280, "height": 720},
  "game": {"id": "helldivers2", "source": "filename", "confidence": 1.0},
  "profile": {"id": "helldivers2", "version": 0},
  "mode": "both",
  "clips": [
    {
      "id": "c_01", "rank": 1, "kind": "skill",
      "anchor_s": 628.0, "in_s": 626.1, "out_s": 649.4, "user_in_s": null, "user_out_s": null,
      "scores": {"funny": 0.06, "skill": 0.61, "pre": 0.61, "vlm": null, "final": 0.61},
      "signals": {"laugh": 0.0, "scream": 0.0, "contrast": 0.0, "loud": 0.5,
                  "event_s": 0.6, "action": 0.7, "motion": 0.62},
      "why": ["hud:bot_drop@628.0", "action@636.4"],
      "title": null, "hook": null,
      "captions": {"on": false, "lang": null, "words": "words/c_01.json"},
      "status": "candidate"
    }
  ]
}
```
The clip above is an **illustration of the format** (Bot Drop seen at 10:28 = 628 s), not a measured result. Its numbers follow §5 with the Helldivers 2 v0 weights:
- skill = 0.35 × 0.6 + 0.25 × 0.7 + 0.20 × 0.5 + 0.20 × 0.62 = **0.609 → 0.61** (kills removed — no kill feed).
- funny = 0.5 × 0.10 / 0.90 = **0.056 → 0.06** (only loud fires; the funny event weight is re-scaled away).
- pre = final = max(0.61, 0.06) = **0.61** (no Director in P2).

---

## 10. Game profiles (`clipforge.profile/1`)

- **One JSON file per game** in `engine/profiles/`. Profiles `extend` the generic one and override only what differs.
  - `extends` = deep merge: objects merge key by key; arrays and plain values replace.
- **Candidate events** (`weight: 0`, `verified: false`) are still detected and logged, so P2 can check them against Sam's labels. They are not anchors and don't count for the re-scaling rule (§5) until their weight is > 0.
- **ROIs** are fractions (0–1) of a 16:9 frame.
- **Other aspect ratios** (21:9 etc.) → OCR off, audio-only scoring, centre crop.

**generic.json**
```json
{
  "schema": "clipforge.profile/1",
  "id": "generic",
  "version": 1,
  "title": "Any game",
  "status": "default",
  "match": {"filename": []},
  "rois": {},
  "events": [],
  "kill_feed": null,
  "weights": {
    "funny": {"laugh": 0.40, "scream": 0.15, "contrast": 0.25, "loud": 0.10, "event": 0.10},
    "skill": {"kills": 0.45, "event": 0.20, "action": 0.15, "loud": 0.10, "motion": 0.10}
  },
  "audio_norm": {"laugh": [0.05, 0.35], "scream": [0.05, 0.35], "cheer": [0.05, 0.35],
                 "explosion": [0.10, 0.40], "gunfire": [0.10, 0.40]},
  "pick": {
    "thresholds": {"audio": 0.35, "action": 0.35, "contrast": 0.30, "loud": 0.40},
    "nms_s": 5, "max_inactive": 0.5,
    "top_n_per_hour": 8, "top_n_min": 10, "top_n_max": 20,
    "merge_gap_s": 3, "min_len_s": 6, "max_len_s": 60, "max_per_5min": 3, "both_funny_share": 0.5,
    "window": {"laugh": [10, 5], "scream": [10, 5], "contrast": [8, 6], "loud": [6, 6],
               "action": [6, 6], "kill": [4, 4], "mark": [25, 5]}
  },
  "tuning": {
    "analysis_lufs": -35, "analysis_gain_max_db": 30,
    "signals":  {"base_audio_s": 150, "base_loud_s": 60, "base_step_s": 5, "loud_db": [3, 12],
                 "contrast_db": [4, 12], "contrast_before_s": [-6, -1], "contrast_after_s": [0, 3],
                 "top_k": 3, "silent_lufs": -70, "motion_block_s": 10},
    "inactive": {"black_luma": 0.07, "black_std": 0.03, "frozen_motion": 0.5, "frozen_s": 3},
    "see":      {"keyframe_max_gap_s": 2},
    "ocr":      {"edge_min": 60, "text_on_default": 0.015, "text_on": {}, "refresh_s": 5, "ref_height": 720,
                 "max_calls_per_3h": 3000, "event_merge_s": 10, "det_min_side": 160},
    "snap":     {"in_search_s": [-2, 1], "silence_min_s": 0.3, "out_after_word_s": 0.4,
                 "laugh_end": 0.2, "laugh_end_hold_s": 1, "laugh_max_extend_s": 6, "out_search_s": 2},
    "words":    {"speech_skip": 0.05, "pad_s": [3, 8]},
    "director": {"keep_base": 0.4, "keep_gain": 0.6, "drop_factor": 0.2},
    "mark_floor": 0.9
  },
  "vertical": {"crop_x": 0.5,
               "caption_y": {"916_A": 0.68, "916_B": 0.42, "916_C": 0.72, "169": 0.85}}
}
```

**helldivers2.json — v1 (P2, measured on VOD #1).** Every event below was seen on VOD #1 and read back by the OCR (`verified`). Weights are start values; Sam's KEEP / DELETE tunes them. Candidates stay at weight 0 (logged, not scored).
```json
{
  "schema": "clipforge.profile/1",
  "id": "helldivers2",
  "extends": "generic",
  "version": 1,
  "title": "Helldivers 2",
  "status": "draft",
  "camera": "third_person",
  "match": {"filename": ["(?i)hell\\s*divers\\s*(2|ii)"]},
  "rois": {"banner_top":   [0.355, 0.066, 0.290, 0.036],
           "comms_bottom": [0.200, 0.945, 0.600, 0.050],
           "pickup_right": [0.780, 0.400, 0.215, 0.090],
           "world_center": [0.300, 0.300, 0.400, 0.350],
           "menu_left":    [0.020, 0.060, 0.160, 0.360],
           "squad_left":   [0.020, 0.730, 0.180, 0.100]},
  "events": [
    {"id": "bot_drop",    "roi": "banner_top",   "pattern": "(?i)bot\\s*drop\\s*detected",
     "score": "skill", "weight": 0.6, "window": [2, 20], "verified": true,
     "note": "VOD #1: 11 drops in 37 min; the banner stays about 30 s."},
    {"id": "mission_end", "roi": "comms_bottom",
     "pattern": "(?i)extract\\s*with\\s*hono(u)?r|done\\s*your\\s*duty|carved\\s*another\\s*foothold",
     "score": "skill", "weight": 0.5, "window": [40, 5], "verified": true,
     "note": "Democracy Officer end-of-mission lines only: the same speaker also talks at mission start (VOD #1 0:08)."},
    {"id": "rare_sample", "roi": "pickup_right", "pattern": "(?i)rare\\s*sample", "exclude": "(?i)dropped",
     "score": "skill", "weight": 0.1, "window": [6, 4], "verified": true,
     "note": "ACQUIRED RARE SAMPLE. A DROPPED sample is a death side effect, not a pickup."},
    {"id": "player_down", "roi": "world_center", "pattern": "(?i)eliminated|killed\\s*by",
     "score": "funny", "weight": 0.6, "window": [15, 5], "verified": true,
     "note": "YOUR death screen: ELIMINATED + 'Killed by <cause>' + ITEMS DROPPED, 1 s after the death, on screen about 5 s (VOD #1 17:08)."},
    {"id": "teammate_down", "roi": "world_center", "pattern": "(?i)reinforce\\W*dead\\W*teammates",
     "score": "funny", "weight": 0.3, "window": [15, 5], "verified": true,
     "note": "Shown when a teammate dies, on screen about 1 s (VOD #1: 6 times)."},
    {"id": "shuttle_landing", "roi": "banner_top", "pattern": "(?i)shuttle\\s*landing",
     "score": "skill", "weight": 0.0, "window": [30, 10], "verified": true,
     "note": "Candidate: the extraction shuttle arriving (possible climax). Seen on VOD #1."},
    {"id": "respawn_drop", "roi": "world_center", "pattern": "(?i)reinforce", "exclude": "(?i)dead|teammate|request",
     "score": "funny", "weight": 0.0, "window": [45, 5], "verified": true,
     "note": "Candidate: the in-world REINFORCE beacon (+ distance) when a dead player is called back (VOD #1 17:26)."},
    {"id": "dropped_item", "roi": "pickup_right", "pattern": "(?i)\\bdropped\\b",
     "score": "funny", "weight": 0.0, "window": [15, 5], "verified": true,
     "note": "Candidate: '<player> DROPPED <item>', a side effect of any squad member's death."}
  ],
  "rejected": [
    {"text": "Mission Control warning: you are in range of enemy artillery / you are leaving the mission area",
     "roi": "comms_bottom",
     "why": "Ambient zone warnings: 30 times in VOD #1 (37 min), not tied to a play. Was mc_warning (skill 0.3)."},
    {"text": "Democracy Officer start-of-mission lines", "roi": "comms_bottom",
     "why": "Mission start, not the end (VOD #1 0:08). mission_end now matches the end-of-mission lines only."},
    {"text": "Tremors Detected", "roi": "banner_top", "why": "Planet hazard banner, not a play."},
    {"text": "REINFORCE ... Activating", "roi": "menu_left",
     "why": "Calling a teammate back, 10-30 s after the death the world_center cues already mark. Plain REINFORCE list text is there whenever the stratagem menu is open."},
    {"text": "<player> REINFORCE AVAILABLE", "roi": "squad_left",
     "why": "Marks every dead squad member, but the squad list always shows text, so the text-presence trigger cannot see it appear. P3: a per-row check."}
  ],
  "kill_feed": null,
  "weights": {
    "skill": {"kills": 0.00, "event": 0.35, "action": 0.25, "loud": 0.20, "motion": 0.20}
  },
  "tuning": {
    "ocr": {"text_on": {"banner_top": 0.06, "comms_bottom": 0.015, "pickup_right": 0.03, "world_center": 0.008}}
  },
  "vertical": {"crop_x": 0.5, "caption_y": {"916_A": 0.25}}
}
```
- **Measured on VOD #1** (truth pass: every keyframe of every ROI OCR'd, 13,398 calls; then the text trigger, 586 calls):

  | Cue | Seen on VOD #1 | Found by SEE (text trigger) |
  |---|---|---|
  | bot_drop "Bot Drop Detected" (banner stays ≈ 30 s) | 11 | 11 |
  | mission_end (Democracy Officer end lines) | 2 | 2 |
  | rare_sample "ACQUIRED RARE SAMPLE" | 20 | 17 (15 events after the 10-s merge) |
  | player_down: YOUR death screen "ELIMINATED / Killed by … / ITEMS DROPPED" (1 s after the death, ≈ 5 s) | 1 (17:08) | 1 |
  | teammate_down "REINFORCE DEAD TEAMMATES" (≈ 1 s) | 6 | 3 |
  | shuttle_landing (candidate) | 1 | 1 |
  | respawn_drop: in-world REINFORCE beacon (candidate) | 3 | 1 |
  | dropped_item "<player> DROPPED <item>" (candidate, death side effect) | 8 | 8 (7 events) |

- **Death semantics (VOD #1):** your own death → the ELIMINATED screen 1 s later; "Press [key] to request reinforcement" 5 s after it; the squad list shows "<player> REINFORCE AVAILABLE" while dead; a respawn = the REINFORCE beacon + distance. A teammate's death → "REINFORCE DEAD TEAMMATES".
- **Rejected on footage:** see `rejected` above (zone warnings 30× in 37 min, start-of-mission lines, Tremors Detected, menu REINFORCE, squad-list REINFORCE AVAILABLE → P3 per-row check).
- **Still open (P3):** a team-kill cue; extraction start; the per-row squad check; the 9:16 `crop_x` and caption height for the over-the-shoulder camera (the diver sits lower middle, so captions start in the upper band, `caption_y.916_A` = 0.25).

---

## 11. MARK IT — the 10× feature (P3 engine · P4 app)

- **Hotkey:**
  - Registered by the app with the standard Windows hotkey API (Tauri global-shortcut). Default **F9**, changeable.
  - The key is reserved while ClipForge runs, so pick one the game doesn't use. A mouse side-button mapped to that key in the mouse software works too. Verify the key-swallow behaviour in P3.
- **Designed to avoid anti-cheat triggers:** no keyboard hook, no overlay, no injection — only the standard hotkey API. Verify on kernel anti-cheat games in P3 before calling it safe.
  - Feedback is an optional short beep + the tray icon blinks.
- **Each press** → the Rust core appends one line to `marks\marks.jsonl`: `{"t_utc":"2026-12-03T18:21:07.412Z","src":"hotkey"}`.
- **Matching a mark to a VOD** — recording start, by priority:
  1. **OBS chapter markers.** Already in VOD time (Hybrid MP4, OBS 30.2+).
  2. **File-name timestamp.** Local time, converted to UTC with the PC's time zone.
  3. **File modified time − duration.** Modified time ≈ the recording end. Survives most copies.
  4. **File created time.** Same PC only; copies reset it.
  5. **Manual.**
  - If sources 2 and 3 disagree by > 10 min, ask once. Example: VOD #1 is `04-12-2024`, which can be 4 Dec or 12 Apr.
- **Mark position in the VOD:** t_vod = t_mark − start. It is valid when 0 ≤ t_vod ≤ duration + 5 s.
- **Window:** [t_vod − 25 s, t_vod + 5 s] (players press AFTER the moment). S ≥ 0.9; AI only finds clean cuts + captions.
- **Marked-only mode:** INGEST + marks → HEAR on the mark windows only (±40 s, for laugh tails and silences) → WORDS → SNAP → PREVIEW. It skips the full HEAR/SEE scan and DIRECTOR. About 1–2 min, estimated.

---

## 12. Export spec (RENDER)

**Encoding (from Sam's export rules)**

| Item | Spec |
|---|---|
| Codec | H.264 High · yuv420p · BT.709 tags (`colorspace`, `color_primaries`, `color_trc`) · `+faststart` |
| Frame rate | Same as the source (VFR → CFR at the rounded average) |
| 16:9 size | Source size (setting: Source / 1080p). VOD #1 → 1280×720 |
| Bitrate | YouTube's recommended upload rates, chosen by the short side and fps (≤ 30 / > 30): 720 → 5 / 7.5 · 1080 → 8 / 12 · 1440 → 16 / 24 · 2160 → 35 / 53 Mbps. 9:16 1080×1920 = 1080p rate at source fps. maxrate 1.5×, bufsize 2×, GOP 2 s (`tuning.render`). |
| Encoder order | `h264_nvenc` → `h264_amf` → `h264_qsv` → `h264_mf` → `libx264`. `libx264` is the dev / CI fallback only, because the shipped LGPL build has none. A 1-s test encode with **the same video arguments an export uses** runs on first use (at most 20 s per encoder: a hung driver counts as a fail; each test is logged before and after, with ffmpeg's reason when it fails); the result is cached in `encoders.json` per ffmpeg build + NVIDIA driver + test arguments. High profile is `-profile:v high`, except `h264_mf`: it has no profile option of its own, and FFmpeg's generic one takes only the number (`100`); without it Media Foundation writes Baseline. |
| Audio mix | mic 0 dB + game −3 dB when separate, else the mix |
| Loudness | **Measured method** (tested on VOD #1, §18): gain → `aresample=176400` (4× oversample) → `alimiter=limit=0.7943:attack=5:release=50:level=disabled` (ceiling −2.0 dBFS) → back to the source rate → AAC. Pass 1 gain = −14 − I(source clip). Each pass measures the **encoded** file; next gain = g + (−14 − I) / slope, with the slope from the last 2 passes (first 0.5, kept 0.2–1.0). Stop when I is within −14 ± 0.5, max 4 passes. Two-pass `loudnorm` linear was rejected: it fell back to dynamic mode on these clips and missed −14. |
| Audio codec | AAC 192 kbps stereo |
| QC after every file | Measured on the encoded file: I = −14 ± 1 LU (aim ± 0.5), TP ≤ −1.0 dBTP, duration ± 1 frame. The result is stored in `exports.qc_json`. A fail sets `error_code = QC_FAILED` and is flagged, never hidden. |
| Speed | NEVER speed up clips or voices. No AI music. |

**9:16 layouts (1080×1920)**

| Layout | How | When |
|---|---|---|
| **A · Centre crop** (default without facecam) | Full height. Width = h × 9/16 rounded to an even number, centred at `crop_x` (profile; the user can drag it) and clamped to the frame. Lanczos to 1080×1920, then `unsharp=5:5:0.6` when upscaled. | Action in the middle |
| **B · Facecam split** | Facecam box on top 35 % (1080×672), game crop below 65 % (1080×1248). Box from OpenCV YuNet, confirmed once by the user. | VOD has a facecam |
| **C · Full frame + blur** | Whole 16:9 frame at 1080×608 in the middle (y 656). Behind it, the same frame is scaled to 480 high, cropped to 270 × 480, box-blurred (radius 12, chroma 6, two passes each: `avgblur`), scaled to 1080×1920 and darkened by 0.12 (`lutyuv`: 31 of 255 off the luma). LGPL filters only: `boxblur` and `eq` are GPL-only. | Action spread across the screen |

VOD #1 (720p, no facecam) → A or C. A crops 404×720 and upscales ×2.67, so it **will look soft**. The UI warns before export.

**Captions (.ass, libass burn-in)**
- **Files:** one `.ass` per clip and format, written by `captions_ass.py`.
- **Burn-in:** ffmpeg runs with its working folder = the clip's tmp folder and a relative file name, which avoids Windows path escaping. The filter is `ass=c.ass:fontsdir=fonts:shaping=complex`.
  - Not `subtitles=`: in ffmpeg 6.1 that filter shapes "simple" (Unicode presentation forms) and has no shaping option. Cairo lacks the isolated alif / lam / hamza forms, so they came out as **empty boxes** (measured, §20).
  - The style's `Encoding` is −1 (libass picks the text direction from the text). With 1 the base direction is left-to-right and bidi runs separately per colour run, so the highlighted Arabic word landed on the **wrong side**. Measured: the first word sat at 0.06 of the line width with 1 and at 0.93 with −1. English is unchanged (0.18 both).
- **Words per line:** 1–3 words, wrapped by **measured pixel width** (≤ 800 px at 1080 wide), not by character count.
- **Size calibration:** libass scales each font by its own metrics, so one size value draws a different visible size per font. Each font was calibrated on rendered libass frames (complex shaping) in P2, and the preview uses the same values. A test re-measures them on every run (± 3 %).
  - Montserrat ExtraBold: "H" = 0.45 × fs, em = 0.643 × fs.
  - Cairo Black: alif = 0.37 × fs, em = 0.529 × fs.
  - Lalezar: alif = 0.36 × fs, em = 0.633 × fs.
  - Line width is measured with HarfBuzz shaping (`uharfbuzz`) at the em size, plus 2 × outline.
- **Colours:** the current word turns highlight yellow #FFD60A, the rest stay white #FFFFFF, with a black outline. No shadow.
- **Language rules:**
  - EN: UPPERCASE option.
  - AR: no uppercase, **no letter-spacing**, RTL. Needs libass with HarfBuzz + FriBidi.
    - The Linux dev / CI ffmpeg 6.1.1 has libass 0.17.1 + HarfBuzz 8.3.0 + FriBidi 1.0.13.
    - The Windows LGPL build is checked when the sidecars are fetched (P4 / P5). This cloud box cannot run it.
- **Arabic gate:** before any Arabic burn-in, `verify_arabic` renders test lines through the same filter and checks 4 things:
  1. The isolated alif is solid, not an empty box (inner fill 1.00 vs 0.00 when broken).
  2. The letters are joined (width ratio matches HarfBuzz joined shaping).
  3. The line runs right-to-left.
  4. With colour tags between the words, the first word still sits on the right.
  - If any check fails, an `.srt` is written next to the clip instead.
- **Caption words** come only from segments that pass the WORDS gate (§4.5).
- **Fonts** are bundled (offline, OFL): Montserrat ExtraBold (EN), Cairo Black and Lalezar (AR). `tools/fetch_fonts.py` fetches them (SHA-256 pinned, OFL licence files included). They are git-ignored.
- **Sizes and safe zones:** in `03_Phase1_UI_Spec.md` §14.

**File names**
```
Videos\ClipForge\Helldivers 2\HELLDIVERS 2_04-12-2024_8-56-29-913\
    Helldivers2_Skill_01_10m26s_16x9.mp4
    Helldivers2_Skill_01_10m26s_9x16.mp4
```
- Pattern: `<Game>_<Skill|Funny|Marked>_<rank>_<clip start in the VOD>_<format>.mp4`.
  - Game = the profile title without spaces or symbols (`Helldivers2`; `Clip` for generic).
  - The rank is the overall rank: 01 = best of this VOD.
- An existing file is **never overwritten**: `_v2`, then `_v3`, is added instead.
- Default folder: `Videos\ClipForge\<game title>\<VOD name>\` (CLI `--out` changes it, and the job remembers it).

---

## 13. Edge cases & recovery

| Case | Handling |
|---|---|
| File still recording | `VOD_STILL_RECORDING`; the Home row offers "Try again" |
| VFR recording | Detected in INGEST; times from timestamps; export CFR at the rounded average fps |
| Silent / duplicate tracks (VOD #1: 1 silent + 2 identical) | Auto-ignored / de-duplicated → mix mode |
| No mic track | Mix mode + Home tip "Put your mic on its own track" |
| Very quiet audio (VOD #1: −34.4 LUFS) | Analysis: YAMNet input is gained to ~−35 LUFS (level effect measured in P2, §20); loudness signals are relative to local baselines. Export: the measured gain + limiter method lifts it to −14 LUFS (§12); the noise floor rises — reported in QC. |
| Game running → VRAM taken | Free-VRAM check → `paused` + "Close your game" / "Use CPU instead" |
| Out of memory in a GPU stage | Retry once on the smaller tier or CPU; logged |
| GPU stage much slower than usual (driver spilled VRAM into system RAM) | Stage speed is logged; below its floor → warning "Close other apps that use the graphics card" |
| Engine crash / hang | Rust core restarts it; job resumes from the last finished stage |
| App closed mid-job | Job Object kills the children; next start shows "Interrupted — Resume" |
| PC sleep / hibernate | Same resume path |
| Old or missing Vulkan driver | DIRECTOR skipped + `DRIVER_OLD` hint; clips still produced (S_pre) |
| Unicode / Arabic paths and names | UTF-8 everywhere, args as lists. Tested with an Arabic folder name on Windows in P2. |
| Disk space low | Checked before a job (cache) and before export (bitrate × duration) → `DISK_LOW` with the needed GB |
| Unsupported codec / corrupt file | `VOD_UNREADABLE` with the codec name |
| 8-h+ VOD | Everything streams; nothing loads the whole video into memory; ETA shown |
| Same VOD added twice | Fingerprint → opens the existing one |
| VOD moved or renamed | Fingerprint match on re-add relinks the path; status `missing` until then |
| Ultrawide / 4:3 | OCR off, audio-only scoring, centre crop |
| HDR recording (BT.2020 PQ / HLG) | Detected in INGEST. Export tone-maps to BT.709 SDR (`zscale` + `tonemap`, or `libplacebo` — which one our LGPL build has is checked in P2). If neither exists → warning "HDR recording — colours may look washed out". |
| Windows N / KN (no Media Feature Pack) | S0 checks for it: `h264_mf` and WebView2's H.264 playback need it. Missing → fail row with the install link. |
| Videos folder redirected (e.g. OneDrive) | The export folder comes from the Windows known-folder API (`FOLDERID_Videos`), never a hard-coded path. Inside OneDrive → one-time warning (upload traffic, files-on-demand) + offer a local folder. |
| Antivirus flags the engine | v0.1 test builds: unsigned installer + plain CPython folder, so SmartScreen warns ("More info → Run anyway"). P5: signed build + Nuitka **standalone folder** (fix B10). Missing engine → "Repair install" message |
| Model download cut | HTTP Range resume + SHA-256 check |

---

## 14. Security, privacy & licences

- **Network:** offline after setup. No telemetry. Logs stay local; "Export logs" makes a zip and the user decides where it goes.
- **Local attack surface:**
  - The engine opens no port.
  - llama-server binds 127.0.0.1 only, with a random port + random API key, and lives only during DIRECTOR.
- **Tauri:**
  - Strict CSP: `default-src 'self'; connect-src ipc: http://ipc.localhost; img-src 'self' asset: http://asset.localhost data: blob:; media-src 'self' asset: http://asset.localhost blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:`. No remote origin anywhere; scripts only from the app itself.
  - Capabilities: `core:default`, `dialog:allow-open` (file pickers) and `opener:allow-reveal-item-in-dir` ("Show in folder" can only point at a file, never open or run it).
  - The asset protocol is limited to `$APPLOCALDATA/cache/**` = `%LOCALAPPDATA%\com.tendigital.clipforge\cache\**` (thumbnails + proxies).
  - No shell plugin: the Rust core starts the engine itself (`std::process`) from the bundled engine folder.
- **Licence keys (P5):**
  - A free Cloudflare Worker signs an Ed25519 token after the store confirms the key. The app verifies it offline with the public key.
  - The private key lives only in the Worker's secret store, **never in the repo**.
- **Third-party licences** (each re-checked from its LICENSE file before it is added; all are listed on the About screen):

  | Component | Licence |
  |---|---|
  | FFmpeg | LGPL-3.0+ (BtbN `lgpl-shared` 8.1 build: `--enable-version3`, no `--enable-gpl` / `--enable-nonfree`, checked by `tools/win/smoke_bundle.py`). Separate exes, LICENSE + SOURCE.txt in `engine\ffmpeg\`. GPL build NOT shipped (no x264); CI uses one only to make test media. |
  | CPython 3.12 (python-build-standalone) | PSF-2.0, with its bundled libraries' licences (`engine\python\LICENSE.txt`) |
  | Python packages (numpy, onnxruntime, OpenCV, PyAV, CTranslate2, …) | Each one's licence, listed in `engine\licenses\THIRD_PARTY_NOTICES.txt` (made from the wheels' metadata by `build_bundle.py`) |
  | faster-whisper / CTranslate2 | MIT |
  | Whisper weights | MIT |
  | YAMNet | Apache-2.0 |
  | Silero VAD | MIT |
  | RapidOCR / PaddleOCR models | Apache-2.0 |
  | llama.cpp | MIT |
  | Qwen3-VL | Apache-2.0 |
  | YuNet | MIT |
  | Fonts | OFL |
  | Icons (Lucide) | ISC |

- **NVIDIA speed pack** (cuBLAS only, no cuDNN: §7.1): the app downloads NVIDIA's own wheel from PyPI on the user's PC and unpacks 2 DLLs; nothing from NVIDIA is inside the installer. Redistribution terms are still checked before release. If they block it, the fallback is whisper.cpp Vulkan (§4.5).

---

## 15. Repo file tree (target — filled from Phase 2 on)

```
clipforge-ai/
├─ README.md · CLAUDE.md · HANDOFF_LATEST.md · .gitignore
├─ docs/
│  ├─ 00_PRD_v1.0_original.md        Sam's PRD, unchanged
│  ├─ 01_PRD_Review_v1.md            review + Step 0 answers
│  ├─ 02_Phase1_Architecture.md      this file
│  └─ 03_Phase1_UI_Spec.md           screens, tokens, strings
├─ engine/                           Python 3.12 (P2 →)
│  ├─ pyproject.toml
│  ├─ clipforge_engine/
│  │  ├─ __main__.py                 protocol loop (stdin/stdout)
│  │  ├─ stdio.py                    private protocol pipes; fd 0 / standard input → NUL
│  │  ├─ stdio_probe.py              Windows: which calls on stdin wait while the main thread reads it
│  │  ├─ protocol.py                 message types + validation
│  │  ├─ db.py · migrations/         SQLite (single writer)
│  │  ├─ hardware.py                 nvidia-smi / DXGI / Vulkan · tiers · free VRAM
│  │  ├─ media.py                    ffprobe/ffmpeg wrappers · encoder probe
│  │  ├─ profiles.py                 load + validate + extends
│  │  ├─ scoring.py                  §5 formulas — pure functions, unit-tested
│  │  ├─ captions_ass.py             .ass writer (EN + AR) · calibration · Arabic gate
│  │  ├─ encoders.py                 H.264 encoder choice (1-s test, cached) + per-encoder args
│  │  ├─ marks.py                    marks.jsonl import + start-time matching
│  │  ├─ models.py                   download + SHA-256 + resume · Whisper load (seeded)
│  │  ├─ yamnet.py                   YAMNet front end (numpy) + ONNX session
│  │  ├─ cli.py                      P2: clipforge run "<vod>" --mode both
│  │  ├─ workers/whisper_worker.py   P3 (GPU stages in their own process); P2 runs WORDS in-process
│  │  └─ stages/ common · ingest · hear · see · pick · words · director (P3) · snap · preview · render
│  ├─ profiles/ generic.json · helldivers2.json
│  └─ tests/ unit/ · fixtures/       synthetic media made by ffmpeg — no real VODs in git
├─ app/                              Tauri v2 + React 18 + TS + Vite + Tailwind (P4 →)
│  ├─ src/
│  │  ├─ content/strings.json        ALL UI text, EN + AR, product name (ONE file)
│  │  ├─ theme/tokens.css            §3 of the UI spec
│  │  ├─ engine/bridge.ts            typed protocol client
│  │  ├─ screens/ Setup · Home · JobSheet · Processing · Review · Export · Settings
│  │  └─ components/
│  └─ src-tauri/
│     ├─ src/ main.rs · engine.rs (spawn from launch.json, watchdog, restarts) · winjob.rs (Job Object) · applog.rs · hotkey.rs + tray.rs (P4)
│     ├─ capabilities/default.json   core + dialog open + reveal-in-folder, nothing else
│     ├─ icons/                      our own icon (icon.svg → `tauri icon`)
│     ├─ engine-dist/                git-ignored; made by tools/win/build_bundle.py → <install>\engine\
│     ├─ Cargo.toml · Cargo.lock · rust-toolchain.toml
│     └─ tauri.conf.json             no installer hooks: closing ClipForge.exe ends its Job Object, so engine + ffmpeg end too
├─ tools/
│  ├─ win/build_bundle.py            engine-dist: portable CPython 3.12 + hashed wheels + LGPL ffmpeg + YAMNet + fonts (all pinned, SHA-256)
│  ├─ win/smoke_bundle.py            starts the bundle like the app; ffmpeg licence + encoders, YAMNet, OCR, libass, Arabic, no .pyc writes
│  ├─ win/lock_age.py                Cargo.lock + package-lock.json: every package ≥ 14 days old (crates.io / npm publish time)
│  ├─ win/requirements-test.lock     pytest for the Windows CI run (never shipped)
│  ├─ dev_bridge.py                  dev only: browser UI ⇄ engine over local HTTP (screenshots on the cloud box)
│  ├─ fetch_sidecars.ps1             P3: llama.cpp Vulkan, pinned + SHA-256 · build_engine.ps1: P5 (Nuitka)
│  ├─ yamnet_to_onnx.py              Google yamnet.h5 → yamnet.onnx (SHA-256 pinned, checked vs numpy)
│  ├─ fetch_fonts.py                 caption fonts + OFL licences (SHA-256 pinned)
│  └─ scoreboard/                    KEEP / DELETE review page (P2)
└─ .github/workflows/
   ├─ engine-tests.yml               Linux unit tests on every push/PR
   └─ windows-build.yml              bundle → smoke → engine tests on the bundled Python → NSIS installer → private pre-release ([win-build] in the commit message)
```

---

## 16. Testing strategy

| Level | What | Where |
|---|---|---|
| Unit | Every §5 formula · profile validation + `extends` · protocol framing · `.ass` writer (incl. Arabic RTL) · file-name date parsing · mark matching · `edl.json` schema | Linux CI, every push |
| Golden run | Synthetic VOD made by ffmpeg (test pattern + tones + silence + text) → full CPU pipeline. Assert clip times and output loudness (−14 ± 1 LU, TP ≤ −1). | Linux CI |
| Quality gate | Sam's real VODs → KEEP/DELETE scoreboard → precision@10 | Sam's verdicts |
| Windows + GPU | NVENC, CUDA/Vulkan, paths, hotkey | Sam's PC: Remote Control (best) or `RUN_TEST.bat` → ONE verdict line |
| UI | Screenshot of every screen in EN + AR, plus its loading / error / empty states | P4 |

---

## 17. Top risks

| # | Risk | Mitigation |
|---|---|---|
| 1 | **Boring clips** — the real product risk | Quality gate (P2/P3) on Sam's VODs BEFORE any UI work |
| 2 | VOD #1 has no voice → funny detection untested | VOD #2 with Sam's mic (ideally on its own track) |
| 3 | HD2 HUD OCR cost / accuracy (busy HUD, HUD scale settings) | Change-gated OCR + call budget; measured in P2 |
| 4 | Whisper accuracy on Gulf Arabic | Test on an Arabic-voice VOD; else AR captions = beta |
| 5 | Game keeps VRAM while processing | Free-VRAM check + pause + CPU path |
| 6 | Packaging / licences (CUDA libs, LGPL notice, model terms) | Checked before each dependency ships; whisper.cpp fallback |
| 7 | 720p sources → soft 9:16 | Warn in Job sheet; layout C (full frame + blur) keeps more detail |

---

## 18. Measured on VOD #1 (2026-12-03)

| Item | Value | Means |
|---|---|---|
| File | `HELLDIVERS 2_04-12-2024_8-56-29-913.mp4` · 1.768 GB · 37:13 (2,233.0 s) | — |
| Video | H.264 High · 1280×720 · 30/1 fps (avg_frame_rate = r_frame_rate → likely CFR; full timestamp check in P2) · yuv420p · BT.709 · 6.0 Mbps | 16:9 export at 720p; 9:16 upscale ×2.67 |
| Keyframes | every 1.0 s in the first 120 s (120 keyframes); full file checked in P2 | keyframe-only scan ≈ 1 fps |
| Keyframe scan test (20 s) | `-skip_frame nokey` alone → 599 frames out · with `-fps_mode passthrough` → 20 | passthrough is required (§4.3) |
| Audio track 1 | AAC stereo 44.1 kHz · **−34.4 LUFS** · LRA 16.1 LU · true peak −6.0 dBTP | quiet mix — +20.4 dB to reach −14 |
| Audio track 2 | **silent** (−70 LUFS, 2 kbps) | likely an empty mic track |
| Audio track 3 | same as track 1 (−34.4 LUFS · LRA 16.1 · true peak −6.1) | duplicate → ignored |
| Chapters | 0 | no OBS markers |
| Container tag | `Lavf60.3.100` | — |
| HUD texts | see §10 | profile v0 events |
| REINFORCE frames | 15:07: menu row highlighted, code being entered · 17:26: in-world beacon + drop-pod camera + "DROPPED BREAKER −1" | candidate death cues at weight 0 (§10, §20) |
| Export loudness test (clips at 10:26 and 9:56) | gain + 4× oversampled limiter at −2.0 dBFS, AAC-encoded, then measured: pass 2 → **−14.5 / −14.1 LUFS** · true peak **−1.6 / −1.8 dBTP** · LRA 7.6 / 9.1 LU | the §12 method; both pass QC (−14 ± 1, TP ≤ −1) |
| P2 pipeline on VOD #1 (cloud CPU, no GPU) | INGEST 5.1 s · HEAR 35.8 s · SEE 72.1 s (2,233 keyframes, 586 OCR calls) · PICK 0.14 s → 1 m 48 s for 37 min | §4; Sam's PC will be faster (GPU decode) |
| Audio tracks (INGEST) | track 1 = mix · track 2 = silent → no mic · track 3 = duplicate of track 1 (21 ms early) | funny on VOD #1 relies on laughs + death cues; contrast needs a mic track (§5) |
| P2 clips (PICK) | 10 = 5 funny + 5 skill · 9.3–56.5 s long (mean 25.5 s) · spread over the whole VOD (0:16 to 33:22) | Sam judges them in the scoreboard (§19) |
| P2 WORDS (CPU int8, beam 1, seed fixed) | Whisper heard 358.7 s (16 % of the VOD) in 90.4 s, RTF 0.25 (0.09–0.65 per clip); stage 96.7 s with the model load · gate removed 33 segments: 20 unsure (< 0.6), 9 repeated text, 4 known hallucinations · kept 8 words: 1 in clip 1 (under the 2-word minimum) + a 7-word sentence 5 s after clip 3's end | **0 of 10 clips with burned captions.** The caption test needs VOD #2 (Sam's mic). |
| P2 SNAP | 10 clips, mean cut-point move 0.66 s · 0.05 s | §4.7 |
| P2 PREVIEW | 10 thumbnails + waveforms · 3.4 s | proxy in P4 (§4.8) |
| P2 RENDER (`libx264`, no GPU here) | layout A: 20 files in 263.9 s · layout C: 20 files in 241.9 s · 2–3 loudness passes per clip · 16:9 at 5 Mbps, 9:16 at 8 Mbps → 6.0–60.8 MB per file | NVENC does this on Sam's PC |
| P2 export QC (40 files) | **40 / 40 pass:** −14.0 to −13.6 LUFS · true peak −1.9 to −1.7 dBTP · frame counts exact | §12 method holds on all 10 clips |
| P2 full job | ≈ 8 min of compute for 37:13 of video (477 s with layout A: INGEST 5.1 + HEAR 35.8 + SEE 72.1 + PICK 0.1 + WORDS 96.7 + SNAP 0.1 + PREVIEW 3.4 + RENDER 263.9) | 4-core cloud CPU; Sam's PC will be faster |
| P2 frame check of the final clips (6 frames each, my reading) | Strong moments: #4 bot drop + explosion + "AREA SECURED" · #5 the "ELIMINATED" death screen · #9 the diver tumbles to the ground · #2 a fight under the shield. Weak: #6, #8, #10 are mostly running through fog; #3 is dark with little motion (0.03) | **Sam kept all 4 I called weak** (next row, §20): my reading is not a drop rule for DIRECTOR |
| P2 Sam's verdict (scoreboard, 2026-12-03) | **KEEP 10 / 10** · funny 5 / 5 · skill 5 / 5 · DELETE 0 · no reasons ticked · the same line pasted in chat | pass mark (≥ 6 / 10 funny) met on VOD #1 · no DELETE examples yet, so nothing to tune the weights down with |

How it was measured:
- `ffprobe` (format, streams, chapters) and keyframe timestamps over the first 120 s.
- `ebur128=peak=true` per track over the full file (integrated, LRA, true peak).
- A 16-frame contact sheet + frame checks at 15:07 and 17:26.
- A 20-s keyframe-scan frame count, with and without passthrough.
- 2 export passes per clip, each measured with `ebur128=peak=true` on the encoded AAC.
- P2: the engine's own stage timings (SQLite `stage_runs`, run logs) and QC (`exports.qc_json`: `ebur128=peak=true` + frame count on every encoded file); a 6-frame contact sheet of every final 16:9 clip.
- Sam's verdict: the scoreboard's `labels` collection (10 documents, read back as data) and `clipforge label` into the job's `labels` table (5 funny KEEP + 5 skill KEEP).

---

## 19. Phase 2 plan — "Clip Brain v0" (command line, no UI)

**Status: all 9 steps built. Sam's verdict on VOD #1: 10 / 10 KEEP (2026-12-03). APPROVED by Sam on 2026-12-04**, who picked "App first" as the next step (`docs/04`). VOD #2 is still wanted for the funny + caption test.

| # | Build step | State |
|---|---|---|
| 1 | Engine skeleton: protocol loop, SQLite migrations, CLI (`clipforge run "<vod>" --mode both --formats 16x9,9x16`) | DONE |
| 2 | INGEST (track roles, game from file name) | DONE |
| 3 | HEAR: YAMNet ONNX + loudness | DONE |
| 4 | SEE basic: motion, inactive parts, HD2 HUD events (ROIs measured on VOD #1 full-res frames) + a check of the death/respawn candidates | DONE |
| 5 | PICK + scoring, with a unit test for every formula | DONE |
| 6 | WORDS: CPU here, CUDA on Sam's PC | DONE (CPU measured; CUDA path untested until Sam's PC) |
| 7 | SNAP | DONE |
| 8 | RENDER: 16:9 + 9:16 (layouts A + C) with captions + loudness QC | DONE (40 / 40 QC pass on VOD #1) |
| 9 | Scoreboard: top 10 per VOD with thumbnails + clip files → Sam marks KEEP / DELETE | DONE: private page with the 10 clips, marks saved in its database |

- **Tests:** 241 engine unit tests pass here. CI (`engine-tests`) runs them on every push or PR that touches the engine.
- **Scoreboard:** https://claude.ai/artifact/L2572qFCDdSCGGHeKCDwhw (private; VOD media lives only there, never in git).

**Pass mark:** ≥ 6/10 KEEP (funny). **VOD #1: 10 / 10 KEEP** (funny 5 / 5, skill 5 / 5) → met. VOD #1 has no voice on it, so VOD #2 (Sam's mic) is still the real funny + caption test.

**What Sam does for P2**
- Network cards: `huggingface.co` + `us.aws.cdn.hf.co` approved (Whisper weights). `storage.googleapis.com` (YAMNet) needed no card.
- Scoreboard: **done** 2026-12-03. All 10 marked KEEP on the page, and the same line pasted in chat.
- Send **VOD #2**:
  - 20–60 min **with your voice** (mic) on its **own track**. VOD #1's mic track was silent, so check the recorder's mic-track setting first.
  - Some laughs or funny chaos.
  - Tell me the language (EN / AR / mixed).

---

## 20. Corrections log

**Owner review (2026-12-03):** an independent reviewer judged v1 as Sam would → **FIXES** (9 must-fix + 5 should-fix). The main claims were re-measured on VOD #1 first; all fixes are applied in v1.1.

| Date | Said | Correct |
|---|---|---|
| 2026-12-03 | In chat: "REINFORCE shows up when someone died" | **Partly right.** The menu text alone is not a death signal: REINFORCE is always listed while the stratagem menu is open. But on VOD #1, 15:07 shows the REINFORCE code being entered (likely a teammate being called back), and 17:26 shows the in-world REINFORCE beacon + drop-pod camera + "DROPPED BREAKER −1" (likely the player respawning after a death). Plain menu text stays in `rejected`; `respawn_drop`, `reinforce_call` and `dropped_item` are candidate events at weight 0 until verified in P2. |
| 2026-12-03 | v1 draft: "REINFORCE rejected — not a death" | Too strong — see the row above. Fixed in §10. |
| 2026-12-03 | v1: export loudness = two-pass `loudnorm` linear | Replaced by the measured gain + limiter method (§12). `loudnorm` linear fell back to dynamic mode on VOD #1 clips. |
| 2026-12-03 | v1: keyframe scan with `-skip_frame nokey` only | It also needs `-fps_mode passthrough` (measured: 599 vs 20 frames for 20 s). |
| 2026-12-03 | v1: free VRAM from DXGI `QueryVideoMemoryInfo` | That is per-process. Free VRAM now comes from system-wide counters (§6). |
| 2026-12-03 | v1: `edl.json` example skill = 0.58 | The §5 math gives 0.61 (§9). |
| 2026-12-03 | v1: "no out-of-memory crash", "anti-cheat safe", "level doesn't matter", "exactly 1 fps", "CFR" | Reworded to what is designed or measured; the rest is marked verify. |
| 2026-12-03 | §4.2 / §10: YAMNet analysis level −23 LUFS ("VOD #1 would under-score without it") | **−35 LUFS.** Measured in P2 with our YAMNet ONNX on 40 ESC-50 laugh clips + 10 fireworks clips (CC BY-NC, test data only, not shipped) and 40 × 5-s VOD #1 game windows. Laugh over game audio, mean peak laugh score by mix level: −45: 0.241 · −35: 0.236 · −23: 0.180 · −20: 0.157 (laugh = game level); false laughs on game-only audio max 0.15 at −35 vs 0.33 at −23. Laugh alone: −50: 0.382 · −40: 0.483 · −30: 0.490 · −23: 0.475 · −16: 0.432. Explosion (fireworks) alone: −50: 0.43 · −40: 0.82 · −30: 0.95. On VOD #1 itself, +12.6 dB (to −23) lowered laugh / explosion / gunfire mean scores ×0.58 / ×0.59 / ×0.70; speech ×0.97. |
| 2026-12-03 | §4.1: duplicate = waveform correlation > 0.95 | Correlation is now the peak within ±0.25 s lag (`tuning.tracks.dup_max_lag_s`). VOD #1 track 3 = track 1 shifted 21.0 ms earlier: 0.9958 at that lag, 0.12–0.19 at lag 0. VOD #1 audio is dual-mono (L/R correlation 1.0). |
| 2026-12-03 | §4.1: VFR / keyframe check over the whole file | Sampled: first 120 s + 9 × 20-s windows (`-read_intervals`). The full packet scan took 55.5 s on a cold disk for VOD #1; sampled 1.1 s. A full scan of VOD #1 confirmed CFR (66,990 packets) and 2,233 keyframes, gap max = median = 1.0 s. INGEST total 5.1 s (2 s of it is the still-recording check). |
| 2026-12-03 | §4.1: mic = "high Speech share, few game sounds" | Exact: share of 0.48-s hops with Speech ≥ `speech_patch_min` (0.5) must be ≥ `mic_speech_min` (0.5), and explosion/gunfire ≥ `game_patch_min` (0.3) ≤ `mic_game_max` (0.2). Samples get the same analysis gain as HEAR. |
| 2026-12-03 | §10: profile keys | Added: `audio_groups`, `tuning.tracks`, `tuning.analysis_gain_max_db`, `signals.top_k` / `silent_lufs` / `motion_block_s`, `ocr.event_merge_s`. |
| 2026-12-03 | §15 tree: `engine/cli.py` | Lives inside the package (`clipforge_engine/cli.py`) so the `clipforge` entry point and the Nuitka build find it. |
| 2026-12-03 | Verify items (P2) | Resolved: all 22 YAMNet class names match the official class map (521 classes) · Silero VAD ships in faster-whisper 1.2.1 · RapidOCR 1.4.4 models ship inside the wheel (no download) · YAMNet ONNX is converted by `tools/yamnet_to_onnx.py` from Google's `yamnet.h5` (SHA-256 pinned): max diff vs an independent numpy reference 6.97e-07, Silence → Silence 1.0, flite speech → Speech 0.993, 1,707 patches/s on CPU (VOD #1 in ≈ 2.7 s). |
| 2026-12-03 | §4.3: OCR when the ROI changes ≥ 12/255 and is stable (< 4/255) on the next keyframe | **Missed most cues on VOD #1** (truth = every keyframe OCR'd): bot_drop 11/11, mission_end 1/2, rare_sample 2/22, player_down 0/1, teammate_down 0/6 in 303 calls — HUD text fades in over a moving world, so "stable" rarely holds. Replaced by the **text-presence trigger** (§4.3): 11/11 · 2/2 · 17/20 · 1/1 · 3/6 + all candidates, 586 calls (budget 621). |
| 2026-12-03 | §4.3: ROIs cropped at full resolution | Scaled to a 720p reference inside ffmpeg (`ocr.ref_height`), so edge thresholds and OCR sizes hold at 1080p / 1440p / 4K. Test: the same HUD text at 720p and 1080p gives the same event. |
| 2026-12-03 | §4.3: OCR budget ≤ 2,000 per 3 h | **3,000** (`ocr.max_calls_per_3h`): ≈ 51 ms per call on CPU (685 s / 13,398 calls in the truth pass); VOD #1 used 586 of 621. RapidOCR runs grey, without the angle classifier, detection side 160 (HUD text is horizontal). |
| 2026-12-03 | §10 HD2 v0: mc_warning (skill 0.3), mission_end = "Democracy Officer", reinforce_call | **v1:** mc_warning rejected (zone warnings, 30× in 37 min, not tied to a play); mission_end matches the end-of-mission lines only (the same speaker opens the mission, 0:08); reinforce_call rejected (10–30 s after the death the world_center cues already mark). Death cues verified: player_down (funny 0.6), teammate_down (funny 0.3). |
| 2026-12-03 | §5: loud(W) = clip((max (M − B) − 3) / 12) | **Saturated** on VOD #1: max (M − B) over a window p50 = 16.8 dB, 81 % of windows ≥ +15 dB → 1.0 (10-s blocks: 44 %). Now the window's max is **ranked among the active 10-s blocks** (0 under +3 dB): p50 0.76, p90 0.96, none at 1.0. The +3/12 scale stays for anchors. |
| 2026-12-03 | §5: contrast on the mic, else the mix | **Mic track only.** On the VOD #1 mix (no mic: track 2 was silent) contrast fired 193 anchors in 37 min (one per 12 s, on game sounds) and was 1.0 in 78 % of windows. Without a mic it is re-scaled away. Its anchor now sits on the outburst (the loudest moment of the after-span), not up to 3 s before it. |
| 2026-12-03 | §5: S_pre = max(S_funny, S_skill) picks the clips in mode "both" | On VOD #1 that gave **10 skill / 0 funny**: S_skill p90 0.53 vs S_funny p90 0.35 — the scales don't compare. Mode "both" now splits the slots (§4.4 step 5): funny evidence → ranked by S_funny; the rest → by S_skill; interleaved. VOD #1: 5 funny + 5 skill. |
| 2026-12-03 | §4.4: merge → split → widen | Widening re-created overlaps: 56 of 130 neighbour windows shared seconds (the same moment could be picked twice). A settle step now merges (≤ 60 s) or cuts halfway. VOD #1: 70 windows, 0 overlaps. |
| 2026-12-03 | §4.4: a clip = its whole window | A funny clip is its funny part (the funny anchors' own spans): VOD #1's top laugh went from a 59.4-s window to a 15.0-s clip. Skill clips keep the window. |
| 2026-12-03 | §5 ACTION on HD2 | Measured, not changed yet: on the VOD #1 mix YAMNet explosion p99 = 0.052, gunfire p99 = 0.012, so with a_g = 0.10 action is 0 in 94 % of windows. Tuned in P3 with Sam's KEEP / DELETE labels (or a game track). |
| 2026-12-03 | §12: burn captions with `subtitles=c.ass` | **Arabic alif / lam / hamza came out as empty boxes.** ffmpeg 6.1's `subtitles` filter shapes "simple" (Unicode presentation forms), and Cairo has no isolated forms for those letters. Now `ass=c.ass:fontsdir=fonts:shaping=complex` (HarfBuzz). Check 1 of the Arabic gate catches it: inner fill 0.00 broken vs 1.00 fixed. |
| 2026-12-03 | §12: .ass style `Encoding` 1 (the usual value) | **The highlighted Arabic word was drawn on the wrong side.** Found by looking at rendered VOD #1 frames; the tests had passed. With 1 the base direction is left-to-right and each colour run is reordered on its own, so the first word sat at 0.06 of the line width (left). With −1 libass takes the direction from the text: 0.93 (right). English unchanged (0.18 both). Now check 4 of the Arabic gate, plus a regression test that sets 1 and must fail. |
| 2026-12-03 | §4.5: every Whisper segment becomes caption words | **VOD #1 run 1 burned captions from every segment:** mostly game-chat lines Whisper was unsure of, plus subtitle-credit hallucinations (the gate later caught "ترجمة نانسي قنقر" ×3 and "اشتركوا في القناة"). Now the WORDS gate (§4.5): blocklist → same text in ≥ 3 segments → repetition loop → mean word probability < 0.6, and a clip needs ≥ 2 kept words. Final VOD #1 run: 33 segments gated out, captions on 1 of 10 clips. The real caption test needs VOD #2 (Sam's mic). |
| 2026-12-03 | §4.5: segment confidence from avg_logprob / no_speech_prob / compression ratio | Those values belong to Whisper's whole 30-s decode window: every segment in it carries the same number. The gate uses the words' own probabilities. |
| 2026-12-03 | §4.5: check the language per segment | Tested, rejected: on 1–3-s segments the language ID flips with ±0.5 s of padding (ar 0.54 ↔ 0.94; en 0.25 ↔ ar 0.76). One language per job (`caption_lang_locked`). |
| 2026-12-03 | §4.5: Whisper output is repeatable | **Not by default:** the temperature fallback samples at random. VOD #1 clip 9 gave "المترجم الى الهواء" in one run and "ترجمة نانسي قنقر" in the next. The CTranslate2 seed is now fixed when the model loads (`models.WHISPER_SEED`); two separate processes then gave identical words. |
| 2026-12-03 | §4.5: model = "large-v3-turbo" | Pinned: `dropbox-dash/faster-whisper-large-v3-turbo` (the old name `mobiuslabsgmbh/…` redirects there) at a fixed revision, SHA-256 per file. Download hosts: `huggingface.co` + `us.aws.cdn.hf.co` (Sam approved both network cards). |
| 2026-12-03 | §4.7: silence = momentary loudness M below the baseline at t | M is a 400-ms window that ends at t, so it is placed at t − 0.2 s. PICK's own span is stored (`pick_span`), so a re-run snaps from the same start, not from the last snap. |
| 2026-12-03 | §4.8: the 960×540 proxy is made in P2 | Moved to P4, with the Review screen that plays it. Nothing reads it before then. |
| 2026-12-03 | §4.9: one ffmpeg run with `split` makes both formats | One run per format: each file's QC stays separate, and one failed format can be redone alone. |
| 2026-12-03 | §12: 9:16 layout A crop | A clip with `crop_x` = 0 started the crop at x = 2 (the even-number helper has a floor of 2). Fixed, with a test. VOD #1 outputs were not affected (HD2 uses `crop_x` 0.5). |
| 2026-12-03 | §12: encoder order ends at `h264_mf` | `libx264` added last, for dev / CI only (the shipped LGPL build has none). This cloud box has no GPU, so every P2 render here used `libx264`. |
| 2026-12-03 | §12: bundled caption fonts (source not stated) | Static instances from `fonts.gstatic.com` (libass can't reliably pick a weight inside a variable font), fetched by `tools/fetch_fonts.py`, size + SHA-256 pinned, OFL files included. Line width is measured with HarfBuzz (`uharfbuzz` 0.57.0). |
| 2026-12-03 | §18 frame check: "#3, #6, #8, #10 are weak; the vision check (DIRECTOR, P3) is meant to drop running-only clips" | **Sam kept all 10, those 4 included.** "Running only = weak" was my reading, not Sam's taste. DIRECTOR's `keep: false` must agree with Sam's labels before it can drop anything: VOD #1's 10 KEEP clips are its first test set, and it must not drop any of them. |
| 2026-12-04 | §15: `tools/build_engine.ps1` = Nuitka `--standalone`; `windows-build.yml` in P5 | **App first** (Sam, `docs/04`): `windows-build.yml` comes now. `build_engine.ps1` first packs an embedded Python 3.12 + the engine; Nuitka (code protection) stays in P5. New dev-only `tools/dev_bridge.py` lets the browser UI talk to the engine on the cloud computer for screenshots. |
| 2026-12-04 | §7: `export.done {path, lufs, true_peak_db}`; `export.start` takes `caption_style` | A batch makes many files, so each finished file now sends `export.file` (path + QC) and the batch ends with one `export.done` (§7.1). `caption_style` waits for the full Review screen (rest of P4); v0.1 keeps the job's caption settings. |
| 2026-12-04 | §3 / §4.9: every job ends with RENDER | **Jobs started by the app stop after PREVIEW.** Sam keeps or deletes clips in Review first; RENDER runs through `export.start` on the kept clips only. The command line still renders at the end (§7.1). |
| 2026-12-04 | §4.8 (row above, 2026-12-03): the 540p proxy waits for P4 | **App first** brings the Review screen now, so PREVIEW makes the proxy for app jobs (540 px high, `[in − 10 s, out + 10 s]`, same encoder chain as RENDER). |
| 2026-12-04 | §7.1 / §14: the `cuda` pack = cuBLAS + cuDNN, first-launch setup about 2.9 GB | **cuBLAS only.** Measured on the CTranslate2 4.9.0 Windows wheel: `ctranslate2.dll` loads only `nvcuda.dll` + `cublas64_12.dll` (cudart is static) and has 0 cuDNN references; `cublas64_12.dll` needs only `cublasLt64_12.dll`. Setup ≈ 2.2 GB (Whisper 1.62 GB + 553 MB). GPU Whisper with this pack is checked on Sam's RTX 3070 (App first step 7). |
| 2026-12-04 | §3: `engine.heartbeat` only while busy | **Every 5 s, idle too,** with the current job / batch and downloads. The app can then tell a hung engine from an idle one; the core restarts it after 60 s with no line. |
| 2026-12-04 | §7: `job.paused {key, params}` | Full shape `{job_id, stage, key, params{need_gb, free_gb}}`, sent every 5 s while Whisper waits for video memory; the next `job.progress` clears it (§7.1). |
| 2026-12-04 | §8 / §14: data in `%LOCALAPPDATA%\ClipForge` | **Data = `%LOCALAPPDATA%\com.tendigital.clipforge`** (Tauri's app-local-data, named after the app identifier). The per-user installer puts the program in `%LOCALAPPDATA%\ClipForge` (product name), so data there would sit inside the program folder, and the uninstaller's "delete app data" box removes `%LOCALAPPDATA%\<identifier>`. Checked by `engine/tests/unit/test_paths.py`. |
| 2026-12-04 | §15 (row above): `build_engine.ps1` packs an embedded Python | **`tools/win/build_bundle.py`** (runs in CI): CPython 3.12.16 from python-build-standalone (no installer, no registry), the 31 hashed wheels of `engine/requirements-win.lock`, FFmpeg 8.1 `lgpl-shared` with renamed exes, YAMNet, fonts, profiles; `.pyc` compiled at build time (checked-hash), so nothing is written into the program folder at run time. `launch.json` is the one description of how to start it, read by the Rust core and by `smoke_bundle.py`. Measured: 5,693 files, 686 MB, longest install path 211 characters (limit 259, 20-letter user name). |
| 2026-12-04 | §14: CSP without `style-src` / `font-src`; asset scope `%LOCALAPPDATA%\ClipForge\cache` | Added for the UI shell: `style-src 'self' 'unsafe-inline'` (React `style={…}` attributes), `font-src 'self' data:` and `img-src … data: blob:` (assets Vite inlines as `data:` URLs, pictures made in the page), `media-src … blob:`. Still no remote origin. Asset scope follows the data folder: `$APPLOCALDATA/cache/**`. The owner review loads the built UI under this CSP and checks for violations (App first step 6). |
| 2026-12-04 | §14: FFmpeg LGPL-2.1+ | The BtbN `lgpl-shared` build is configured with `--enable-version3`, so it is **LGPL-3.0+**. The smoke test fails the build if `--enable-gpl` or `--enable-nonfree` ever shows up. |
| 2026-12-04 | — (new rule) | **Every pinned dependency is at least 14 days old when it is locked**, so a bad release has time to be found and yanked first. Python: `uv pip compile --exclude-newer 2026-11-20T23:59:59Z` (header of `engine/requirements-win.lock`). Rust: `tools/win/lock_age.py` reads each crate's publish time from the crates.io index; 29 crates were moved back to their last version before the cut-off; toolchain 1.97.0 (`rust-toolchain.toml`). npm: `app/package-lock.json` is resolved from scratch with `npm install --before=2026-11-20T23:59:59Z --package-lock-only` (`npm update` does not move a package back); 6 packages moved back (`@types/estree`, `enhanced-resolve`, `postcss`, `source-map-js`, `tinybench`, `tinyexec`); `lock_age.py` checks this lock too. **One exception:** `pin-project-lite` 0.2.19 (published 2026-12-02): a soundness fix, and its maintainer yanked every 0.2.7–0.2.18 (tokio and hyper need ≥ 0.2.11). The 0.2.18 → 0.2.19 diff was read: macro code only, no build script, no dependencies, no file / process / network calls. |
| 2026-12-04 | §3: restart rules | The Rust core restarts the engine after an unexpected exit or a 60-s silence (Job Object terminated first, so no ffmpeg is left behind); exit code 0 or 2 is not restarted; 3 deaths within 60 s → it stops and the UI's Restart button calls `engine_restart`. Engine stderr goes to `logs\app-YYYYMMDD.log` (UTC, 7 days). |
| 2026-12-04 | §7: `labels.set` takes KEEP / DELETE | **`NONE` added = un-keep.** docs/03 §9 says Enter keeps / un-keeps; the app sent DELETE to un-keep, so an un-ticked clip was deleted and counted as a DELETE label. `NONE` makes it a candidate again and removes its label (found driving Review against the real engine). |
| 2026-12-04 | §3 / §7: `queue_position` 1 = next / now (engine) | **0 = runs now, n = n-th in line**, as the UI, the mock and `job.status` already counted. With 1 on an idle lane the app showed a running export as "Waits for the current scan". A clip's first `export.progress` now comes before its loudness passes, so its row never sits on "Queued" while it is being made. |
| 2026-12-04 | §12: layout C = `boxblur` + `eq` | **`avgblur` (two passes per plane) + `lutyuv` (31 of 255 off the luma).** `boxblur` and `eq` are GPL-only in FFmpeg's configure, so the shipped LGPL build has neither: the first Windows smoke test failed on `boxblur`, and `eq` was not on its list. Same look: PSNR 47 dB against the P2 chain on a VOD #1 frame. `tests/unit/test_ffmpeg_lgpl.py` fails on any GPL-only filter in the engine; the smoke list adds `alimiter`, `avgblur`, `lutyuv`. |
| 2026-12-04 | §12: test encode timeout 60 s per encoder | **20 s**, each probe logged before and after. On the GPU-less Windows runner `system.hardware` gave no reply in 300 s (4 hardware encoders × 60 s + kill waits). A child that outlives its kill is no longer waited for. |
| 2026-12-04 | §3: the engine reads commands from fd 0 | **From a private copy of fd 0; fd 0 and the standard input handle point at NUL** (`stdio.py`). Windows CI run 4 showed the real cause of the run-3 hang, and it was not the encoder test (row above): no test encode was ever logged. On Windows, while the main thread waited in a read of the stdin pipe, the two commands that are first to load numpy on their thread never answered: `system.hardware` got no reply in 300 s (it ended only when the smoke test closed stdin), and `vod.add` none in 20 s in `test_engine_loop.py`; the other commands in the same batch answered. **Windows CI run 7 (`v0.1.0-test.7`) confirms the fix:** the smoke test's `system.hardware` answers (`h264_mf` tested in 0.2 s), and that test plus the new first-import test pass on Windows. **It also disproved the explanation written here before that run:** `GetFileType` on the stdin pipe answered in 0.00 s while a read of it was pending (`test_std_input_queries_do_not_wait_for_the_protocol_read`), so it is not the call that waited. **Windows CI run 11 (`v0.1.0-test.11`) measured the calls that do wait** (`stdio_probe.py`, printed by the smoke test). With fd 0 as before `stdio.py`, `PeekNamedPipe` (5.27 s), the C runtime's `fstat(0)` (5.28 s) and numpy's first import (5.36 s) each returned only after the pending read did, when the smoke test wrote its next line; `GetFileType` took 0.0 s. With fd 0 as the engine has it now, all four return at once (numpy's import 0.08 s), and the smoke test fails if one of them ever waits. So in run 4 the circle was: the read waited for the smoke test's next line, the smoke test waited for `system.hardware`'s reply, and that command waited in numpy's import for the read, until stdin closed. Which call inside numpy's import touches fd 0 is not traced (not needed: nothing in the engine can reach the pipe now). A child started without its own stdin also inherited the pipe and could eat a command (now a test). A command running 120 s or more now logs every thread's stack. |
| 2026-12-04 | §12: the test encode is `-c:v <encoder>` alone | **The export's own video arguments.** On the GPU-less runner the bare test passed `h264_mf`, then every proxy and export failed on `-profile:v high` (`h264_mf` takes only `100`, checked in the shipped `avcodec-62.dll`: its own options are `rate_control`, `scenario`, `hw_encoding` and no `profile`). An encoder that cannot take the export arguments is now skipped. The cache key includes the test arguments, so an old `encoders.json` is tested again. |
| 2026-12-04 | §3: `nvidia-smi`, `ffmpeg -version` and the libass check use `subprocess.run` | **Through `procs.CancelToken`** like every other child: no console window, stdin NUL, cancel-aware, bounded wait after a kill (`subprocess.run` waits without a limit after its kill on Windows). |
