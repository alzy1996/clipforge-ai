# ClipForge — Phase 1 UI Spec (v1.1)

**Date:** 2026-12-03 · **Phase:** 1 (text only) · **Version:** v1.1 (owner-review fixes applied) · **Status:** WAITING FOR SAM — APPROVED / MODIFY
**Built in:** Phase 4 (Tauri v2 + React + Tailwind). Phase 2–3 use a simple KEEP/DELETE scoreboard page instead.
**Source:** Sam's reference screenshot (dark video editor), used for layout + colours only. The image is not stored in the repo; no names, logos or pictures from it are copied.

---

## 0. TL;DR

- **Look:** the reference's dark editor layout (top bar, 3 panels, timeline with tracks), with 4 deliberate changes (§2).
- **Colours:** 9 tokens were **measured** from the reference. Every text pair we allow passes WCAG AA (≥ 4.5:1); the lowest is **4.71:1** (audio-blue text on `--panel-2`).
  - Coloured text (error red, audio blue) sits only on bg / panel / panel-2. On raised or selected rows it drops below 4.5:1, so there the text stays `--text` with a coloured icon, or uses the lighter `-text` variants (§3).
- **Languages:** EN + AR from day one. Arabic mirrors the panels; the timeline, video and timecodes stay left-to-right.
- **States:** every screen has loading / error / empty states (§8).
- **Icons:** line icons only (Lucide) — no emoji. Motion is short and calm, with no looping animation.
- **Text:** all of it lives in ONE file, `app/src/content/strings.json` (EN + AR, product name included → rename = 1 line).

---

## 1. Principles

1. **One job per screen:** Home = add a recording · Processing = wait · Review = choose clips · Export = save.
2. **Instant feedback:** every click shows a change within 100 ms (pressed state, toast, progress).
3. **What you set stays:**
   - Your trims, word edits and choices are never changed by the app.
   - Auto-suggestions only show; they never overwrite.
4. **Undo everywhere:** delete → 5-s "Undo" toast + `Ctrl+Z`. The delete button sits far from the keep/add buttons.
5. **High contrast, zero clutter:** dark UI, text ≥ 4.5:1, one primary (white) button per screen.
6. **Human-made look:** no gradients, glows, glass or "AI sparkle"; flat panels, clear type.
7. **Explain the AI:** each clip shows "Why this clip?" with the signals that picked it.
8. **Errors say what to do next:** e.g. "Close your game to continue", never "Error 0x80…".

---

## 2. Reference → ClipForge

| # | Reference area | ClipForge |
|---|---|---|
| 1 | Top bar | logo · recording name · detected game ▾ (fix it if wrong) · MARK IT chip · **Export (n)** |
| 2 | "Import media" panel | **Clips found** — tabs All / Skill / Funny / Marked · score · keep tick |
| 3 | Preview | plays the clip · 16:9 ↔ 9:16 switch · live word captions · drag crop / facecam box |
| 4 | "Text setting" panel | **Caption style** + **Why this clip?** |
| 5 | Timeline header (speed + ruler) | **zoom** slider (replaces speed) · ruler · orange playhead · whole-recording minimap |
| 6 | Tracks | VIDEO (purple) · MIC AUDIO (blue waveform) · CAPTIONS (cyan word chips) + new **MOMENTS** lane |

**Changes from the reference**
- **A — Contrast.** The reference's faint breadcrumb text measured **1.84:1**. Ours is ≥ 4.5:1 everywhere.
- **B — No speed control.** We never speed up clips or voices.
- **C — MOMENTS lane.** It shows WHY a clip was picked: skill ◆ · funny ● · your mark ⚑.
- **D — Main/timeline divider.**
  - The reference is ≈ 50/50 (measured 266 px main row vs 258 px timeline in a 586-px-tall app).
  - Ours starts 55/45 so the preview is bigger. The divider is draggable and remembered.

**Proportions measured** (app frame 944 px wide in the 1200×800 reference image):

| Area | Size | Share of width | ClipForge |
|---|---|---|---|
| Left panel | 266 px | 28 % | 28 % (min 320 px) |
| Preview | 429 px | 46 % | the rest |
| Right panel | 234 px | 25 % | 24 % (min 300 px) |
| Top bar | 43 px tall | ≈ 7 % of app height | fixed **56 px** |

---

## 3. Colour tokens

