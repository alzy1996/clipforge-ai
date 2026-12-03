# ClipForge AI — Product Requirements Document (PRD) & Master Build Guide

**Document Version:** 1.0  
**Product Working Title:** ClipForge AI  
**Target Platform:** Windows 10 / Windows 11 Desktop Application (`Setup.exe` via NSIS)  
**Execution Model:** 100% Offline Local Compute — Zero Cloud Servers, Zero API Keys, Zero MCP Dependencies  
**Monetization Model:** Commercial Closed-Source Software (One-Time Purchase or Annual License Key with Offline Activation)

---

## Part 1: Product Requirements Document (PRD)

### 1.1 Product Vision & Core Value Proposition
Streamers, gaming YouTubers, and everyday players record hours of 1080p, 1440p, and 4K gameplay that sit unused on local drives because manual scrubbing takes hours. Meanwhile, cloud AI clipping SaaS tools charge high recurring monthly fees and require slow, multi-gigabyte video uploads.

**ClipForge AI** solves this by running a fan-out / fan-in 6-agent AI pipeline directly on the user's gaming PC. It automatically recognizes the game being played, extracts both **high-skill plays ("Best Clips")** and **comedic/chaotic moments ("Funny Moments")**, and renders finished 16:9 highlight compilations and 9:16 vertical Shorts/TikToks/Reels—at zero recurring cloud or API cost to the developer or buyer.

---

### 1.2 Target User Flows & Functional Requirements

#### FR-1: First-Launch Hardware Detection & Automated Model Setup
* On initial launch, the application queries the user's GPU model and dedicated VRAM via `nvidia-smi` or DirectX diagnostics (`dxdiag` / WMI).
* Based on detected VRAM, the app automatically selects the optimal quantized model tier and downloads the model bundle once into `%LOCALAPPDATA%\ClipForge\models` with SHA-256 checksum verification and HTTP range-resume support.
* After the initial setup completes, the application operates 100% offline.

#### FR-2: Zero-Copy Local Video Ingestion
* Users drag and drop local gameplay recordings (`.mp4`, `.mkv`, `.mov`, `.flv`) directly into the desktop UI.
* Rather than uploading file bytes over HTTP, the Tauri frontend passes the raw local filesystem path directly to the local Python backend, allowing 20 GB+ VODs to load instantaneously.

#### FR-3: Clip Mode & Game Genre Configuration
* Users choose their target extraction mode:
  1. **Best Skill Clips** (clutches, multi-kills, boss defeats, wins)
  2. **Funny & Chaos Moments** (contagious laughter, banter, ragdoll fails, screams)
  3. **Both (Combined Highlights)**
* Users choose export formats: **16:9 Landscape**, **9:16 Vertical Split-Screen (Facecam + Gameplay)**, or **Both**.
* Game recognition runs automatically via Vision-Language inspection, with a manual dropdown override available in the UI.

#### FR-4: Interactive Review Timeline & Hardware Batch Export
* Before final rendering, users inspect candidate clips in a built-in preview timeline, adjust start/end trim handles, edit or toggle kinetic word-by-word captions, and batch-export selected clips using GPU hardware encoding (`NVENC`, `AMF`, or `QSV`).

#### FR-5: Offline-Capable Commercial License Activation
* On first launch, buyers enter a license key purchased via Lemon Squeezy, Polar.sh, or Gumroad.
* Upon activation, the app stores a cryptographically signed Ed25519 offline token bound to a hashed hardware fingerprint so subsequent launches never require internet access.

---

### 1.3 Multi-Agent Pipeline Specification

All six logical agents execute inside a compiled local Python orchestrator backed by a local SQLite state database (`jobs.db`).

