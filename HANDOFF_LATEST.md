# HANDOFF — ClipForge (latest)

**Updated:** 2026-12-03 · **Phase:** 1 written (v1.1, owner-review fixes applied) → WAITING for Sam's APPROVED / MODIFY · **AI credits spent:** 0

## 1. Status

| Step | State |
|---|---|
| Step 0 — 6 decisions | DONE (`docs/01_PRD_Review_v1.md` §0) |
| PRD review v1 | DONE (`docs/01`) |
| Phase 1 — architecture + UI spec (text only) | WRITTEN — waiting for APPROVED / MODIFY |
| Owner review of Phase 1 | FIXES (9 must-fix + 5 should-fix) → main claims re-measured on VOD #1 → all applied (v1.1, `docs/02` §20) |
| Phase 2 — Clip Brain v0 (command line) | NOT STARTED — plan in `docs/02` §19 |
| Phases 3–5 | NOT STARTED |

## 2. Links
- **Repo (private):** https://github.com/alzy1996/clipforge-ai
- **Work branch:** `claude/sweet-babbage-wxpqth`
- **Draft PR #1 (Phase 1):** https://github.com/alzy1996/clipforge-ai/pull/1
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

## 4. Proposed in Phase 1 (become locked on APPROVED)

**Architecture**
- App ⇄ engine over stdin/stdout (no web server).
- The engine runs in a Job Object and is the only SQLite writer.
- One GPU stage at a time, each in its own process.
- Free-VRAM check before every GPU stage.

**Pipeline and scoring**
- INGEST → HEAR → SEE → PICK → WORDS → DIRECTOR → SNAP → PREVIEW → REVIEW → RENDER, audio-first.
- Formulas in `docs/02` §5, with starting weights per profile. KPI = precision@10.

**Game profile** — Helldivers 2 v0 (draft):
- Events: bot_drop · mc_warning · mission_end · rare_sample.
- Death/respawn candidates at weight 0 (verify in P2): respawn_drop (17:26 beacon + drop pod) · reinforce_call (15:07 code entry) · dropped_item.
- Plain REINFORCE menu text is rejected (it is always listed while the menu is open).
- 9:16 captions for HD2 sit in the upper band (25 %) so the diver isn't covered (verify).

**Export**
- 9:16 layouts: A centre crop · B facecam split 35/65 · C full frame + blur.
- File names: `<Game>_<Kind>_<rank>_<start>_<format>.mp4`.
- Loudness (measured): gain → 4× oversample → `alimiter` at −2.0 dBFS → AAC → measure the encoded file → secant gain steps → stop at −14 ± 0.5, max 4 passes. VOD #1 clips: 2 passes → −14.5 / −14.1 LUFS, TP −1.6 / −1.8 dBTP.

**UI**
- Tokens:

  | Token | Hex |
  |---|---|
  | bg | `#141517` |
  | panel | `#18191B` |
  | panel-2 | `#1D1E20` |
  | raised | `#222627` |
  | video | `#8A35E4` |
  | audio | `#3393AF` |
  | captions | `#1D9BC1` |
  | playhead | `#FC7827` |
  | button | `#FFFFFF` |

- Coloured text (error, audio) only on bg / panel / panel-2. On raised / selected: `--error-text #F36A67`, `--audio-text #3BA0BD`, or `--text` + a coloured icon. Lowest allowed text pair: 4.71:1.
- Fonts: Inter (EN) / Cairo (AR) for the UI. Captions use Montserrat ExtraBold (EN), and Cairo Black / Lalezar (AR).

**10× feature:** MARK IT hotkey (default F9) + marked-only mode.

## 5. Method that worked
- **VOD #1 download** came from Sam's WeTransfer link.
  - The cloud environment's network allow-list got `wetransfer.com` + `download.wetransfer.com` (Sam approved, 2026-12-03).
  - Result: 1,767,621,114 bytes at ~28 MB/s.
  - Stored read-only at `/home/user/clipforge-vods/`, outside both repos. **This copy is lost when the cloud session ends.**
- **VOD inspection:** `ffprobe` + `ebur128` per audio track + keyframe gaps + a 16-frame contact sheet. Results are in `docs/02` §18.
  - The scripts lived in the session scratchpad and are not committed (Phase 1 = text only). They are rebuilt under `tools/` in Phase 2.
- **UI reference:** median colour sampling + WCAG contrast maths → `docs/03` §3.
- **Keyframe scan:** `-skip_frame nokey` also needs `-fps_mode passthrough` (20-s test: 599 frames → 20).
- **Export loudness:** gain + 4× oversampled limiter, measured on the encoded file (see §4 Export).
  - Rejected: `loudnorm` linear (fell back to dynamic mode, missed −14) and a compressor variant (squashed the dynamics, LRA 3.5).
- **Owner review:** independent reviewer → FIXES. Every main claim was re-checked on VOD #1 frames/audio before the docs changed.

## 6. Open issues
1. **Correction:** "REINFORCE = someone died" is **partly right**. The menu text alone is not a death signal, but the 17:26 in-world beacon + drop pod is likely a respawn after a death. Kept as weight-0 candidates; verify in P2 (`docs/02` §20).
2. **VOD #2 with Sam's voice** is needed. VOD #1 has no usable mic track, so funny detection can't be tuned on it.
3. **Phase 2 network approvals:** Hugging Face (Whisper weights) + `storage.googleapis.com` (YAMNet).
4. **VOD #1 file-name date** is ambiguous (04-12-2024 = 4 Dec or 12 Apr). It only matters for MARK IT matching.
5. **Payout platform:** check which selling platform pays out to Oman — before Phase 5.
6. **Brand name** — before Phase 5.
7. **AMD / Intel test PC** — Phase 5.
8. **Verify list** (marked "verify" in `docs/02`):
   - YAMNet class names.
   - The Silero VAD bundled in faster-whisper.
   - The LGPL FFmpeg build (libass + HarfBuzz/FriBidi, `h264_mf`).
   - Whether the hotkey swallows the key.
   - NVIDIA speed-pack redistribution terms.
   - Qwen3-VL VRAM numbers.
   - Free-VRAM counter for AMD / Intel (`\GPU Adapter Memory(*)\Dedicated Usage`).
   - llama-server `--device` / `--list-devices` flags on the pinned build.
   - libass size factor per caption font.
   - `zscale` / `libplacebo` (HDR tone-map) in the LGPL FFmpeg build.
   - YAMNet level effect (the −23 LUFS analysis gain).
   - HD2 9:16 caption height (25 %).
   - Full-file keyframe gaps + CFR timestamps on VOD #1.

## 7. Next steps
1. Sam reviews draft PR #1 → **APPROVED**, or **MODIFY** + the item to change.
2. On APPROVED → Phase 2 (`docs/02` §19):
   - First: engine skeleton + measure the Helldivers 2 HUD ROIs on full-res frames of VOD #1.

## 8. Re-attach in a new session
- **VOD #1:** the WeTransfer link from the chat (expires 2026-12-06), or send the file again.
- **The UI reference screenshot** (not stored in the repo).
- **VOD #2**, when ready.