`app/src/theme/tokens.css` — CSS variables, also mapped into Tailwind.

| Token | Hex | Source | Use | Contrast (WCAG) |
|---|---|---|---|---|
| `--bg` | `#141517` | **measured** — app background | window, gaps between panels | text 16.46 |
| `--panel` | `#18191B` | **measured** — left panel, track lanes | panels, lanes | text 15.84 · text-2 8.29 · text-3 6.02 |
| `--panel-2` | `#1D1E20` | **measured** — right panel | right panel, cards | text 15.03 · text-2 7.86 · text-3 5.71 |
| `--raised` | `#222627` | **measured** — ruler strip | ruler, row hover, input fill | text 13.76 · text-2 7.20 · text-3 5.23 |
| `--selected` | `#26282D` | derived | selected row / card fill | text 13.28 · text-2 6.95 · text-3 5.05 |
| `--line` | `#2E3036` | derived | dividers (decoration only) | 1.33 — never the only cue |
| `--line-input` | `#6B6E76` | derived | input + drop-zone borders | 3.45 vs panel · 3.58 vs bg (≥ 3:1 ✓) |
| `--text` | `#F2F3F5` | derived | main text | ≥ 13.28 on every surface |
| `--text-2` | `#B1B2B4` | derived | secondary text | ≥ 6.95 |
| `--text-3` | `#969799` | derived | meta, small timecodes | ≥ 5.05 |
| `--btn` | `#FFFFFF` | **measured** — Export button | primary button fill | `--bg` text on it 18.27 |
| `--video` | `#8A35E4` | **measured** | video clip block (fill only) | as text 3.11 ✗ → never text · white text on it 5.66 ✓ · outline `#B07CF3` 5.58 vs lane |
| `--audio` | `#3393AF` | **measured** | waveform | as text: panel 4.97 · panel-2 4.71 ✓ · raised 4.32 / selected 4.17 ✗ → `--audio-text` there · text ON it: `--bg` 5.16 ✓ (white 3.54 ✗) |
| `--captions` | `#1D9BC1` | **measured** | caption word chips | as text 5.45 on panel · ≥ 4.57 on every surface ✓ · text ON it: `--bg` 5.66 ✓ (white 3.23 ✗) |
| `--playhead` | `#FC7827` | **measured** | playhead, selected border, skill pins | 6.58 on panel · `--bg` text on it 6.83 |
| `--funny` | `#FFD60A` | derived | funny pins, caption highlight | 12.46 · `--bg` text on it 12.94 |
| `--ok` | `#34C77B` | derived | done / pass | 8.04 · `--bg` text on it 8.35 |
| `--warn` | `#F5B841` | derived | warnings | 9.90 · `--bg` text on it 10.28 |
| `--error` | `#F0524F` | derived | errors | as text: panel 5.05 · panel-2 4.79 ✓ · raised 4.38 / selected 4.23 ✗ → `--error-text` there · `--bg` text on it 5.24 (white 3.49 ✗) |
| `--error-text` | `#F36A67` | derived | error text on raised / selected | raised 5.14 · selected 4.96 ✓ |
| `--audio-text` | `#3BA0BD` | derived | audio-blue text on raised / selected | raised 5.06 · selected 4.88 ✓ |
| `--focus` | `#FFFFFF` | derived | focus ring 2 px + 2 px offset | 18.27 vs bg |

**Rules**
- Text on a coloured fill always uses the pair marked ✓ above:
  - **white** on video purple;
  - **dark (`--bg`)** on audio, captions, playhead, funny, ok, warn and error fills.
- The purple clip block on a lane is 2.95:1, below the 3:1 rule for shapes. So it always gets the 1-px `#B07CF3` outline (5.58:1) and white trim handles (5.66:1).
- **Coloured text:** `--error` and `--audio` as text only on `--bg` / `--panel` / `--panel-2`. On `--raised` / `--selected` use `--text` + a coloured icon, or `--error-text` / `--audio-text`. Every other text colour passes on every surface (lowest: captions on selected, 4.57).
- Colour is never the only signal: pins have shapes (◆ ● ⚑), and status chips have words.
- All numbers above come from the WCAG 2.x contrast formula, run on 2026-12-03.

---

## 4. Typography