| Agent ID | Agent Name | Commercial-Safe Local Models / Tools | Input Data | Output Contract |
| :--- | :--- | :--- | :--- | :--- |
| **Agent 1** | **Ingest & Orchestrator** | `FFmpeg` (LGPL binary) + `Silero VAD` (MIT) | Raw local video path | 16 kHz `.wav` audio stems, 1-FPS JPEG keyframes, active gameplay candidate windows (menus/loading dropped) |
| **Agent 2** | **Game Classifier** | `Qwen3-VL-4B` or `Qwen3-VL-8B` GGUF via `llama-server` | 6 sampled active gameplay frames | `game_profile.json` specifying game title, genre, HUD ROI coordinates, and Hype vs. Comedy weights |
| **Agent 3** | **Hype & Skill ("Best Clips")** | `RF-DETR` (ONNX) + `PaddleOCR` (ONNX) | Cropped HUD regions from 1-FPS candidate frames | Timestamped skill events (`multi_kill`, `victory_banner`, `clutch`) with confidence scores ($0\text{–}100$) |
| **Agent 4** | **Comedy & Reaction ("Funny")** | `faster-whisper` (`CTranslate2`) + ONNX Laughter Detector + `Qwen3-VL` | Mic/game `.wav` audio + candidate frames | Timestamped humor events combining laughter peaks, voice pitch spikes, comedic contrast, and visual fail checks |
| **Agent 5** | **Director & Scoring** | `Qwen3-VL` / `Qwen3.5` via `llama-server` | Merged JSON candidate events from Agents 3 & 4 | Ranked, deduplicated Edit Decision List (`edl.json`) padded with $4\text{s}$ setup lead-in and $2\text{s}$ reaction tail |
| **Agent 6** | **Auto-Editor & Renderer** | `faster-whisper` word timestamps + `MediaPipe` Face Mesh + `FFmpeg` | Raw video file + `edl.json` | Rendered 16:9 `.mp4` clips and 9:16 split-screen `.mp4` Shorts with burned-in `.ass` animated subtitles |

#### Core Scoring Formulas
* **Skill Score ($S_{\text{skill}}$):**
  $$S_{\text{skill}} = 0.50 \cdot E_{\text{killfeed}} + 0.30 \cdot E_{\text{banner\_ocr}} + 0.20 \cdot M_{\text{motion}}$$
* **Funny Score ($S_{\text{funny}}$):**
  $$S_{\text{funny}} = 0.45 \cdot A_{\text{laughter}} + 0.35 \cdot T_{\text{comedic\_contrast}} + 0.20 \cdot V_{\text{visual\_fail}}$$

---

### 1.4 Sequential GPU Wave Architecture (VRAM Crash Prevention)

Consumer gaming PCs cannot load speech transcription, OCR, object detection, and Vision-Language Models into VRAM simultaneously without triggering `CUDA out of memory` crashes. The orchestrator enforces **strict sequential execution waves**, unloading models after every stage:

1. **Wave 1 — Audio & Speech Pass (~1.5 to 3.0 GB VRAM):**
   * Extract audio track via `ffmpeg.exe`.
   * Run `faster-whisper` (`int8` / `float16`) for fast speech transcription and word-level subtitle timestamps.
   * Run ONNX audio classification to score laughter bursts and mic volume spikes.
   * Write events to SQLite and destroy the `WhisperModel` object to free VRAM.
2. **Wave 2 — Fast HUD & OCR Scan (~1.5 GB VRAM):**
   * Run `RF-DETR` and `PaddleOCR` via `onnxruntime-gpu` exclusively on active 1-FPS candidate windows to detect kill-feed spikes and victory/ace banners.
   * Save detections to SQLite and release the ONNX Runtime GPU session.
3. **Wave 3 — Multimodal Game Classification & Director Pass (~3.5 to 6.5 GB VRAM):**
   * Spawn `llama-server.exe` loading `Qwen3-VL` GGUF.
   * Classify the game from sampled frames, load the matching genre profile, visually verify the top 10–20 candidate clips, and generate the final `edl.json`.
   * Terminate `llama-server.exe` immediately to release 100% of VRAM.
4. **Wave 4 — Smart Framing & Hardware Rendering (~1.0 GB VRAM):**
   * Run `MediaPipe` on CPU to locate the streamer's webcam bounding box.
   * Generate styled `.ass` karaoke subtitle files from Wave 1 word timestamps.
   * Invoke `ffmpeg.exe` with `h264_nvenc` (NVIDIA), `h264_amf` (AMD), or `h264_qsv` (Intel) to export final `.mp4` clips at 250+ FPS.

