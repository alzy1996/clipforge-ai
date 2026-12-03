# HANDOFF — ClipForge (latest)

**Updated:** 2026-12-03 · **Phase:** 1 **APPROVED** (Sam, 2026-12-03) → Phase 2 "Clip Brain v0" IN PROGRESS · **AI credits spent:** 0

## 1. Status

| Step | State |
|---|---|
| Step 0 — 6 decisions | DONE (`docs/01_PRD_Review_v1.md` §0) |
| PRD review v1 | DONE (`docs/01`) |
| Phase 1 — architecture + UI spec (text only) | **APPROVED** 2026-12-03 (`docs/02` v1.1, `docs/03`) |
| Phase 1 — clickable UI preview | LIVE (private artifact, link in §2). Owner-review fixes applied. |
| Phase 2 — Clip Brain v0 (command line) | IN PROGRESS — plan in `docs/02` §19, step status in §8 below |
| Phases 3–5 | NOT STARTED |

## 2. Links
- **Repo (private):** https://github.com/alzy1996/clipforge-ai
- **Work branch:** `claude/sweet-babbage-wxpqth`
- **Draft PR #1:** https://github.com/alzy1996/clipforge-ai/pull/1 (Phase 1 docs; Phase 2 commits land on the same branch until Sam says MERGE)
- **UI preview (private artifact, v1):** https://claude.ai/artifact/E6fRjVgtHQiVNxhPEHjK86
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

## 4. Locked in Phase 1 (APPROVED 2026-12-03)

**Architecture**
- App ⇄ engine over stdin/stdout JSON lines (no web server). Protocol in `docs/02` §7.
- The engine runs in a Job Object and is the only SQLite writer (`docs/02` §3, §8).
- One GPU stage at a time, each in its own process. Free-VRAM check before every GPU stage.

**Pipeline and scoring**
- INGEST → HEAR → SEE → PICK → WORDS → DIRECTOR → SNAP → PREVIEW → REVIEW → RENDER, audio-first.
- Formulas in `docs/02` §5, starting weights per profile. KPI = precision@10 from Sam's KEEP / DELETE.

**Game profile** — Helldivers 2 v0:
- Events: bot_drop · mc_warning · mission_end · rare_sample.
- Death/respawn candidates at weight 0 (verify in P2): respawn_drop (17:26 beacon + drop pod) · reinforce_call (15:07 code entry) · dropped_item.
- Plain REINFORCE menu text is rejected (it is always listed while the menu is open).
- 9:16 captions for HD2 sit in the upper band (25 %) so the diver isn't covered (verify).

**Export**
- 9:16 layouts: A centre crop · B facecam split 35/65 · C full frame + blur.
- File names: `<Game>_<Kind>_<rank>_<start>_<format>.mp4`.
- Loudness: gain → 4× oversample → `alimiter` at −2.0 dBFS → AAC → measure the encoded file → secant gain steps → stop at −14 ± 0.5, max 4 passes.

**UI** (`docs/03`)
- Tokens: bg `#141517` · panel `#18191B` · panel-2 `#1D1E20` · raised `#222627` · video `#8A35E4` · audio `#3393AF` · captions `#1D9BC1` · playhead `#FC7827` · button `#FFFFFF`.
- Coloured text only on bg / panel / panel-2; lowest allowed text pair 4.71:1.
- Fonts: Inter (EN) / Cairo (AR) for the UI. Captions: Montserrat ExtraBold (EN), Cairo Black / Lalezar (AR).

**10× feature:** MARK IT hotkey (default F9) + marked-only mode.