| Role | EN — Inter | AR — Cairo | Weight |
|---|---|---|---|
| Screen title | 20 / 28 | 22 / 32 | 600 |
| Section title | 16 / 24 | 17 / 26 | 600 |
| Body | 14 / 20 | 15 / 24 | 400 |
| Button | 14 / 20 | 15 / 22 | 600 |
| Meta / labels | 12 / 16 | 13 / 20 | 500 |
| Timecode | 13 / 16, tabular figures | same (Latin digits) | 500 |

- **Arabic is one size step larger** than English, and **never letter-spaced**.
- **Digits are Latin (0–9) in both languages.**
  - The Arabic font face is declared with `unicode-range` so digits render in Inter with tabular figures.
  - Timecodes don't jump.
- **Minimum size:** 12 px EN / 13 px AR.
- **Fonts are bundled** (offline), all OFL: Inter, Cairo; caption fonts in §14.
- **Check after the first build:** no missing-glyph boxes for « » ! · › — on the Arabic screens.

---

## 5. Spacing, shape, sizes

| Item | Value |
|---|---|
| Grid | 4 · 8 · 12 · 16 · 24 · 32 px |
| Panel | radius 16 · padding 16 · gap between panels 12 |
| Card | radius 12 · padding 8 |
| Button | radius 10 · height **44 px** for every text button (primary, secondary, ghost, in dialogs and rows) |
| Input / select | radius 8 · height 36 · fill `--raised` · border `--line-input` |
| Hit area | ≥ 44×44 px even for 16-px icons (icon-only buttons are 44×44) |
| Window | designed at 1920×1080 · minimum 1280×720 · Windows scaling handled by WebView2 |
| Narrow (< 1440 px wide) | the right panel folds into a 48-px icon rail + a 320-px slide-over |

**Icons:** Lucide (ISC licence), 1.5 px stroke, 16 / 20 px, always `--text-2` or the token's colour.
- MOMENTS pins: `diamond` (skill), `circle` (funny), `flag` (mark).
- **No emoji anywhere.**

---

## 6. Screens

### S0 · Setup (first launch)
1. **Check your PC.** Rows for GPU · video memory · driver · Vulkan · free disk. Each row shows pass ✓ / warn / fail, plus one line saying why.
   - Below minimum: warning banner "Below minimum — runs slowly, some AI checks off", with the option to continue.
   - No compatible GPU at all: "No compatible graphics card found — ClipForge will run on the CPU (slower, AI check off)." + **[Continue on CPU]**.
   - Windows N / KN without the Media Feature Pack: fail row + install link (video playback and export need it).
2. **Download AI models.**
   - List with sizes and a total (≈ 4–5 GB at T1).
   - One progress bar per file, plus Pause / Resume. Downloads resume after a cut.
   - Empty state: "No AI models installed yet." + **[Download (size)]**.
3. **Ready.** MARK IT tip: "Press F9 in-game when something great or funny happens."

(The licence-key step is added in Phase 5, before step 2.)

### S1 · Home
- **Top bar:** logo · `MARK IT · F9` chip (green dot = on · click → on/off + change key) · Settings icon.
- **Drop zone:** 960×240, dashed 2 px `--line-input`, radius 16.
  - Text: upload icon · "Drop your gameplay recording here" · **[Choose file]** · "MP4 · MKV · MOV · FLV — stays on your PC".
  - Drag-over: border `--text`, fill `--raised`. A wrong file type gives an `--error` border + "This file type isn't supported".
- **Tip card** (only when the last recording had no mic track): "Funny clips work best when your mic has its own audio track. How to set it up ›". The help page is bundled offline, and its text lives in `strings.json` too (EN + AR).
- **Recent recordings:** rows 64 px.
  - Thumbnail 96×54 · name (middle-ellipsis) · game · length · date.
  - Status chip: New / Processing 42 % / Ready / Interrupted / File missing.
  - Row action: Open / Resume / Locate.

### S2 · Job sheet (after a drop)
A side sheet, 480 px wide (it opens from the left in Arabic).
- **Header:** file name · length · resolution · "Detected: Helldivers 2 (from the file name)" **[Change ▾]**.
- **Find:** segmented **Skill / Funny / Both** (default Both). When marks matched, it also shows "Marked only (3 marks)".
- **Export as:** ☑ 16:9 ☑ 9:16.
  - The 9:16 layout uses 3 radio cards with small diagrams: Centre crop / Facecam split / Full frame + blur.
  - Facecam split is disabled when no face is found, with a tooltip saying why.