#### Hardware VRAM Model Selection Tiers

| Hardware Tier | Detected GPU VRAM | Vision & Director Model (`llama.cpp`) | Speech Model (`faster-whisper`) |
| :--- | :--- | :--- | :--- |
| **Entry Gaming PC** | 6 GB – 8 GB VRAM | `Qwen3-VL-4B-Instruct-Q4_K_M.gguf` | `small` (`int8`) |
| **Mid-Range Gaming PC** | 10 GB – 16 GB VRAM | `Qwen3-VL-8B-Instruct-Q4_K_M.gguf` | `large-v3-turbo` (`int8_float16`) |
| **Enthusiast PC** | 24 GB+ VRAM | `Qwen3-VL-8B-Instruct-Q8_0.gguf` | `large-v3` (`float16`) |
| **CPU Fallback Mode** | < 6 GB VRAM / iGPU | `Qwen3-VL-4B-Instruct-Q4_K_M.gguf` (CPU threads) | `base` (`int8` CPU) |

---

### 1.5 Commercial Licensing Compliance Matrix

To legally sell ClipForge AI as a closed-source `.exe` and retain 100% of revenue without AGPL-3.0 copyleft violations or enterprise royalties, strictly adhere to these component choices:

| Subsystem | Restricted / Avoid | Approved Commercial-Safe Stack | Software License |
| :--- | :--- | :--- | :--- |
| **Desktop Application Shell** | — | **Tauri v2 + React** | MIT / Apache 2.0 |
| **HUD Object Detection** | Ultralytics YOLO (AGPL-3.0) | **Roboflow RF-DETR / RT-DETR v2 (ONNX)** | Apache 2.0 |
| **On-Screen Text (OCR)** | GPL OCR wrappers | **PaddleOCR (via ONNX Runtime)** | Apache 2.0 |
| **Speech & Word Timestamps** | GPL diarization pipelines | **faster-whisper (`CTranslate2`)** | MIT |
| **Local Vision & LLM Engine** | Custom GPL wrappers | **`llama.cpp` (`llama-server.exe`) + Qwen3-VL** | MIT / Apache 2.0 |
| **Video Processing & Encoding** | Static `--enable-gpl` FFmpeg | **Standalone LGPL `ffmpeg.exe` subprocess** | LGPL v2.1+ |

> **Compliance Note:** Include an `About & Open-Source Licenses` screen in your settings UI containing the MIT, Apache 2.0, BSD, and LGPL v2.1+ copyright notices for bundled third-party binaries.

---

## Part 2: Step-by-Step Build & Packaging Instructions

### Step 1: Initialize the Monorepo Directory Structure
Create a clean monorepo separating the React UI (`src/`), Python multi-agent backend (`backend/`), and Tauri Rust shell (`src-tauri/`). Tauri v2 requires external sidecar executables to carry the exact target triple suffix (`-x86_64-pc-windows-msvc.exe`) prior to bundling:

```text
clipforge-app/
├── src/                                  # React + TypeScript + Tailwind Frontend
│   ├── components/
│   │   ├── Dropzone.tsx                  # Captures local file path via Tauri dialog/drag-drop
│   │   ├── ClipTimeline.tsx              # Preview player + trim handles + caption editor
│   │   └── ModelDownloaderModal.tsx      # First-run hardware check & model setup progress
│   └── App.tsx
├── backend/                              # Python Multi-Agent Engine
│   ├── main.py                           # FastAPI localhost server (127.0.0.1:8765)
│   ├── orchestrator.py                   # Wave 1 -> Wave 4 sequential controller
│   ├── db.py                             # SQLite connection & schema setup
│   ├── hardware.py                       # GPU VRAM detection & tier assignment
│   ├── agents/
│   │   ├── ingest.py                     # Wave 1a: FFmpeg audio/keyframes + Silero VAD
│   │   ├── comedy_audio.py               # Wave 1b: faster-whisper + ONNX laughter detector
│   │   ├── hype_hud.py                   # Wave 2: RF-DETR ONNX + PaddleOCR scanner
│   │   ├── vision_director.py            # Wave 3: Spawns llama-server, classifies game, outputs EDL
│   │   └── auto_editor.py                # Wave 4: MediaPipe facecam crop + .ass captions + FFmpeg
│   └── profiles/                         # Per-game JSON HUD coordinate & weight configs
│       ├── fps_valorant.json
│       ├── fps_cs2.json
│       └── sandbox_generic.json
├── src-tauri/
│   ├── binaries/                         # Compiled Windows sidecars placed here before tauri build
│   │   ├── engine-x86_64-pc-windows-msvc.exe
│   │   ├── llama-server-x86_64-pc-windows-msvc.exe
│   │   └── ffmpeg-x86_64-pc-windows-msvc.exe
│   ├── installer-hooks.nsh               # NSIS pre-install process cleanup script
│   ├── tauri.conf.json                   # Bundler, CSP, capabilities, and NSIS settings
│   └── src/main.rs                       # Launches engine sidecar & terminates child processes on exit
└── package.json
```

