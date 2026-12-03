# ClipForge (codename) — rules for Claude in this repo

**Read first:** `HANDOFF_LATEST.md` → `docs/02_Phase1_Architecture.md` → `docs/03_Phase1_UI_Spec.md`.
Read a doc by section (find headings with Grep, then Read that range). Read a whole doc only when the task needs all of it.

## Working rules
- **Phases** (`docs/01_PRD_Review_v1.md` §9): stop after each phase and wait for Sam's **APPROVED**. GO / APPROVED / CONFIRMED cover ONE step only. MODIFY = change only the named item.
- **Code lives only in this private repo.** Never put ClipForge code or docs in `alzy1996/10-digitals` (public).
- **Never commit:**
  - VODs, audio dumps, models, binaries (see `.gitignore`).
  - Secrets: tokens, API keys, licence-signing keys, share links with access hashes.
  - Third-party reference images.
- **Recorded videos are read-only.** The engine never writes, moves or renames them.
- **All UI text** lives in `app/src/content/strings.json` (EN + AR). The engine sends message keys, never UI text.
- **Engine stdout = protocol only** (JSON lines). Logs go to stderr / log files.
- **The engine is the only SQLite writer.**
- **Weights, thresholds, ROIs and clip windows** live in profile JSON (`engine/profiles/`). Never hardcode them.
- **What the user sets stays.** User trims and word edits are never overwritten by the engine.
- **Measure, don't guess.** Every speed or quality claim comes from a measured run; write the number and how it was measured. Unverified items say "verify" in the docs.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`).
- **Handoff:** update `HANDOFF_LATEST.md` at every milestone. Replace it; don't append old handoffs.

## Stack (locked in Phase 1)
- **App:** Tauri v2 + React 18 + TypeScript + Vite + Tailwind.
- **Engine:** Python 3.12, built with Nuitka `--standalone`.
- **Media:** FFmpeg LGPL as a separate exe (`clipforge-ffmpeg.exe`).
- **AI:**
  - faster-whisper large-v3-turbo
  - YAMNet (ONNX)
  - RapidOCR
  - llama.cpp Vulkan (`clipforge-llm.exe`) + Qwen3-VL 4B / 8B
  - OpenCV YuNet
- **Data:** SQLite WAL.

## Testing
- **Engine unit tests** run on Linux CI (pure functions: scoring, profiles, protocol, `.ass` writer).
- **Quality gate** = Sam's KEEP / DELETE labels → precision@10.
- **Windows / GPU runs** happen on Sam's PC: Remote Control, or `RUN_TEST.bat` → Sam replies with ONE verdict line.