- **Mic track:**
  - Auto result: "Track 2 — your mic" or "No mic track found".
  - **[Change]** lists the tracks, each with ▶ 5-s sample + loudness.
- **Caption language:** Auto / English / Arabic.
- **Warnings** (warn icon + one line each), e.g. "720p recording — vertical clips will look soft." · "No mic track — funny moments are harder to find."
- **Footer:** [Cancel] text button on the far side · **[Start]** primary 44 px.

### S3 · Processing
- **Header:** recording name · game · overall bar (6 px, `--btn` on `--raised`) · "18 % · about 10 min left".
- **Stage rows** (48 px): icon (waiting / running / done / skipped / failed) · name · one plain line · time taken.

  | Stage | Plain line |
  |---|---|
  | Reading the file | |
  | Listening | laughs, screams, loud moments |
  | Watching | motion, game messages |
  | Picking moments | |
  | Writing captions | |
  | AI check | (Phase 3) |
  | Making previews | |

- **Live counter:** "Moments found so far: 7" + a whole-recording mini timeline (24 px) where pins appear as they are found.
- **Paused banner** (warn): "Close your game to continue — needs 4.6 GB of video memory, 1.2 GB free." **[Use CPU instead]** [Wait].
- **Footer:** [Cancel scan] alone on the far side, with a confirm dialog. Closing the window keeps ClipForge working in the tray.

### S4 · Review (main screen — mapped from the reference)

```
┌─ TOP BAR 56 px ──────────────────────────────────────────────────────────────────────────────────┐
│ ClipForge   HELLDIVERS 2_04-12-2024_...mp4   Game: Helldivers 2 v   MARK IT F9   [Export (3)]    │
├─ CLIPS FOUND 28% ────┬─ PREVIEW (rest) ─────────────────────────────┬─ STYLE + WHY 24% ──────────┤
│ Clips found (12)     │                                              │ Caption style              │
│ All Skill Funny Mark │      16:9 frame  /  9:16 frame               │ Font      Montserrat v     │
│ Sort: Best v         │      (9:16: drag the crop box)               │ Size      ---o---   72     │
│ +--------+ +--------+│                                              │ Colour    [] White         │
│ | thumb  | | thumb  |│                                              │ Highlight [] Yellow        │
│ | S 87   | | F 74   |│                                              │ Outline   ---o---   6      │
│ |[x]0:24 | |[ ]0:31 |│                                              │ Position  Middle v         │
│ +--------+ +--------+│ [16:9|9:16] [CC]  |< > >|  10:26.10 / 37:13  ├────────────────────────────┤
│   ...                │                                              │ Why this clip?             │
│                      │                                              │ Bot Drop Detected  10:28   │
│                      │                                              │ action =======---  0.70    │
│                      │                                              │ loud   =====-----  0.50    │
├──────────────────────┴──────────────────────────────────────────────┴────────────────────────────┤
│ Zoom ---o---      ruler 10:16 ------------------------------ 10:59      minimap _._-^-_._        │
├────────────┬─────────────────────────────────────────────────────────────────────────────────────┤
│ VIDEO      │ ......[|=============== clip ===============|]......                                │
│ MIC AUDIO  │ _.-^-._.-^^-._.-^-._.-^-._   (blue waveform)                                        │
│ CAPTIONS   │        [WE] [ARE] [SO] [DEAD]   [RUN]                                               │
│ MOMENTS    │             S                    F              M                                   │
│ 120 px     │ orange playhead = one vertical line across all four tracks                          │
└────────────┴─────────────────────────────────────────────────────────────────────────────────────┘
```
*(Wireframe only. S = skill pin (diamond icon) · F = funny pin (circle icon) · M = your mark (flag icon) · [x] = kept. The clip and numbers are illustrations, not results.)*

- **Split:** main row 55 % · timeline 45 % (min 240 px), with a draggable, remembered divider.
- **Clip cards:** 2 columns.
  - Thumbnail 16:9 with a keep tick (20 px, 44-px hit area).
  - Kind icon + score (S_final × 100) + duration.
  - Title, 2 lines, `--text-2`.
  - Selected = 2-px `--playhead` border.
  - Deleted cards hide (Undo toast); "Show deleted" sits in the Sort menu.
- **Preview:**
  - Plays the proxy MP4 with captions drawn live.
  - **16:9 | 9:16** segmented (44 px) · CC toggle · prev / play / next.
  - Timecode `mm:ss.cc / total`, tabular.
  - In 9:16 mode the crop box (or facecam box) is draggable; the position is saved per recording.