---

### Step 2: Develop the Python Backend & Wave Controller

1. Create an isolated Python 3.11 virtual environment inside `backend/` and install the core dependencies:
   ```bash
   python -m venv .venv
   .venv\Scripts\activate
   pip install fastapi uvicorn sqlite-utils faster-whisper onnxruntime-gpu opencv-python-headless mediapipe httpx pydantic nuitka
   ```

2. Build the core local REST endpoints in `backend/main.py` bound strictly to `127.0.0.1:8765`:
   * `GET /health` — Polled on launch by the Tauri frontend with exponential backoff until the backend is ready.
   * `GET /system/hardware` — Returns detected GPU name, VRAM capacity, model download status, and recommended model tier.
   * `POST /models/download` — Streams model files (`Qwen3-VL` `.gguf`, `--mmproj`, Whisper weights, ONNX detectors) into `%LOCALAPPDATA%\ClipForge\models`.
   * `POST /jobs/start` — Accepts `{ "video_path": "C:\\Captures\\gameplay.mp4", "clip_mode": "both", "aspect_ratios": ["16:9", "9:16"] }` and launches `orchestrator.py` in a background worker thread.
   * `GET /jobs/{job_id}` — Returns real-time wave progress percentages and the generated `edl.json` candidate list.
   * `POST /jobs/{job_id}/export` — Triggers Wave 4 hardware rendering on user-approved clips.

3. In `backend/agents/vision_director.py` (Wave 3), manage `llama-server` cleanly as an ephemeral subprocess:
   * Launch `llama-server.exe -m <model.gguf> --mmproj <mmproj.gguf> --port 8081 -ngl 99`.
   * Wait for `http://127.0.0.1:8081/health` to return `200 OK`.
   * Send sampled base64 frames to `http://127.0.0.1:8081/v1/chat/completions` with JSON schema enforcement to classify the game and rank candidate clips.
   * Wrap execution in a `try...finally` block calling `process.terminate()` and `process.wait(timeout=5)` so GPU VRAM is guaranteed to clear before Wave 4 begins.

---

### Step 3: Compile Python Source into a Native Binary with Nuitka
To protect your proprietary agent logic and avoid shipping a Python installation to customers, compile `backend/main.py` into native C++ machine code via **Nuitka** (requires Visual Studio Build Tools C++ workload installed on your dev machine):

```bash
python -m nuitka ^
  --standalone ^
  --onefile ^
  --windows-console-mode=disable ^
  --include-package=faster_whisper ^
  --include-package=onnxruntime ^
  --include-package=mediapipe ^
  --output-filename=engine-x86_64-pc-windows-msvc.exe ^
  backend/main.py
```

Copy the resulting `engine-x86_64-pc-windows-msvc.exe` into `src-tauri/binaries/`, alongside `llama-server-x86_64-pc-windows-msvc.exe` (CUDA build from official `llama.cpp` releases) and `ffmpeg-x86_64-pc-windows-msvc.exe` (LGPL shared/exe build).

---

### Step 4: Configure Tauri v2 (`tauri.conf.json`) & NSIS Installer Hooks

