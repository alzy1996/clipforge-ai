# ClipForge AI — PRD Review & Build Plan v1

**Date:** 2026-12-03 · **Status:** Step 0 ANSWERED (see §0) → Phase 1 written (`02`, `03`) · **Code written:** none
**Input:** `clipforge_ai_prd_build_guide.md` (PRD v1.0) — kept unchanged as `00_PRD_v1.0_original.md`

---

## 0. Step 0 answers (2026-12-03)

| Question | Sam's answer |
|---|---|
| Repo | **A** — new PRIVATE repo `alzy1996/clipforge-ai` |
| Minimum spec | RTX 2070 Super and up · 8 GB VRAM and up · Windows 10 and up |
| Test PC | RTX 3070 8 GB · Windows 11 |
| UI | Dark video-editor layout from Sam's reference screenshot (layout + colours only) |
| Test VODs | Helldivers 2 (third person) — VOD #1 received; more to follow |
| Languages | **Both** — English + Arabic (UI + captions) |

The review below is the original v1 text. Where a later doc changes a detail, the later doc wins: `02_Phase1_Architecture.md` and `03_Phase1_UI_Spec.md`.

---

## 1. Verdict

- **Idea = strong.** Hours of unused gameplay + no uploads + no monthly fee = a real reason to buy.
- **"Local AI clipper" alone is NOT unique.** At least two desktop apps called *ClipForge* / *ClipForge Studio* already offer "local AI finds clips, no upload". Our edge must be **gaming-specific**: YOUR kills, YOUR laugh, YOUR marked moments.
- **Most of the PRD is right** (kept parts in §3). 3 STOP issues + 14 tech fixes below. Only code signing costs money.
- **Biggest risk = clip quality, not code.** Boring top-10 = nobody pays. → Prove quality on your real VODs **before** building the app shell, installer and licensing.

## 2. STOP issues — decide before any code

| # | Issue | Proof (checked today) | Fix |
|---|---|---|---|
| S1 | `alzy1996/10-digitals` is a **PUBLIC** repo | GitHub API → `visibility: public` | ClipForge lives in a **new PRIVATE repo**. Nothing of it touches 10-digitals. |
| S2 | Name **"ClipForge" is taken** — incl. desktop local-AI clippers | AlternativeTo (ClipForge Studio, Windows), Product Hunt, App Store | "ClipForge" = internal codename only. Brand name chosen before Phase 5. Name lives in ONE content file → rename = 1 line. |
| S3 | PRD signing plan (Azure Trusted Signing, now "Artifact Signing") **not available in Oman** | Microsoft docs: individuals = USA/Canada only; organizations = USA/Canada/EU/UK | **Free:** Microsoft Store — free individual account (since Sep 2025) + Store signs MSIX packages. **Paid:** OV code-signing certificate for a direct-download Setup.exe. |

Public-repo scan (all tracked files; private keys, cloud and API token patterns): **SECRETS SAFE**.

## 3. What stays from the PRD (works — not rebuilt)

Tauri v2 + React · 100 % local after setup · sequential GPU stages (no VRAM crash) · llama-server started per job and killed in `try/finally` · FFmpeg LGPL as a separate exe · SQLite job state · model download with SHA-256 + resume · per-game JSON profiles · 16:9 + 9:16 split-screen · `.ass` word-by-word captions · open-source licenses screen · Nuitka · NSIS pre-install hook (with fix B3).

## 4. Tech fixes — PRD → what breaks → fix

