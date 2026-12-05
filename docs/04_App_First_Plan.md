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
| 5 | **Windows build in GitHub Actions** (`windows-2025`): portable Python 3.12 + the engine, FFmpeg LGPL build (checked: licence flags, NVENC / AMF / QSV / MF encoders, libass with Arabic shaping), caption fonts, the YAMNet sound model → NSIS installer → GitHub pre-release (public repo). The same CI runs the engine tests on Windows (synthetic VODs through the protocol) on the bundled Python. **As built:** `tools/win/build_bundle.py` + `smoke_bundle.py`, `.github/workflows/windows-build.yml` (docs/02 §15, §20). | Green Windows CI + the installer file |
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
   - Download the installer from the GitHub pre-release (public repo) (logged in to GitHub).
   - Install it and follow the Setup screen.
   - Run VOD #1, then send ONE verdict line. Or connect your PC with Remote Control and I run the test there.
3. **Any time:** VOD #2, with your voice on its own mic track.

---

## 8. Updates (Sam: GO UPDATER, 2026-12-05)

**How it works**
- Install once. After that the app offers each new version: the automatic check (once per app start, about 5 s after it opens) shows a small **Update available** button in the top bar; it opens Settings → Updates. Nothing moves on the screen and no dialog opens.
- **Install update** downloads it while ClipForge keeps working. Then ClipForge looks again: if nothing runs, it closes, the installer runs with only a progress bar, and the installer opens ClipForge again on the new version. If a scan, an export or an AI-model download started during the download (or the editor is open), the update **waits** as "downloaded and ready to install" and installs on **Restart and install** once nothing runs. An update never stops running work. Install itself waits (with the reason) while a scan, an export or a model download runs.
- **The AI models stay.** They live in the data folder `%LOCALAPPDATA%\com.tendigital.clipforge\models`; an update replaces only the program folder `%LOCALAPPDATA%\ClipForge`. In update mode the installer never runs the uninstaller and never touches the data folder (Tauri CLI 2.12.6 NSIS template, read 2026-12-05), so nothing is downloaded again.
- **Old engine files go.** NSIS only overwrites files, so an engine file the new version no longer ships would stay next to it. `app/src-tauri/windows/installer-hooks.nsh` (NSIS_HOOK_PREINSTALL) removes `$INSTDIR\engine` before the new files are copied, in update mode only and only when `engine\launch.json` is there. It removes nothing else (`tools/updater/test_updater_key.py` checks it).
- Before the installer starts, the app stops the engine cleanly (a running scan is marked interrupted and can be resumed). The engine's Job Object is the backstop.
- The app reads `https://github.com/alzy1996/clipforge-ai/releases/latest/download/latest.json`. It installs only an installer signed with ClipForge's update key **and** for the version that file announces; anything else is refused (another key, a changed file, an older build under a newer number).
- When an install fails, **Try again** checks and installs in one click. Settings then also shows the permanent installer address (below) for a manual reinstall.
- Pins: `tauri-plugin-updater` 2.14.1 (Rust and npm). No process plugin: on Windows the installer restarts the app itself, so the app has no process permission. Windows install behaviour is read from the plugin and CLI source; it is first seen working on Sam's PC (**verify**). Also watch on the first real update whether the installer asks for the language again (it should not: passive mode).

**The one secret Sam creates (once): in the `updates` environment, not as a repository secret**
1. GitHub → `alzy1996/clipforge-ai` → Settings → **Environments** → **New environment** → name `updates`.
2. In `updates`: **Deployment branches and tags** → **Selected branches and tags** → add the default branch (`main`) only. Optional: **Required reviewers** → Sam (then every main build waits for Sam's click before it can read the secret).
3. Still in `updates`: **Environment secrets** → **Add secret**. Name `CLIPFORGE_UPDATE_SEED`; value: a long random string, **at least 32 characters** (the build refuses a shorter one; spaces and line breaks at the start or end are dropped). Keep a copy in a password manager: it is the only way to keep signing updates.
4. Do **not** also add it under Settings → Secrets and variables → Actions → Repository secrets: a repository secret reaches every branch build. If one does reach a branch build, that build warns "Update seed readable from every branch" and is not signed.
5. Every default-branch build derives the signing key pair from the seed (`tools/updater/updater_key.py`). No key is committed or stored anywhere else; the private key is cleared from the job right after `tauri build`. A build without the seed (any other branch, or no secret) still passes, has no update button, and its release notes say **NO AUTO-UPDATE IN THIS BUILD**.

**Pin the public key: an explicit task right after the first signed build**
- The first default-branch build with the seed prints its **public** key in the release notes and the run summary, with "Pin not committed". The release notes do **not** carry the GO LIVE command yet.
- Task (the orchestrator does it, before any GO LIVE): put that key in `tools/updater/updater-pubkey.txt`, commit it, and run `[win-build]` again. From then on a build whose seed gives another key fails at the start ("Updater key changed") instead of publishing an update no installed app can install, and the release notes carry the GO LIVE command.
- Until the pin is committed every signed build warns "Update key not pinned".

**How a build reaches the user: only after GO LIVE**
- Each `[win-build]` makes version `0.1.<run number>` and a **pre-release** `v0.1.<n>` ("ClipForge 0.1.<n> (test)"). Installed apps never see pre-releases. The run number belongs to `.github/workflows/windows-build.yml`: **never rename or recreate that file**, or the numbers start again at 1 and no installed app sees a newer version.
- Sam tests it. On Sam's **GO LIVE**, run (the release notes carry the same command once the key is pinned):
  ```
  gh api -X PATCH "repos/alzy1996/clipforge-ai/releases/$(gh api repos/alzy1996/clipforge-ai/releases/tags/v0.1.<n> --jq .id)" -F prerelease=false -f make_latest=true
  ```
  Or on GitHub: Releases → "ClipForge 0.1.<n> (test)" → Edit → untick **Set as a pre-release** → tick **Set as the latest release** → **Update release**.
- From then on every installed ClipForge offers 0.1.<n>, and the permanent link `https://github.com/alzy1996/clipforge-ai/releases/latest/download/ClipForge-Setup.exe` downloads it.
- There is no downgrade: an app that already updated stays on the newer version even if an older release is made latest again.

**One manual reinstall when**
- the seed changes, or the secret is deleted and its value is lost (a new seed is a new key; installed apps accept only the key from the seed they were built with), or
- the installed build is older than the updater (`v0.1.0-test.*`) or was built without the seed.

Such an app shows the permanent address in Settings → Updates (with the seed changed, its update fails and Settings shows the address next to Try again). Reinstall = download `ClipForge-Setup.exe` from that address and run it; if Windows offers to uninstall first, leave **Delete the application data** unticked. The models stay. While the secret is missing, builds simply have no updates; putting the same value back restores them.