- **Caption style:** font · size · text colour · highlight colour · outline · position. Changes show live in the preview.
- **Why this clip?:**
  - The HUD event text + time.
  - The top 3 signals as bars (0–1, labelled in words, value shown).
  - AI reason (Phase 3).
  - Editable title.
- **Timeline:**
  - Shows the clip ±10 s. The whole-recording minimap sits on the right of the header: click to jump, candidate ticks in purple.
  - **Trim handles:** white, 8 px, 44-px hit area. When a handle is dragged near a word edge, a 1-px snap guide line appears; the app never forces it.
  - **CAPTIONS:** click a word chip to fix its text or hide it (word timing edits come later).
  - **MOMENTS:** pins with tooltips ("Laugh · 0.82").
- **Export (n):** white primary button, top-right (top-left in Arabic). Disabled when 0 clips are kept, with the tooltip "Keep at least one clip".

### S5 · Export
- **Header:** "Export 3 clips" · output folder (path · [Change] · [Open]) · file-name preview `Helldivers2_Skill_01_10m26s_9x16.mp4`.
- **Rows:** thumbnail · title · duration · format chips (16:9 / 9:16, toggle).
  - Status: Queued / 45 % / Done ✓ "−14.0 LUFS" / Failed — reason + [Retry].
- **Footer:** **[Export]** primary. When finished: **[Open folder]** + "Done — 6 files saved".
- A 720p → 9:16 soft warning row is shown when it applies.

### S6 · Settings
Left nav sections:

| Section | What's in it |
|---|---|
| General | language EN / AR |
| MARK IT | key recorder · sound on/off · start with Windows / tray |
| Output | folder · 16:9 size Source / 1080p · default formats + 9:16 layout |
| Captions | default style + language |
| Hardware & models | tier · GPU · re-check · models with sizes, Repair · NVIDIA speed pack · empty: "No AI models installed" + [Download] |
| Storage | cache size · keep N days · Clear cache · empty: "Cache is empty." |
| About | version · **Open-source licences** (full notices) · logs folder · Export logs |

---

## 7. Global feedback

- **Toasts:** bottom centre, 4 s (Undo toasts 5 s), max 1 at a time; `--raised` fill + coloured 4-px start border.
- **Confirm dialogs:** only for destructive actions (cancel scan, clear cache). The primary button names the action ("Clear cache"), never "OK".
- **Progress:** real numbers only. A spinner appears only when waiting > 1 s with no percentage.

---

## 8. States — every screen

| Screen | Loading | Error | Empty |
|---|---|---|---|
| S0 Setup | "Checking your PC…" + skeleton rows | red row + reason + fix link (driver page / free disk / Media Feature Pack); download fail → Retry (resumes) | no compatible GPU → [Continue on CPU] · no models yet → "No AI models installed yet" + [Download] |
| S1 Home | 3 skeleton rows | engine stopped → "ClipForge's engine stopped — Restart" | "No recordings yet — drop one above to start." |
| S2 Job sheet | "Reading the file…" on the sheet | still recording / unreadable → message + Close | no audio track → warning, funny off |
| S3 Processing | stage rows with live % | failed stage → red row + reason + [Retry from here] + [Export logs] | 0 moments → "No moments found" + tips (try Both · use MARK IT) |
| S4 Review | thumbnail + spinner in the preview while the proxy loads | proxy failed → "Preview failed — Rebuild" | empty filter → e.g. "No funny clips in this recording." |
| S5 Export | per-row progress | per-row failure + Retry · disk-low banner with GB needed | nothing kept → Export disabled + "Keep at least one clip" |
| S6 Settings | sizes loading | model corrupt → Repair | no models → "No AI models installed" + [Download] · empty cache → "Cache is empty." |

---

## 9. Keyboard (Review)

| Key | Action |
|---|---|
| Space | play / pause |
| ← / → | 1 frame back / forward |
| Shift + ← / → | 1 s back / forward |
| I / O | set in / out at the playhead |
| ↑ / ↓ | previous / next clip |
| Enter | keep / un-keep |
| Delete | delete clip (5-s Undo) |
| Ctrl + Z / Ctrl + Y | undo / redo |
| C | captions on / off |
| V | 16:9 ↔ 9:16 |
| + / − | timeline zoom |
| Ctrl + E | export |