| # | PRD | What breaks | Fix |
|---|---|---|---|
| B1 | FastAPI on fixed port 8765, no CORS | App's calls to its own engine are **blocked** (CORS). Ports 8765/8081 clash with other apps. Open local API = any program on the PC can drive it. | **No web server.** App ↔ engine over stdin/stdout (JSON lines, Tauri sidecar). llama-server: random free port + random `--api-key` per run. |
| B2 | VRAM via WMI / dxdiag | WMI `AdapterRAM` is 32-bit → max 4 GB. A 12 GB card reads 4 GB → wrong tier. | `nvidia-smi` → else DXGI `DedicatedVideoMemory` (all vendors). |
| B3 | NSIS `taskkill /IM ffmpeg.exe`, `llama-server.exe`, `engine.exe` | Kills the **user's own** ffmpeg / llama tools / any `engine.exe`. | Unique names: `clipforge-engine.exe`, `clipforge-llm.exe`, `clipforge-ffmpeg.exe`. Kill only those. |
| B4 | Timeline previews the original VOD | The app's web view often can't play **MKV / HEVC / multi-track** OBS files → black or silent preview. | FFmpeg makes a 540p MP4 **preview proxy** per clip (±10 s). Final render uses the original. |
| B5 | Whisper on the **whole** VOD | Slowest step, mostly wasted: 3 h of audio for ~20 clips. | **Audio-first scan** → Whisper only on ~20 candidate windows → **10–20× less Whisper time**; runs fine without a big GPU. |
| B6 | Silero VAD drops menus/loading | VAD finds speech, not menus. | Menus/loading/AFK = frozen / black / low-motion video → FFmpeg `freezedetect` + `blackdetect` + motion score. VAD kept for speech. |
| B7 | Kill-feed spikes = skill | The kill feed shows **everyone's** kills. | User types their **in-game name once** → OCR matches it → only YOUR multi-kills / clutches score. |
| B8 | RF-DETR for HUD | Out of the box it knows everyday objects, not HUDs → needs labelled training data **per game**. | Drop for v1. Kill feed = fixed corner per game → crop + change detection + OCR (RapidOCR: PaddleOCR models as ONNX). |
| B9 | CUDA everywhere | AMD / Intel GPUs get **zero** AI speed-up. CUDA + cuDNN DLLs add ~1–2 GB to the installer. | llama.cpp **Vulkan** build (NVIDIA + AMD + Intel, one binary). Small models on CPU. Optional "NVIDIA speed pack" later. |
| B10 | Nuitka `--onefile` | Unpacks GBs to TEMP at launch → slow start; packed Python .exe → frequent antivirus false alarms. | Nuitka `--standalone` folder shipped as an app resource. |
| B11 | Ed25519 offline token + "zero servers" | Signing a token needs a private key on a server; the store won't sign your tokens. | 1 tiny **Cloudflare Worker (free tier)**: checks the key with the store → signs token. App verifies offline with the public key. |
| B12 | Fixed 4 s lead-in / 2 s tail | Cuts mid-word / mid-laugh. | Snap cuts to silence + sentence ends; ≥ 0.4 s after the last word; tail runs until the laugh ends. |
| B13 | Score formulas | `E_killfeed`, `M_motion`, `T_comedic_contrast`, `V_visual_fail` have no definition or units → can't build or tune. | Every signal defined 0–1 with exact math in Phase 1. Weights in per-game JSON (never hardcoded). Tuned on your labelled VODs. |
| B14 | MediaPipe Face Mesh | 468-point mesh just to find a webcam box; legacy API; heavy to package. | OpenCV **YuNet** face detector (tiny) → you confirm / drag the facecam box once → saved per layout. |

## 5. Stack — PRD vs v1 plan