Avoid two common Windows production bugs:
1. **CSP Localhost Blocking:** Tauri production builds run on `https://tauri.localhost` and block `fetch()` calls to `http://127.0.0.1:8765` unless explicitly whitelisted.
2. **Locked Sidecars During App Updates:** If `engine.exe` or `llama-server.exe` remains open in the background during an upgrade, the installer cannot overwrite the `.exe`.

Configure `src-tauri/tauri.conf.json`:

```json
{
  "productName": "ClipForge AI",
  "version": "1.0.0",
  "identifier": "com.clipforge.ai",
  "app": {
    "security": {
      "csp": "default-src 'self'; connect-src 'self' http://localhost:8765 http://127.0.0.1:8765 https://tauri.localhost; img-src 'self' asset: https://asset.localhost blob: data:; media-src 'self' asset: https://asset.localhost blob:",
      "dangerousDisableAssetCspModification": true
    }
  },
  "bundle": {
    "active": true,
    "targets": ["nsis"],
    "externalBin": [
      "binaries/engine",
      "binaries/llama-server",
      "binaries/ffmpeg"
    ],
    "windows": {
      "webviewInstallMode": {
        "type": "embedBootstrapper"
      },
      "nsis": {
        "installMode": "currentUser",
        "installerHooks": "installer-hooks.nsh"
      }
    }
  }
}
```

Create `src-tauri/installer-hooks.nsh` to terminate lingering sidecar processes prior to installation or update:

```nsis
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec 'taskkill /F /IM engine.exe'
  nsExec::Exec 'taskkill /F /IM llama-server.exe'
  nsExec::Exec 'taskkill /F /IM ffmpeg.exe'
  Sleep 1000
!macroend
```

---

### Step 5: Build, Sign, and Distribute Your Commercial `Setup.exe`

1. **Deterministic Build Sequence:**
   * Compile `engine-x86_64-pc-windows-msvc.exe` with Nuitka and place it in `src-tauri/binaries/`.
   * Sign all three binaries inside `src-tauri/binaries/` using Microsoft `signtool.exe`.
   * Run `npm run tauri build` to generate the installer at:
     `src-tauri/target/release/bundle/nsis/ClipForge AI_1.0.0_x64-setup.exe`.
   * Sign the final `Setup.exe` installer using **Azure Trusted Signing** or an OV/EV Code Signing Certificate so Windows SmartScreen trusts your software immediately.

2. **Zero-Egress Model Hosting:**
   * Host your quantized `.gguf` and `.onnx` model bundles on **Cloudflare R2** (zero egress bandwidth fees) or direct Hugging Face release URLs so first-launch model downloads cost you $0/month even as user volume scales.

---

## Part 3: 6-Week MVP Execution Roadmap

* **Week 1–2 (Core Audio + Cut Engine):** Build a standalone Python CLI implementing **Wave 1** (`faster-whisper` transcription + ONNX laughter detection) and **Wave 4** (FFmpeg NVENC slicing + burned-in `.ass` kinetic captions). Validate clip timing quality across 5 real gaming VODs.
* **Week 3 (Vision & Director Brain):** Integrate **Wave 3** (`llama-server.exe` + `Qwen3-VL-4B`) to automatically identify the game title, score visual chaos/fails, filter out false audio peaks, and produce structured `edl.json` timelines.
* **Week 4 (HUD Skill Detection & 9:16 Split-Screen):** Add **Wave 2** (`RF-DETR` + `PaddleOCR`) to capture silent high-skill FPS multi-kills and clutches, plus `MediaPipe` facecam tracking for automated 9:16 vertical Shorts rendering.
* **Week 5 (Desktop UI & Timeline Editor):** Build the Tauri v2 + React interface featuring zero-copy drag-and-drop, real-time wave progress bars, interactive trim handles, and first-launch model downloading.
* **Week 6 (Packaging, Licensing & Launch Prep):** Implement Ed25519 offline license key verification, compile the Python backend via Nuitka, test on clean Windows 10/11 VMs (8 GB VRAM & CPU fallback), sign the NSIS `Setup.exe`, and prepare store pages.