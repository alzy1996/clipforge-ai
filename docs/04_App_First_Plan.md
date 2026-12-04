# ClipForge — "App first" plan (v0.1 Windows app)

**Status:** **APPROVED by Sam (2026-12-04)** · build in progress (step 1–2)
**Reads with:** `docs/02` (architecture: §7 protocol, §15 file tree, §16 tests) · `docs/03` (UI spec: screens S0–S6, tokens, EN/AR rules)

---

## 0. Decision (Sam, 2026-12-04)

- **Phase 2 APPROVED.** VOD #1: 10 / 10 KEEP, 40 / 40 exports pass QC (`docs/02` §18–§19).
- **New order: "App first".** A basic Windows app is built now on today's clip brain. The Phase 3 vision brain comes after it, as an update.
  - Old order (`docs/01` §9): P3 vision → P4 app → P5 installer + selling.
  - New order: **App first** (parts of P4 + P5) → P3 vision → the rest of P4 + P5.
- Why:
  - Sam uses the system sooner.
  - The biggest unknown (Windows + NVIDIA GPU paths: CUDA Whisper, NVENC) gets tested early on Sam's RTX 3070.

---

## 1. What Sam gets in v0.1

- A Windows 10/11 installer (`.exe`) in a **private** GitHub release of `alzy1996/clipforge-ai`.
- The flow: **Setup** (first launch) → **Home** → **Job sheet** → **Processing** → **Review-lite** → **Export**, plus **Settings**.
- **English + Arabic** (RTL) with a toggle. The dark UI from `docs/03` (Sam's reference: layout + colours only).
- Same brain and the same export as Phase 2: 16:9 + 9:16 (layouts A and C), −14 LUFS, true peak ≤ −1 dBTP, captions with the EN/AR gates.

**Not in v0.1:**

| Feature | Comes in |
|---|---|
| Timeline trimming and editing caption words (the full S4 Review screen) | rest of P4 |
| MARK IT hotkey (F9) | P3 reader + P4 hotkey |
| Vision brain: kill feed, player names, AI check of every clip | P3 |
| Facecam layout B | later |
| Licence, payments, store page, signed installer, AMD/Intel test PCs | P5 |

---

## 2. Screens in v0.1 (from the approved `docs/03`)

| Screen | In v0.1 | Notes |
|---|---|---|
| **S0 Setup** | Hardware check: GPU, VRAM, driver, free disk. One-time downloads with progress, resume and SHA-256 check. | Whisper model 1,622 MB · NVIDIA GPUs also download NVIDIA's official cuBLAS package, 553 MB (only 2 DLLs are kept; no cuDNN needed, measured). Total about 2.2 GB, once. |
| **S1 Home** | Drop a VOD or browse · recent jobs | |
| **S2 Job sheet** | Mode (skill / funny / both), formats, caption language, 9:16 layout (A / C) with the "720p looks soft" warning, output folder | Uses the profile defaults; what Sam sets stays. |
| **S3 Processing** | Stage list + % + time left + cancel · resume after a crash | "Close your game" pause when VRAM is short (`GPU_BUSY`) |
| **S4 Review-lite** | Clip cards (thumbnail, skill/funny, start time, length, "why this clip"), 540p preview player, KEEP / DELETE | No timeline trim yet |
| **S5 Export** | Export the kept clips (16:9 + 9:16), progress, QC result per file, "Open folder" | |
| **S6 Settings** | Language, output folder, models (repair), export logs | |

Every screen gets **loading / error / empty** states. Every screen and state is screenshotted in **EN + AR**.

---

## 3. Build steps (each one ends with proof)

| # | Step | Proof |
|---|---|---|
| 1 | **App shell:** Tauri v2 + React 18 + TypeScript + Vite + Tailwind. Colour tokens and all EN/AR text in ONE file (`app/src/content/strings.json`). Typed engine bridge over JSON lines (`docs/02` §7). | Screenshots of the shell, EN + AR |
| 2 | **Engine commands the app still needs:** `models.status / download / cancel` (with progress events), `clip.preview` (540p MP4 proxy), `export.start / cancel`, `vod.remove`, `logs.export`. Unit tests for each. | Tests pass; one full VOD #1 run through the protocol (not the command line) |
| 3 | **Screens S1–S5 wired to the real engine** (VOD #1 on this cloud computer) | Screenshots of every screen + state, EN + AR |
| 4 | **S0 Setup + S6 Settings:** downloads (resume + SHA-256), hardware check | Screenshots; the Whisper download tested here |
| 5 | **Windows build in GitHub Actions** (`windows-2025`): portable Python 3.12 + the engine, FFmpeg LGPL build (checked: licence flags, NVENC / AMF / QSV / MF encoders, libass with Arabic shaping), caption fonts, the YAMNet sound model → NSIS installer → private GitHub release. The same CI runs the engine tests on Windows (synthetic VODs through the protocol) on the bundled Python. **As built:** `tools/win/build_bundle.py` + `smoke_bundle.py`, `.github/workflows/windows-build.yml` (docs/02 §15, §20). | Green Windows CI + the installer file |
| 6 | **Owner review:** an independent reviewer judges the app as Sam would (APPROVED / FIXES / NOT APPROVED). Every must-fix gets fixed. | Review verdict + fixes |
| 7 | **Sam installs on his RTX 3070** and runs VOD #1 → we measure speed, CUDA Whisper and NVENC, then fix what fails | Sam's ONE verdict line, or a test run over Remote Control |

---

## 4. File plan

**New**
- `app/`
  - `package.json`, `vite.config.ts`, `tailwind.config.ts`, `index.html`
  - `src/main.tsx`, `src/App.tsx`
  - `src/content/strings.json`: all UI text, EN + AR, product name
  - `src/theme/tokens.css`: `docs/03` §3
  - `src/engine/bridge.ts`: typed protocol client. Two transports: Tauri (the real app) and a dev WebSocket (browser screenshots here).
  - `src/screens/`: Setup · Home · JobSheet · Processing · Review · Export · Settings
  - `src/components/`
  - `src-tauri/`: `Cargo.toml`, `tauri.conf.json`, `src/main.rs`, `src/engine.rs` (starts the engine; a Windows Job Object stops it with the app), `capabilities/`, `icons/`
- ~~`tools/fetch_sidecars.ps1`, `tools/build_engine.ps1`~~ → **as built:** `tools/win/build_bundle.py` (portable CPython 3.12 + hashed wheels + FFmpeg LGPL, pinned + SHA-256; Nuitka comes in P5), `tools/win/smoke_bundle.py`, `tools/win/lock_age.py`
- `tools/dev_bridge.py`: dev only; lets the browser UI talk to the engine on this cloud computer
- `.github/workflows/windows-build.yml`

**Changed**
- `engine/clipforge_engine/`: `engine.py` (new commands), `core.py`, `stages/preview.py` (540p proxy), `models.py` (NVIDIA library pack), `hardware.py` (Windows checks), plus tests
- `.github/workflows/engine-tests.yml`: ~~adds a Windows test job~~ → **as built:** the Windows tests run inside `windows-build.yml` on the bundled Python, so Windows minutes are spent only on a `[win-build]` push
- `docs/02` §19–§20, `HANDOFF_LATEST.md`

---

## 5. Risks (said upfront)

| # | Risk | Plan |
|---|---|---|
| 1 | **No Windows PC or GPU on this cloud computer** | Windows CI runs the tests + a CPU smoke run. The GPU path (CUDA Whisper, NVENC) is first tested on Sam's PC. Best: Sam connects his PC to this chat with Remote Control (Claude desktop app), so I can test there myself. |
| 2 | **Unsigned installer** → Windows SmartScreen warning | Sam clicks "More info → Run anyway". A signing certificate (paid) or the Microsoft Store (MSIX) is decided before selling (P5). |
| 3 | **First launch downloads about 2.2 GB** | Once, resumable, every file SHA-256 checked. cuBLAS comes from NVIDIA's official package and is not bundled (cuDNN is not needed: measured on the CTranslate2 4.9.0 Windows build, 2026-12-04). GPU Whisper with this pack is confirmed on Sam's RTX 3070 in step 7. NVIDIA's redistribution terms stay on the verify list for P5. |
| 4 | **GitHub Actions minutes** (private repo; Windows minutes count extra) | Free monthly minutes. Windows builds run only on demand, not on every push. I report the minutes each build uses. |
| 5 | **Engine shipped as embedded Python, not Nuitka** | Fine for Sam's own testing. Code protection (Nuitka) before selling (P5). |
| 6 | **The app's web view can't play MKV / HEVC / multi-track VODs** | 540p MP4 preview proxies (`docs/02` §4.8). |
| 7 | **FFmpeg LGPL build without libass / HarfBuzz / FriBidi** would break Arabic captions | CI checks for them; the build fails loudly if any is missing. |
| 8 | **Game still running while processing** (VRAM, disk) | Existing checks: `GPU_BUSY` pause, `DISK_LOW` |

---

## 6. Pass mark

- Every screen has loading / error / empty states, screenshotted in EN + AR (`docs/01` §9, P4).
- The installer installs and runs on Sam's RTX 3070 PC: VOD #1 → clips → export, every file passing QC (−14 ± 1 LUFS, true peak ≤ −1 dBTP, exact frames).
- Speed on Sam's PC is measured and reported. No speed promise yet; the 15-min-per-3-h target stays with P3.

---

## 7. What Sam does

1. ~~Reply **APPROVED**~~ (done, 2026-12-04).
2. **At step 7:**
   - Download the installer from the private GitHub release (logged in to GitHub).
   - Install it and follow the Setup screen.
   - Run VOD #1, then send ONE verdict line. Or connect your PC with Remote Control and I run the test there.
3. **Any time:** VOD #2, with your voice on its own mic track.