| Job | PRD | v1 plan | License* |
|---|---|---|---|
| Desktop app | Tauri v2 + React | **Same** + TypeScript + Tailwind | MIT / Apache-2.0 |
| App ↔ engine | FastAPI HTTP | stdin/stdout JSON lines | — |
| Engine | Python + Nuitka onefile | Python 3.12 + Nuitka standalone | Apache-2.0 |
| Video in/out | FFmpeg LGPL exe | **Same** + Windows' built-in H.264 encoder (`h264_mf`) as CPU fallback (LGPL build has no x264) | LGPL-2.1+ |
| Words + timestamps | faster-whisper, whole VOD | faster-whisper, **candidate windows only** | MIT |
| Laugh / scream / cheer / gunfire | "ONNX laughter detector" (unnamed) | **YAMNet** (Google, 521 sound classes) | Apache-2.0 |
| Speech on/off | Silero VAD | **Same** | MIT |
| HUD / kill feed | RF-DETR + PaddleOCR | Fixed region + change detection + **RapidOCR** | Apache-2.0 |
| Vision brain | llama-server CUDA + Qwen3-VL 4B/8B | llama-server **Vulkan** + Qwen3-VL 4B/8B; newer Qwen models tested in Phase 3 | MIT / Apache-2.0 |
| Game ID | VLM on 6 frames | **File / folder name first** (NVIDIA, AMD, Xbox recorders usually include the game) → VLM if unknown → manual dropdown | — |
| Facecam | MediaPipe Face Mesh | OpenCV **YuNet** + one-time drag box | Apache-2.0 / MIT |
| State | SQLite `jobs.db` | **Same**, WAL mode, `%LOCALAPPDATA%\ClipForge` | Public domain |
| License keys | Lemon Squeezy / Polar / Gumroad + Ed25519 | **Same** + free Cloudflare Worker signer | — |
| Installer | NSIS + Azure signing | NSIS (direct download) + **MSIX via Microsoft Store** (free signing) | — |

\*Each license is re-checked from the project's own LICENSE file before the dependency is added.

## 6. Pipeline v1 — VOD → clips

```
1 INGEST    ffprobe: length, fps, audio tracks, OBS chapter markers
2 HEAR      mic track (or mix) → YAMNet sounds + loudness spikes + VAD            CPU
3 SEE       low-res frames → motion, menus, kill-feed region → OCR → gamer tag     GPU decode + CPU
4 PICK      MARK IT markers + sound peaks + HUD events → top ~20 windows           CPU
5 WORDS     faster-whisper on those windows only (word timestamps)                GPU or CPU
6 DIRECTOR  llama-server → keep/drop · skill/funny · title → edl.json → killed     GPU
7 PREVIEW   540p proxy per clip                                                   GPU encode
8 REVIEW    you trim · captions on/off · pick
9 RENDER    16:9 + 9:16 split (facecam top, game bottom) + word captions, −14 LUFS   GPU encode
```

- Only steps 5 + 6 use real VRAM — never at the same time → no out-of-memory crash.
- Multi-track OBS recordings: laughter is read from the **mic track only** → game sounds can't fake a laugh.
- Target (measured in Phase 3, not promised): ≤ 15 min per 3-hour 1080p VOD on an 8 GB GPU.

## 7. 10× feature — MARK IT

- While playing, press **one hotkey** (e.g. F9) when something great or funny happens.
- ClipForge (tray) saves the time → matched to the recording by its start time → works with any recorder.
- OBS: its own **"Add Chapter Marker"** hotkey (Hybrid MP4, OBS 30.2+) is read too.
- Marked moments = guaranteed clips. AI only finds the clean start/end + captions.
- **Marked-only mode** skips the full scan → clips in ~1–2 min instead of ~15 (estimate).
- KPI: ACCURACY ↑ (the player knows the moment) · SPEED ↑.

## 8. Money — what is NOT free

| Item | Cost | Free path / note |
|---|---|---|
| Signing a direct-download Setup.exe | Paid OV certificate (yearly) | Microsoft Store MSIX — Store signs free. Tauri makes NSIS/MSI, not MSIX → 1 extra packaging step. Unsigned .exe = "Windows protected your PC" warning. |
| Selling platform | % fee per sale | **Check which one pays out to Oman** (Lemon Squeezy / Gumroad / Polar / MS Store) before Phase 5. |
| License signer | Free | Cloudflare Workers free tier |
| Model downloads | Free | Hugging Face hosting |
| Windows builds | Free | GitHub Actions free minutes (private repo) |
| GPU testing | Your PC + 1 AMD/Intel PC | Cloud can't test Windows GPUs |

## 9. Phases — stop + wait for APPROVED after each