← / → always mean earlier / later, in Arabic too, because the timeline stays left-to-right.

---

## 10. Arabic / RTL rules

- `dir="rtl"` + `lang="ar"` on `<html>`. Layout uses logical CSS (`margin-inline-start`, `inset-inline-end`), never left/right.
- **Mirror in RTL:**
  - Panel order (Clips found on the right, Style + Why on the left).
  - Sheet side, text alignment, chevrons / back arrows.
  - Progress bars fill from the right.
  - Toast start-border.
- **Never mirror:**
  - The timeline and ruler (time flows left → right), the video and the crop box.
  - The waveform, timecodes, numbers and file paths.
  - Hotkey names (F9), the play icon.
- Latin names inside Arabic sentences (file names, game titles) go in `<bdi>` so punctuation doesn't jump.
- **Plurals:**
  - Arabic plurals go through ICU MessageFormat (`zero / one / two / few / many / other`).
  - Where possible, put the number in brackets instead: «المقاطع المكتشفة (12)».
- **Arabic check:** each UI string is checked by Sam before release. Grammar is auto-fixed and repeated words removed — in our UI strings only. Caption text (what Whisper heard, or what the user typed) is never auto-changed.

---

## 11. Accessibility

- Text ≥ 4.5:1 and shapes/borders ≥ 3:1 (§3) — all pass.
- **Keyboard:** every action works by keyboard. Visible focus ring: 2 px `--focus` + 2-px offset.
- **Screen readers:** icon buttons carry `aria-label` (EN/AR). Progress and toasts use `aria-live="polite"`.
- `prefers-reduced-motion` → transitions become 0 ms.
- Nothing flashes more than 3 times per second.

---

## 12. Motion

- **Durations:** 150 ms for hover / press, 200 ms for panels / sheets / toasts, with an ease-out curve.
- **No continuous animation:**
  - Allowed: the progress fill, and a spinner only while waiting with no percentage.
  - Never: float, wobble, shake, flash, bounce, zoom punch.
- **Preview playback is real-time only** — no speed control (change B).

---

## 13. Strings (sample — the full file is built in Phase 4)

| Key | EN | AR |
|---|---|---|
| `home.drop` | Drop your gameplay recording here | اسحب تسجيل اللعب وأفلته هنا |
| `home.choose` | Choose file | اختر ملفًا |
| `home.recent` | Recent recordings | التسجيلات الأخيرة |
| `home.empty` | No recordings yet — drop one above to start. | لا توجد تسجيلات بعد — أفلت تسجيلًا في الأعلى للبدء. |
| `job.find` | Find | ابحث عن |
| `mode.skill` · `mode.funny` · `mode.both` | Skill · Funny · Both | مهارة · مضحكة · كلاهما |
| `mode.marked` | Marked only | المُعلَّمة فقط |
| `job.start` | Start | ابدأ |
| `warn.soft916` | 720p recording — vertical clips will look soft. | التسجيل بدقة 720p — ستظهر المقاطع العمودية أقل حدّة. |
| `warn.noMic` | No mic track — funny moments are harder to find. | لا يوجد مسار مستقل للميكروفون — سيكون العثور على اللحظات المضحكة أصعب. |
| `proc.title` | Finding your moments… | نبحث عن لحظاتك… |
| `stage.ingest` · `stage.hear` · `stage.see` | Reading the file · Listening · Watching | قراءة الملف · الاستماع · المشاهدة |
| `stage.pick` · `stage.words` · `stage.director` · `stage.preview` | Picking moments · Writing captions · AI check · Making previews | اختيار اللحظات · كتابة النص · فحص الذكاء الاصطناعي · تجهيز المعاينات |
| `review.clips` | Clips found | المقاطع المكتشفة |
| `review.tabs` | All · Skill · Funny · Marked | الكل · مهارة · مضحكة · مُعلَّمة |
| `review.why` | Why this clip? | لماذا هذا المقطع؟ |
| `review.captionStyle` | Caption style | نمط النص |
| `action.keep` · `action.delete` · `action.undo` | Keep · Delete · Undo | احتفاظ · حذف · تراجع |
| `action.export` | Export ({n}) | تصدير ({n}) |
| `export.openFolder` | Open folder | فتح المجلد |
| `action.cancel` · `action.resume` | Cancel · Resume | إلغاء · استئناف |
| `markit.chip` | MARK IT · F9 | علِّمها · F9 |
| `markit.tip` | Press F9 in-game when something great or funny happens. | اضغط F9 أثناء اللعب عندما تحدث لحظة رائعة أو مضحكة. |
| `review.empty` | No clips found. Try Both, or press F9 while playing next time. | لم نجد مقاطع. جرّب «كلاهما»، أو اضغط F9 أثناء اللعب في المرة القادمة. |
| `settings.title` · `settings.language` | Settings · Language | الإعدادات · اللغة |
| `setup.noGpu` | No compatible graphics card found — {app} will run on the CPU (slower, AI check off). | لم نجد كرت شاشة متوافقًا — سيعمل {app} على المعالج (أبطأ، وفحص الذكاء الاصطناعي متوقف). |
| `models.none` | No AI models installed yet. | لم تُثبَّت نماذج الذكاء الاصطناعي بعد. |
| `models.download` | Download ({size}) | تنزيل ({size}) |
| `storage.empty` | Cache is empty. | ذاكرة التخزين المؤقت فارغة. |
| `help.mic.title` | Put your mic on its own track | ضع الميكروفون على مسار مستقل |