## 5. UI preview — real vs sample
- **Real (from VOD #1):** the 5 clips c1–c5 (video, thumbnails, durations), HUD event names, loudness. Every clip window was re-levelled to −14.0 LUFS (c2 was −14.8); true peak −1.3 to −1.7 dBTP; A/V lag 0 ms.
- **Sample (labelled in the page):** scores, caption words (VOD #1 has no separate mic track), funny cues, processing progress (simulated), export (simulated — nothing is saved).
- **13 demo states** (loading / error / empty for Home, Job sheet, Processing, Review, Export) via the "State" menu in the top bar.
- **Measured:** 0 overflow and 0 console errors at 390, 400, 700, 1024, 1280×720, 1440 and 1920 px, EN + AR, all states. Arabic glyph order checked (keys, transport, "+1", "2.67×", "10 %"). Smallest text pair 5.05:1. Hit areas ≥ 36 × 36.
- **Not checked:** WebView2 itself, screen readers, real phone drag.
- **Source:** the artifact itself (read it back with the Artifact tool, `read`). The patch + test scripts lived in the session scratchpad (gone with the session). Preview media is cut from VOD #1 → never committed to git.

## 6. Method that worked
- **VOD #1 download:** Sam's WeTransfer link; the environment allow-list got `wetransfer.com` + `download.wetransfer.com` (Sam approved). 1,767,621,114 bytes. Stored read-only at `/home/user/clipforge-vods/` (outside both repos; lost when the cloud session ends).
- **VOD inspection:** `ffprobe` + `ebur128` per track + keyframe gaps + contact sheet → `docs/02` §18.
- **Keyframe scan:** `-skip_frame nokey` needs `-fps_mode passthrough` (20-s test: 599 frames → 20).
- **Export loudness:** gain + 4× oversampled limiter, measured on the encoded file. Rejected: `loudnorm` linear (fell back to dynamic) and a compressor variant (LRA 3.5).
- **UI preview build:** one source HTML + patch scripts that assert the exact match count of every replacement before writing (all-or-nothing) + Playwright probes for overflow, contrast, hit sizes and glyph order at 7 widths × 2 languages × 14 states.
- **Owner review:** independent reviewer → FIXES; every claim re-checked on VOD #1 before the docs changed.
- **YAMNet:** our own converter `tools/yamnet_to_onnx.py` (Google `yamnet.h5`, SHA-256 pinned) — no TensorFlow at runtime. Model folder: `<data>/models/yamnet` (dev data dir in this session: scratchpad `cfdata3`). Tests read `CLIPFORGE_YAMNET_DIR`.
- **Level check:** 40 ESC-50 laugh clips + 10 fireworks clips (CC BY-NC, test data only, never committed) mixed over VOD #1 game windows → analysis level −35 LUFS (`docs/02` §20).

## 7. Open issues
1. **PR #1 merge:** waiting for Sam's one-word **MERGE**. Nothing is merged without it.
2. **REINFORCE correction:** menu text alone is not a death signal; the 17:26 beacon + drop pod is a likely respawn. Weight-0 candidates; verify in P2 (`docs/02` §20).
3. **VOD #2 with Sam's voice** is needed (VOD #1 has no usable mic track) — funny detection can't be tuned without it.
4. **Network approvals for Phase 2:** Hugging Face (Whisper weights), asked only when first blocked. `storage.googleapis.com` (YAMNet) was already reachable — no card needed.
5. **VOD #1 file-name date** is ambiguous (04-12-2024 = 4 Dec or 12 Apr). Only matters for MARK IT matching.
6. **Payout platform** (pays out to Oman?) and **brand name** — before Phase 5. **AMD / Intel test PC** — Phase 5.
7. **Artifact thumbnail:** none set; Sam can set one from the artifact's Share menu.
8. **Verify list** (marked "verify" in `docs/02`; resolved items are in §20): LGPL FFmpeg build (libass + HarfBuzz/FriBidi, `h264_mf`) · hotkey swallow · NVIDIA redistribution terms · Qwen3-VL VRAM · AMD/Intel free-VRAM counter · llama-server `--device` flags · libass size factor per font · `zscale` / `libplacebo` in the LGPL build · HD2 9:16 caption height.

## 8. Next steps — Phase 2 (`docs/02` §19)

| # | Build step | State |
|---|---|---|
| 1 | Engine skeleton: protocol loop, SQLite migrations, CLI + unit tests | DONE `bd22f75` |
| 2 | INGEST (track roles, game from file name) | DONE `bd22f75` — VOD #1 in 5.1 s; track 3 = duplicate of track 1 (21 ms lag) |
| 3 | HEAR: YAMNet ONNX + loudness | DONE `8609831` — VOD #1 in 18.0 s; analysis level measured → −35 LUFS (was −23) |
| 4 | SEE basic: motion, inactive parts, HD2 HUD events (ROIs measured on VOD #1 full-res frames) + death/respawn check | NEXT |
| 5 | PICK + scoring, unit test per formula | — |
| 6 | WORDS: CPU here, CUDA on Sam's PC | — |
| 7 | SNAP | — |
| 8 | RENDER: 16:9 + 9:16 (layouts A + C), captions, loudness QC | — |
| 9 | Scoreboard: top 10 per VOD → Sam marks KEEP / DELETE | — |

**Pass mark:** ≥ 6/10 KEEP (funny). VOD #1 = skill/events baseline; funny needs VOD #2.

**Sam:** reply **MERGE** for PR #1 · send **VOD #2** (20–60 min, your voice on its own mic track, some laughs; say EN / AR / mixed) · approve the network cards when they pop up.

## 9. Re-attach in a new session
- **VOD #1:** the WeTransfer link from the chat (expires 2026-12-06), or send the file again.
- **The UI reference screenshot** (not stored in the repo).
- **VOD #2**, when ready.