| Phase | What | You see | Pass mark |
|---|---|---|---|
| P0 | Decisions — 4 questions, one at a time | Summary → **CONFIRMED?** | — |
| P1 | Architecture map + data model (SQLite tables, `edl.json`, game profile JSON) + file tree + scoring math — **text only** | 1 doc | APPROVED |
| P2 | **Clip Brain v0** (command line): ingest → hear → pick → words → render 16:9 + 9:16 with captions | Clips from **your** VODs + KEEP/DELETE scoreboard | ≥ 6 / 10 top clips KEEP (funny) |
| P3 | Vision: kill feed + gamer tag + game ID + Director + MARK IT reader | Scoreboard v2 + timings | ≥ 7 / 10 KEEP (skill + funny) · ≤ 15 min / 3 h VOD (8 GB GPU) |
| P4 | Desktop app: drop VOD → progress → review timeline → trim → export · hardware check · model download · MARK IT hotkey | Screenshots + screen recording | Every screen: loading / error / empty states |
| P5 | Ship: licensing + Worker · Nuitka build · NSIS + MSIX · clean-PC tests (NVIDIA 8 GB, AMD, CPU-only) · brand name · store page | Installer + test report | Installs + runs offline on 3 PCs |

**Order changed (Sam, 2026-12-04):** P2 APPROVED (10 / 10 KEEP). **"App first"** comes next: a basic Windows app with an installer (parts of P4 + P5) on the P2 brain. Then P3 vision, then the rest of P4 + P5. Plan: `docs/04_App_First_Plan.md`.

**Testing on your PC (P2 onward):** VODs are too big to upload here.

- **Best:** connect your Windows PC to the session (Claude desktop app → Settings → Claude Code → Remote Control) → I run the engine on your VODs + GPU directly.
- **Fallback:** I send a 1-click `RUN_TEST.bat` → you reply with one verdict line.

## 10. Open questions — ANSWERED (see §0)

1. ~~Repo~~ → A, private `clipforge-ai`.
2. ~~Test PC~~ → RTX 3070 8 GB, Windows 11 (minimum spec: RTX 2070 Super class, 8 GB, Windows 10+).
3. ~~Test VODs~~ → Helldivers 2. VOD #1 has **no usable mic track**, so a **VOD #2 with Sam's voice** is still needed for funny-moment tuning.
4. ~~Languages~~ → English + Arabic. Whisper's Gulf-Arabic accuracy is tested on an Arabic-voice VOD before AR captions are called "done".

→ Summary confirmed → Phase 1 written.

## 11. Facts checked today

| Fact | Source |
|---|---|
| 10-digitals is public | GitHub API (`repos/alzy1996/10-digitals`) |
| "ClipForge" taken, incl. a Windows local-AI clipper | https://alternativeto.net/software/clipforge-studio/about/ · https://www.producthunt.com/products/clipforge-4 · https://www.producthunt.com/products/clipforge-ai |
| Artifact Signing: individuals USA/Canada only | https://learn.microsoft.com/azure/artifact-signing/quickstart · https://learn.microsoft.com/en-us/azure/artifact-signing/faq |
| Microsoft Store: free individual accounts (Sep 2025) + free MSIX signing | https://blogs.windows.com/windowsdeveloper/2025/09/10/free-developer-registration-for-individual-developers-on-microsoft-store/ · https://learn.microsoft.com/en-us/windows/apps/publish/faq/get-started-with-the-microsoft-store |
| OBS chapter markers (Hybrid MP4, 30.2+, hotkey / WebSocket / API) | https://obsproject.com/kb/hybrid-mp4 |
| Qwen3-VL runs in llama-server with `--mmproj` | https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md + llama.cpp issue reports |

From engineering knowledge — re-verified at build time: WMI 4 GB cap · faster-whisper GPU = CUDA + cuBLAS + cuDNN · YAMNet / RapidOCR / YuNet licenses · `h264_mf` present in the LGPL FFmpeg build · Tauri bundle targets (NSIS/MSI, no MSIX).