Engine error messages (`err.*`) are in the architecture doc §7, in the same file format.
- **One Arabic word for captions:** «النص» (as in «كتابة النص», «نمط النص») — never «الترجمة», which reads as "translation".
- **Funny = «مضحكة»**, agreeing with «مقاطع» / «لحظات».

---

## 14. Burned-in captions (export)

| | EN | AR |
|---|---|---|
| Font | Montserrat ExtraBold (OFL) | Cairo Black (OFL) · Lalezar for big titles |
| Size 9:16 | 3.75 % of height (72 px at 1920) — target visible size, calibrated per font | 4.2 % (80 px) — same |
| Size 16:9 | 5 % of height (54 px at 1080 · 36 px at 720) | 5.6 % (60 px at 1080) |
| Words per line | 1–3 words · wrapped by measured width ≤ 800 px (at 1080 wide) | same |
| Colours | white `#FFFFFF` · current word `#FFD60A` · black outline (6 px at 9:16, 4 px at 16:9) · no shadow | same |
| Case | UPPERCASE option (default on) | never |
| Letter-spacing | default | **none** |

- **Contrast:** yellow on its black outline 14.88:1 · white 21:1.
- **Size calibration (measured in P2 on libass frames, complex shaping):** libass scales each font by its own metrics, so the same size value draws a different visible size per font. The preview uses the same factors.
  - Montserrat ExtraBold: visible "H" = 0.45 × size, em = 0.643 × size (reviewer's estimate 0.64 ✓).
  - Cairo Black: visible alif = 0.37 × size, em = 0.529 × size (estimate 0.53 ✓).
  - Lalezar: visible alif = 0.36 × size, em = 0.633 × size.
  - A test re-measures them on every CI run (± 3 %).
- **Arabic word order:** with one colour per word, the highlighted first word must sit on the RIGHT. The .ass style uses `Encoding −1` for this. With the default value the first word sat on the left (measured 0.06 of the line width vs 0.93 fixed). The Arabic gate re-checks it before every burn-in.
- **Default position (caption block centre), per game profile:**

  | Format / layout | Position | Profile key |
  |---|---|---|
  | 9:16 · A centre crop | 68 % of height · **Helldivers 2: 25 %** (upper band — the third-person diver sits in the lower middle; checked on VOD #1 frames in P2: clear of the compass / banner above and the diver below) | `vertical.caption_y.916_A` |
  | 9:16 · B facecam split | 42 % (just below the seam — never on the face) | `916_B` |
  | 9:16 · C full frame + blur | 72 % (under the picture) | `916_C` |
  | 16:9 | 85 % | `169` |

- **9:16 safe zone** (approx. for Shorts / Reels / TikTok):
  - The caption block stays inside x 140–940 px and y 15 %–75 %.
  - The right-side app buttons and the bottom caption area of those apps stay clear.
  - The user can move it (Position setting); it never goes outside the safe zone.
- **Rendered with libass** (EN + AR). The Arabic shaping check is done on real frames in Phase 2 (HarfBuzz/FriBidi in the LGPL FFmpeg build).
- **If rendered Arabic can't be verified**, AR captions are switched off and exported as an `.srt` beside the clip instead.
