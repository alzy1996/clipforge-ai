# ClipForge: Timeline + Montage Plan (v0.2)

**Status:** APPROVED by Sam 2026-12-04. T1 (look test) OK'd by Sam 2026-12-04. **T2 (real timeline) DONE 2026-12-05** (spec in §7), waiting for Sam's T2 OK. **AI credits:** 0 (everything is code).
**Goal:** the Review screen becomes the editor from Sam's reference picture, with the same layout and the same feel. It adds montage tools for gaming clips: transitions, text animations, zoom punches, speed ramps, colour looks, music and sound effects. Export goes to 16:9 + 9:16.

---

## 1. "Exactly the same": what that means

| Reference area | ClipForge v0.2 (same position, size and style) |
|---|---|
| Left icon rail (7 icons) + "Shapes" tooltip | Rail: **Media · Transitions · Effects · Text · Audio · Looks · Stickers** |
| "Import media" panel, tabs All / Video / Image / Sound, 2-column tiles | **Media panel:** found clips + your own imports (video, image, music). Same tabs, same tiles. |
| Big preview: selected text box, 16:9 ▾, play bar, crop / adjust buttons, volume slider | The same, live: drag and resize the text on the video; 16:9 ↔ 9:16 |
| "Text setting" panel (font, size, colour, align, colour + border rows) | **Inspector:** settings for whatever is selected (text, clip, transition, effect) |
| Speed 1.5X + cut / split / delete tools + ruler + orange playhead | Same row: speed, split, delete, undo, snap, zoom |
| Tracks MEDIA 1 (purple), AUDIO 1 (blue waveform), TEXT 1 (cyan) | Same colours and glow. Add tracks freely: MEDIA 2, AUDIO 2 (music), TEXT 2, plus one **FX** track |
| Top bar: logo · project name ▾ · avatar · white **Export** | Same. Our own logo; no avatar (offline app) → a Settings button sits there |

**Only 3 differences from the picture (defaults; say if you want them gone):**
1. **Our logo and name.** Nothing of theirs is copied: no Torenno name or logo, and no photos from the picture.
2. **Faint grey text made readable.** Their breadcrumb text measured 1.84:1 contrast. Ours stays readable in sunlight (≥ 4.5:1); the colours themselves are unchanged.
3. **Arabic mirrors the panels.** The timeline still runs left → right, as in every editor.

The glow on the clips and the glass text box ARE copied, because you said "exactly". That overrides the old "no glow" rule in `docs/03`.

---

## 2. Montage toolbox (what you asked for)

**Ships in v0.2 (built and tested):**
- **Edit:** trim by dragging the edges, split, reorder, delete, ripple, snap to cuts / words / beats, undo / redo, copy / paste.
- **Transitions, about 25:** fade, dissolve, dip to black / white, wipe ×4, slide ×4, push, zoom in / out, circle open / close, radial, pixel, blur, plus a **whip pan** and **flash cut** of our own. Drag one onto a cut and stretch it to change its length.
- **Zoom punch + keyframes:** position, scale, rotation and opacity on any clip or text, with easing (ease in / out / bounce).
- **Speed ramp:** 0.25× to 4× with a smooth curve. **Decision:** game sound follows the speed, your voice is muted on ramped parts, and it is never sped up (your rule).
- **Text animations, about 12:** pop, typewriter, slide, bounce, glitch-in, kinetic word-by-word (synced to the captions). Text is typed in the app, so Arabic stays correct.
- **Looks:** 10 colour presets (LUT files) + exposure / contrast / saturation sliders.
- **Effects:** camera shake, vignette, blur, glow, black bars, RGB split, freeze frame, picture-in-picture (facecam).
- **Audio:** music track, volume line, fade in / out, **auto-duck** (music drops under your voice), and an SFX pack (whoosh, hit, riser, boom) made by us in code. No licence problems.
- **Stickers / shapes:** arrows, circles, kill-counter badge.

**10× FEATURE: "Auto Montage" (one button).** It takes your kept clips, orders them by score, cuts them on the music beat, adds transitions + a title, and puts it all on the timeline in seconds. You then fix it by hand. No other editor knows *why* each clip is good, but ClipForge does.

**Not doing (honest):**
- **After Effects itself, or its plugins.** Plugins like Red Giant / Sapphire only run inside Adobe or other paying hosts, under their licence. We build our own versions of the effects gamers use most.
- **3D cameras, rotoscoping, motion tracking.** These may come later; each one is a big project.

---

## 3. How it stays the same on screen and in the export (risk #1)
- Preview = WebGL in the app, running live. Export = FFmpeg on your PC's graphics card.
- Every transition and effect is written twice (preview + export), to the same maths.
- **Test:** for each preset, a frame from the preview and a frame from the export must match. The check is measured (PSNR), not eyeballed.
- We ship only the free LGPL FFmpeg, so each effect uses LGPL filters only. The existing test already fails the build on a GPL-only filter.

## 4. Other risks
| Risk | Plan |
|---|---|
| Smooth 60 fps preview with many layers on an RTX 3070 / 2070 Super | Preview uses the small 540p copies; measure the FPS, and lower the quality only during scrubbing |
| Project saving / crash | Autosave every change into the local database; undo history survives a restart |
| Big scope | Built in phases below; you see screenshots and approve each one |

---

## 5. Phases (stop + wait for your APPROVED after each)
| # | What | You get |
|---|---|---|
| **T1** | **Look test:** the editor screen, static, with fake data, made to match your picture | Side-by-side image (your picture next to ours), EN + AR → **your OK** |
| T2 | Real timeline: tracks, clips, trim, split, reorder, snap, undo, playhead, zoom; live preview | Demo link updated + screenshots |
| T3 | Transitions + text + text animations + inspector | Demo + a test export |
| T4 | Keyframes, zoom punch, speed ramp, effects, stickers, looks, crop | Demo + a test export |
| T5 | Audio: music, ducking, SFX, waveforms | Demo + a test export |
| T6 | Auto Montage + export of the whole montage (16:9 + 9:16, −14 LUFS) | A real montage from VOD #1 for you to score |
| T7 | Windows installer `[win-build]` → you test it on the RTX 3070 | Installer link + one verdict line |

The demo link (https://claude.ai/artifact/Fo5a1tXQsQ2wNyYRJN7RpQ) is updated after every phase, so you can try it with no install.

## 6. Locked defaults (change any one with one line)
- The exact copy, with only the 3 differences in §1.
- Speed ramps never speed up your voice (§2).
- The SFX and music features use only our own sounds or your files. No AI music.
- Step 7 (your install test of test.11) can still happen any time; it doesn't block T1.

---

## 7. T2 spec: the real timeline (Sam: "T1 ok to t2", 2026-12-04)

This is the contract the T2 code is built and tested against. The data model is `app/src/editor/model/types.ts`.

### 7.1 Scope
**In T2:** the project model and autosave; MEDIA / AUDIO / TEXT tracks; clips from the scan; trim, split, move / reorder, delete, ripple, copy / paste / duplicate, snap, undo / redo, zoom and scroll; the playhead; live preview (proxies, 16:9 ↔ 9:16 frame); text items (typed text, the T1 style fields live, drag on the preview); constant clip speed (0.25×–4×); clip / sound volume; "Detach sound"; keyboard shortcuts.
**Not in T2 (later phase, shown honestly as "comes in Tn"):** transitions, text animations (T3); keyframes, zoom punch, speed ramps, effects, stickers, looks, crop (T4); music, own-file import, ducking, SFX, fades (T5); Auto Montage, montage export (T6).

### 7.2 Model rules
- **Time:** timeline positions are whole **frames** at `project.fps` (the recording's rate rounded: 30 for VOD #1). Source positions (`srcIn`) are **VOD seconds**. Never mix the two.
- **Source window:** a clip item can only show what its 540p proxy holds: `[final_in − 10 s, final_out + 10 s]`, clamped to `[0, vod duration]` (`SourceInfo.min/max`, the engine's preview pad). Trims and speed changes stay inside it.
- **Main track (MEDIA 1, `main: true`) is magnetic:** its items are always packed from frame 0 with no gaps, in order. Move = reorder (drop position decides the index); trim and delete ripple (later items close up); moving an item off it closes the gap.
- **Other tracks are free:** no two items on one track overlap. A drop that would overlap goes to the nearest free slot on that track (left or right, whichever is closer to where it was dropped; ties go right). `Shift+Delete` closes the gap on that track only.
- **Kinds:** media items go on media tracks, audio items on audio tracks, text items on text tracks. A clip's sound can sit on an audio track as an audio item (from the Sound tab, or "Detach sound", which mutes the media item).
- **Minimum item length:** 6 frames (0.2 s at 30 fps). Split needs at least that on both sides.
- **Locked tracks:** nothing on them moves, trims, splits or gets deleted, and nothing can be dropped on them. **Hidden tracks:** not drawn in the preview (audio: not heard). A new item made for you (Detach sound, `T`, the sound `+`) goes to a visible track, or a new one, so it is never hidden.
- **Speed (constant, T2):** `dur = round(srcLen × fps / speed)`, 0.25×–4×. A media item at speed ≠ 1× is silent in the preview: Sam's voice is never sped up (locked rule). Speed ramps are T4. `srcLen` (VOD seconds) is stored on the media item: a speed change keeps it, so 1× → 3× → 1× gives back the same length; a trim, split or paste sets it from what the item then shows.
- **Copy / paste between scans** keeps seconds: the clipboard remembers the frame rate it was copied at.
- **Layers in the preview:** the highest-numbered visible media track that has an item at the playhead is the picture. Text items draw above it, higher TEXT tracks on top.
- **Ids:** deterministic `p.nextId` counter (`i<n>` items, `t<n>` tracks), so tests and undo are stable. A project from disk with an id number of 1 000 000 000 or more is damaged: such an item is dropped (such a track makes the project unreadable), and `nextId` never goes past that, so ids stay exact integers.
- **Every operation is a pure function** `(project, ctx, …) → project` with unit tests; an operation that cannot apply returns the same object (no change, no history entry).

### 7.3 First open
The project for a scan is built from its **kept** clips in rank order on MEDIA 1, named like the reference (`Funny_01`, `Skill_02` = kind + rank). AUDIO 1 and TEXT 1 start empty with a drop hint. "Start over" (project menu, with a confirm) rebuilds it from the kept clips; it is one undo step.

### 7.4 Saving (engine)
- `project.get {job_id}` → `{project: object | null, rev: int, history: object | null, updated_at: str | null}`.
- `project.save {job_id, project, history?, backup?}` → `{rev: int, updated_at: str}`. Rev goes up by one per save. `NOT_FOUND` when the job does not exist; `BAD_ARGS` when `project.v != 1`, `project.jobId != job_id`, or project + history pass 900 000 bytes (the earlier "anything else is BAD_ARGS" was wrong for an unknown job: engine, mock and docs/02 all say `NOT_FOUND`). A line over 1 MiB is refused by the protocol with `LINE_TOO_LONG`, answered with the request's id; the app checks first and never sends one.
- Table `projects` (migration 0003): one row per job, `project_json`, `history_json`, `rev`, `updated_at`. Table `project_backups` (migration 0004): the rows a `backup: true` save replaced.
- **The app autosaves** 600 ms after the last change, flushes when the editor closes, and shows `Saved` / `Saving…` / `Not saved, Retry`. The last 50 undo steps are saved too, fewer when the whole line, project included, would pass 600 KB (a project bigger than that saves with no history, never fails for it), so undo survives a restart.
- **Nothing is lost silently:** switching scans while a change is not saved keeps that project in memory; it is saved by the next save that gets through, and opening the scan again shows it (still `Not saved` until then). A saved project the app cannot read is rebuilt from the kept clips, the screen says so, and the first save asks the engine to keep the old row as a backup.

### 7.5 Screen behaviour (same layout and colours as T1)
- **Timeline:** click / drag the ruler or the orange handle to move the playhead; drag a block to move it (3 px before a drag starts; `Esc` cancels); drag its edges to trim (a clip's end tab trims that clip, even over the next one); Ctrl/Shift-click adds to the selection; drag on empty lane space draws a selection box; right-click opens Split / Copy / Duplicate / Detach sound / Delete. A focused block that is deleted hands the keyboard focus to the next block on its track, else the one before it; with none left there, to a block on another track; with none at all, to the timeline. Snap (magnet, `N`) pulls to the playhead, frame 0 and every block edge within 8 px and draws a thin line. Ctrl+wheel zooms around the mouse, wheel scrolls; a drag held near the lanes' edge scrolls them. The zoom pill has −, slider, +, Fit. The timeline always runs left to right, Arabic too.
- **Preview:** plays the timeline (two video elements, the next one preloaded), the play pill shows `mm:ss / mm:ss` and its bar scrubs; ⏮ ⏭ jump to the previous / next cut; `16 : 9 ▾` switches to 9 : 16 (centre crop preview); 16 : 9 is shown whole, fitted inside the panel (T1 filled the panel and cut a few pixels off the sides, where text could then be placed out of sight); Fullscreen works; the volume pill is the preview volume. A text's box hugs its words (padding 0.1em 0.3em, since the export draws only the words, not T1's glass box), and new text is centred, like its default spot. Crop and Adjust say "comes in T4". The browser demo has no video: it shows each clip's picture and runs the clock. The 16 : 9 picture has T1's rounded corners.
  - **Pills over a text** (a pill covers a text when they overlap 8 px or more both ways, or, for a selected text, when it lies over 4 px or more of one of its corner handles): a covering pill shows at once while the pointer is over the preview and fades out when it leaves (the preview's rounded corners count as outside past their curve), so every word can be read. A key focus or its open aspect menu always shows it; while playing it fades once the pointer rests 2 s off the pills. A shown pill is above every text and takes the clicks; a faded one lets them through.
  - With a text selected, the pills over it fade when the pointer goes onto the text off them, and stay faded while it stays within the text's reach: 6 px around the text (so its handles), in a pill or not. A press anywhere in that reach takes the text (moves it, or resizes it on a handle), never a control or the picture, and never deselects it, even beside the frame. Past the reach the pills come back. A control under or right next to a selected text is reached by going into its pill from further away (the pill then keeps the mouse), or after deselecting. A selected text that any pill overlaps and that has no free spot of 20 × 12 px outside the pills (a one-line caption seen only through the narrow slot between the play and tools pills, a short caption under a pill, or a small caption only 6 px under one) gets a small move grip just above the pills, at the free spot nearest the text inside the frame (a caption under the tall volume pill gets it over the low tools pill beside it); the grip and everything between it and the text count as the text, and every pill over any of the text or its grip fades with it. A grip never moves or vanishes under a resting mouse: after a grip drag it stays under the pointer (also when the frame's edge stopped the text, even over a pill beside it, which then stays faded) until the pointer leaves the text. The pills' words cannot be selected or dragged, and a press-drag that starts on the picture selects no page text (words being typed into a text still select and drag as usual); a drag let go outside the preview leaves the pills faded. A press the browser gives the preview (even a fraction of a pixel past its edge) counts as on the preview.
- **Media panel:** the scan's clips (kept first, then the rest), each with picture, name and length; `+` adds it at the end of MEDIA 1, or drag it onto a track. Sound tab: each clip's game sound (drag to an audio track). Image tab and Import: "comes in T5". The other rail icons open a card that says which phase brings them; Text opens "Add text".
- **Inspector:** nothing selected → Project (aspect, frame rate, length, clip count); a clip → Clip setting (name, start / end, source in / out, speed, volume, mute, Detach sound); a sound → volume, mute; a text → Text setting (the T1 card, now live, plus the words themselves); several → count + Delete / Duplicate. Cards taller than the panel (Text setting in a window under 900 px high, measured) fade at the cut edge, with a chevron under the fade that scrolls on. A field reached with Tab scrolls clear of the fades. While the pointer is on the inspector (or the timeline), the pills over a text are faded, so its words on the preview can be read while they are changed.
- **Top bar:** Undo / Redo (greyed when empty), Open + the `Projects / <recording> ▾` menu (switch scan, Start over), Duplicate, save status, Auto Montage ("comes in T6"), Settings, Export (Export each kept clip now; the montage export comes in T6).
- **Keys** (by key position, so the Arabic keyboard works the same): Space play / pause · ← → one frame · Shift+← → one second · Home / End · ↑ ↓ previous / next cut · S or Ctrl+B split · Delete / Backspace delete (ripple on MEDIA 1) · Shift+Delete close the gap · Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y · Ctrl+C / X / V / D · Ctrl+A · Esc · N snap · = / − zoom · Shift+Z fit · T add text. Keys do nothing while typing in a field; on a focused text box the arrows move the text (Shift: ten steps).
- **States:** loading (skeleton; on the preview, a clip whose proxy is still being made shows its own picture, dimmed after 0.12 s, with "Loading the clip…" fading in after 0.7 s, so a clip already made never blinks; never another clip's video. A click asks for its clip at once, a scrub only for the clip it rests on for 0.3 s; the clip under the playhead is made first, the next one only once it is ready, and a clip the playhead has left stops being made), pills over a text (shown while the pointer is over the preview, faded while it is elsewhere or on a selected text off them, see Preview), engine error (message + Retry + code line), no kept clips (Empty: "Keep clips in Review first" + button to Review), save error (chip + toast with Retry; switching scans then asks first, and the unsaved changes stay with their scan until they save), engine stopped (the app's banner with Restart; the editor greys out and takes no input until the engine is back), saved project unreadable (rebuilt from the kept clips, the old row kept as a backup, and a note says so).

### 7.6 Proof for Sam
Unit tests for every operation, the history, snapping, the project builder and the engine commands; the demo link updated; screenshots EN + AR of the editor with real VOD #1 clips (selection, trim, split, 9 : 16, text on the preview).

## T3–T6 design (Sam: "ALL PHASES", 2026-12-05)

**Status:** final design, 2026-12-05, after Sam's **ALL PHASES** (T3 → T6 are built without stops, then T7) and a 62-item critique (feasibility + Sam's lens), every item answered. §8 is the T3 contract, §9 the T4–T6 architecture, §10 the build plan. The "Sam sees" step of each phase (§10) replaces the stop-and-wait of §5.

**One idea runs through all of it:** one pure TypeScript function turns the project into a **render plan**. The live preview (WebGL) and the export (FFmpeg) both read that plan and nothing else. Every transition and effect is written twice to the same maths, and a measured test (PSNR, frame codes) proves the two match.

**Measurements behind this design** (host ffmpeg 6.1.1, 4 cores; behaviour only, the shipped build is LGPL n8.1.3):
- xfade `custom` expressions are far too slow (hash dissolve 0.9 s per 1080p frame, sampled zoom-out 3.5 s, 7-tap whip 13.7 s; native `fade` 15 frames in 0.16 s). **Rule: no `custom`; every preset is a native xfade or a chain of fast native filters.**
- `setpts=(PTS−STARTPTS)/speed, fps=round=down` picks the wrong source frames at every speed ≠ 1 and at a fractional `srcIn` (speed 2: 102, 103, 105 … instead of 100, 102, 104 …). **Frame-index timestamps fix it** (§8.8): 0 frames off at speeds 0.25 / 0.5 / 1 / 1.5 / 2 / 4, `srcIn` 100.0 and 100.6 frames, 30/1 and 30000/1001 sources.
- `concat` gives a 1-frame part zero duration (output pts 4, 5, 5, 6): **`setpts=N` after concat** restores 0, 1, 2 … .
- `avgblur sizeX=r` also blurs vertically (sizeY 0 = "same as sizeX"); `sizeY=1` is the smallest vertical radius (3 rows).
- An RGBA picture overlaid on video converts with BT.601 by default (red sprite → YUV 101, 95, 206); `scale=in_range=pc:out_range=tv:out_color_matrix=bt709` gives the BT.709 values 88, 103, 206.
- The ffconcat image list rounds durations to 1/25 s by default; `option framerate <rate>` per entry makes it frame-exact (15 / 6 / 9 frames as asked).
- `sendcmd` at time (k − 0.5)/rate changes a filter exactly on frame k (`avgblur sizeX`, `overlay x`).
- A full-frame transparent 1920×1080 PNG with one 96 px Cairo Black line is 21.7 KB.
- Chromium colour-manages tagged PNGs on WebGL upload (13 levels off) unless `UNPACK_COLORSPACE_CONVERSION_WEBGL = NONE` (0 off); its video YUV → RGB is exact on greys but up to 10 levels off on saturated colours (critic's probe, Chromium 158).

---

## 8. T3 spec: transitions, text animations, inspector, test export

### 8.1 Scope
**In T3:**
- **27 transition kinds in 17 tiles** (§8.5): drop one on a cut between two MEDIA 1 clips, stretch it to change its length. **Fade in from black / Fade out to black** are their own two tiles.
- **12 text animations in 9 tiles**, In and Out, EN and AR (§8.6). Word by word takes its timing from the caption words when there are any, else even spacing.
- **Word-by-word captions:** turns a clip's caption words into kinetic texts styled by the game profile's caption preset.
- **Inspector:** Transition card; Text setting gets two tabs, **Style | Animation**. **Rail panes:** Transitions and Text, with previews.
- **Render plan (§8.3)**, **WebGL preview (§8.4)**, **engine timeline export (§8.8)**: the montage of the current timeline in both formats (up to about 16 clips with transitions until T6).

**Comes later (honest "comes in Tn" labels stay):** T4 keyframes, zoom punch, speed ramps, effects, stickers, looks, crop, 9:16 blurred background · T5 music, own-file import, volume line, ducking, SFX, sound fades · T6 Auto Montage and long-montage export (T3 refuses more than 48 video inputs).

### 8.2 Model changes (project v2)
**New fields** (`app/src/editor/model/types.ts`):
- `PROJECT_VERSION = 2`.
- `Project.rate: {num, den}`: the recording's exact frame rate (30/1 for VOD #1; 30000/1001 for a 29.97 recording). **One timeline frame = one source frame at speed 1.** `p.fps` stays the rounded integer for labels, the ruler and the bitrate table. VFR recordings (`is_vfr`) get `{round(avg), 1}` (docs/02: "VFR → CFR at the rounded average").
  - `srcRate(p) = num / den` replaces `p.fps` in every source-time conversion (`srcLenOf`, `mediaDur`, `fitSource`, `trimLimits`, split, `setSpeed`, `frame.ts` srcTime, `deck.ts`). For 30/1 every number is unchanged, so T2's tests keep their values.
- `Project.transitions: Transition[]`, `Transition = {id: "x<n>", a: itemId, kind, dur, manual?: true}`.
  - **A transition belongs to its outgoing clip `a`** and sits on a's end cut, whatever clip comes next (MEDIA 1 is packed, so the next clip always touches).
  - `dur` in frames. `manual` is set when Sam sets the length by hand (stretch, field, `[ ]`).
- `Project.fadeIn: number | null`, `Project.fadeOut: number | null` (frames): **positional** edge fades from / to black. They always apply to whatever is first / last on MEDIA 1, so no edit can strand them.
- `TextItem.animIn / animOut: {kind, dur} | null`, `TextItem.wordAt: number[] | null` (frame offsets from the item start, one per space-separated word).
- `TextItem.at916: {x, y, size} | null`: the 9:16 placement. Null = derived: same x, y; `size × K916`, `K916 = 0.75` (catalog). Reason: the profile's approved caption sizes are 3.75 % of 1920 (9:16) and 5.0 % of 1080 (16:9), a 1.33× ratio, while T2 scales by frame height (1.78×); 1.33 / 1.78 = 0.75.
  - Any drag, resize or size edit while the preview shows 9:16 writes `at916` (created from the derived values on first edit); in 16:9 it writes x, y, size as in T2.
- `Ctx.vod = {w, h, rateNum, rateDen, duration, isVfr}`, `Ctx.words?: Record<clipId, Word[]>`, `Ctx.captionPreset?` (both from the new `clip.words`).
- Kinds, defaults and filter lists live in one data file, `engine/clipforge_engine/data/catalog.json`: the engine reads it with `importlib.resources`, the app imports the same file (vite `fs.allow`, no fetch).

**Transition window (centred on the cut):**
- `pre = floor(dur / 2)`, `post = dur − pre`, window `[cut − pre, cut + post)`. In it **b** shows `pre` frames from before its `srcIn` (head handle) and **a** shows `post` frames after its end (tail handle). MEDIA 1 stays packed; **the timeline length never changes**.
- Handles come from the proxy pad (±10 s): `headRoom(b) = floor((b.srcIn − src.min) × srcRate / speed + 1e−3)`, `tailRoom(a) = floor((src.max − srcEnd(a)) × srcRate / speed + 1e−3)`, `maxDur(X, Y) = X ≤ Y ? 2X : 2Y + 1` (X limits post, Y limits pre).
- Edge fades: effective `in = min(fadeIn, first.dur)`, `out = min(fadeOut, last.dur − in if one item)`; an effective value under the minimum is inert (kept, not drawn). They need no handles and **take priority**: the first / last cut's transition is clamped to the body left after them.

**Invariants** (`testkit.problems()`):
1. `a` is a media item on MEDIA 1 that is not the last one.
2. At most one transition per `a` (= per cut).
3. `minFrames ≤ dur ≤ maxFrames(kind)`. Min `max(2, round(0.1 s × srcRate))` = 3 at 30 fps (below 0.1 s frame k = 0 is pure A, so it reads as a glitch). Max 3 s (90 frames); Zoom out 1 s (its export buffers the chunk, §8.5). The same bounds hold for `fadeIn` / `fadeOut`.
4. `post ≤ min(tailRoom(a), b.dur − pre of b's own transition − fadeOut if b is last)` and `pre ≤ min(headRoom(b), a.dur − post of a's incoming transition − fadeIn if a is first)`. When two cuts compete for one short clip, the earlier cut wins. Flash skips the handle terms.
5. Text: `animIn.dur + animOut.dur ≤ item.dur`, each ≥ 2 frames. `wordAt` is null, or **non-decreasing integers in `[0, dur − 1]`**, exactly one per word (words already shown share frame 0).
6. Ids match `^[itx](\d+)$`, all from the one `nextId` counter.

**Operations** (pure, in `model/transitions.ts`, `model/captions.ts`, `model/ops.ts`; each returns the same object when it cannot apply, plus a `why` for the UI):
- `addTransition(p, ctx, a, kind, dur?) → {project, id} | {project, why: "short" | "noRoom" | "locked", fits?: frames}`: catalog default, clamped. On a cut that has one: swap the kind; keep `dur` only if `manual`, else the new kind's default (clamped).
- `setTransition(p, ctx, id, {kind?, dur?})` (dur sets `manual`), `removeTransitions(p, ids)`, `useOnEveryCut(p, ctx, id)` (copies kind + dur, clamped per cut; a cut under the minimum is skipped and counted).
- `setEdgeFade(p, "in" | "out", frames | null)`.
- `transitionLimits(p, ctx, cutOrId, kind) → {min, max}`; `cutNear(p, frame) → {a, frame} | null` (nearest at any distance); `cutAtPointer(p, x, pxPerFrame, 24 px)` for drops.
- `setTextAnim(p, id, "in" | "out", {kind, dur} | null)`.
- `captionsToText(p, ctx, mediaIds) → {project, ids}`: **always into a new visible TEXT track named Captions** (or an empty one), never shifting a phrase in time. Phrase rule, style and position come from the profile's caption preset (`words_per_line` 1–3, new text after a 0.6 s gap, held 0.4 s after the last word, at least 1.0 s; white with a black border; EN upper-cased; current word `#FFD60A`; y 0.85 in 16:9 and `at916.y` from `caption_y["916_A"]`, 0.25 for Helldivers 2). Face: Inter 800 for EN (nearest app face to the profile's Montserrat ExtraBold), Cairo 900 for AR. `wordAt` = word start times through each item's `srcIn` and speed.
- `settle(p, ctx)`: one pass that restores invariants 1–5. It **re-homes** each transition to its `a`'s current end cut, drops one whose `a` is gone or last or whose cut is taken, clamps `dur`, drops one that cannot reach its minimum, clamps animation lengths (Out shrinks first), clamps `wordAt` into `[0, dur − 1]` (resets it to null only when the word count changed), and returns `{project, dropped: id[]}`.
  - **Where settle runs:** after every op in `state.apply`, on load inside `validate`, **on every ctx refresh** (`load(refresh)` replaces the proxy windows), and on undo / redo restore. The last three add no undo step.
  - The prototype covered cut transitions only. Before the "0 problems" claim, the fuzz adds text ops (trim, split, In / Out, `wordAt`), edge fades, reorder of the first / last clip, delete of the first / last clip, and a ctx refresh that narrows a proxy window: **9,000 random ops, 0 problems, settle twice = same object.**

**What edits do:**
- Split of `a`: the transition moves to the right-hand part (the part whose end is the cut).
- Trim or speed change: the transition stays and shortens to the new room.
- Reorder / insert / delete: each transition follows its `a` to a's new end cut, clamped. Duplicate: the copy lands right after `a`, so a→b becomes copy→b.
- **Every drop** (by an op or by settle) shows one toast, "{n} transitions removed: those clips no longer touch", with **Undo for 5 s** (docs/03 principle 4).
- Text split: the left part keeps In and loses Out, the right keeps Out and loses In. **Word by word is a reveal, not an entry**, so both parts keep it: left `wordAt` clamped to `[0, leftDur − 1]`, right `wordAt − cut` clamped at 0. A start trim by d gives `wordAt − d` clamped; an end trim clamps to `dur − 1`.

**Undo:** whole-project snapshots. New coalesce keys `trans:<id>:dur`, `fade:in`, `fade:out`, `anim:<id>:in`, `anim:<id>:out`. A stretch applies once, on release. The clipboard carries items only.

**Saving and migration:**
- `upgradeProject(raw, ctx)` runs before `validate`; `readHistory` passes every saved step through it. `1 → 2 = {...raw, v: 2, transitions: [], fadeIn: null, fadeOut: null, rate}` with `rate` from `ctx.vod` when `round(num / den) === raw.fps`, else `{raw.fps, 1}`.
- A `v` above `PROJECT_VERSION` returns null → the existing PERSIST-3 path (rebuild + backup row + "rebuilt" note). An unknown kind resets only that field.
- Engine `project_save` accepts an int `v` with `1 ≤ v ≤ PROJECT_VERSION`. A contract test reads `PROJECT_VERSION\s*=\s*(\d+)` from `types.ts` (it is written `= 1 as const`).
- Update with it: `build.test.ts:76` (`v: 1` literal), `test_projects.py` (lines 120, 254: N + 1), `mockTransport.ts:739`, docs/02 line 500, docs/05 §7.4.
- A frozen T2 project + history fixture (`model/fixtures/project_v1.json`) must open with identical items.
- **One bump per phase:** v2 (T3) … v5 (T6), so an older build never silently strips fields it does not know.

**New engine command:** `clip.words {clip_id} → {words: [{i, t0_s, t1_s, text}], captions: <the job profile's caption preset + caption_y>}`. VOD seconds; `user_text` wins; hidden words are left out. VOD #1 has 0 words in its final spans, so the demo fixture adds EN + AR words to two demo clips.

**Store contract for D and E** (A ships these in `state.ts` first, as stubs with tests, then real): `addTransition(a, kind)`, `swapTransitionKind(id, kind)`, `setTransitionDur(id, frames, coalesceKey)`, `removeTransitions(ids)`, `useOnEveryCut(id)`, `setEdgeFade(side, frames | null)`, `setTextAnim(id, side, anim | null)`, `setTextPlacement(id, aspect, {x, y, size})`, `captionsToText(mediaIds)`, `lastTransitionKind`, selection of `x` ids and `edge:in` / `edge:out`, `entityById`, and a `dropped: {n, seq}` signal that D turns into the Undo toast. Selectors: `cuts(p)`, `transitionAt(cut)`, `limitsFor(id)`.

### 8.3 The render plan (one source for both renderers)
`model/plan.ts`: `renderPlan(p, ctx, out: {aspect, w, h}) → RenderPlan`. Pure, unit-tested, JSON-serialisable.

```ts
interface RenderPlan {
  v: 1;
  jobId: string; vodId: string; rev: number | null;   // rev recorded only, never checked
  rate: { num: number; den: number };                  // = p.rate: output rate = source rate
  frames: number;                                      // projectFrames
  out: { aspect: "16x9" | "9x16"; w: number; h: number };
  src: { w: number; h: number; isVfr: boolean };
  video: VSpan[];                                      // sorted, gap-free cover of [0, frames)
  overlay: OSpan[];                                    // graphics drawn by the app
  audio: ASpan[];
}
type Crop = { x: number; y: number; w: number; h: number };   // whole, even SOURCE pixels
type Layer = { item: string; clip: string; srcIn: number; speed: number; crop: Crop }; // srcIn = VOD s at span start
type VSpan =
  | { t: "black"; f0: number; f1: number }
  | { t: "clip"; f0: number; f1: number; layer: Layer }
  | { t: "trans"; f0: number; f1: number; w0: number; n: number; kind: string;
      a: Layer | "black"; b: Layer | "black"; params: Record<string, number> };
type OSpan = { item: string; f0: number; f1: number; z: number; x: number; y: number; size: number }; // per-format placement
type ASpan = { item: string; clip: string; f0: number; f1: number; srcIn: number; gain: number;
               fadeIn: number; fadeOut: number; curve: "qsin" | "cut" };
```

**Rules the plan pins (each has a unit test):**
- **Picture:** the top visible media track's item (T2). On MEDIA 1 inside a transition window the span is `trans`; a higher-track item covers it and splits the span; `k = f − w0` always counts from the window start. Edge fades are `trans` spans with `a: "black"` / `b: "black"`, kind `fade`.
- **Progress, matching xfade:** `xfadeP(k, n) = fround(1 − fround(k / n))`, k = 0 … n − 1, then pure B. Float32 matters (float64 put pixelize one step wrong at k = 9); JS gives the same bits (53 ≥ 2 × 24 + 2).
- **Source time and frame:** `srcTime(layer, f) = layer.srcIn + (f − f0) × speed × den / num`; `srcFrame = floor(srcTime × num / den + 1e−6)`. The paused preview seeks to `(srcFrame + 0.5)` frames (12 / 12 exact against 7 / 12 at k/fps). The export picks the same frame (§8.8).
- **Crop (9:16 layout A, shared with render.py):** `cw = min(even(h × 1080/1920), even(w))`, `x = clamp(even-round(crop_x × w − cw / 2))`. The plan stores **whole, even source pixels**, computed once; the preview divides by `src.w / src.h` for UV (the proxy is a scaled copy), the export uses the integers. 16:9 is the full source; a non-16:9 source is centre-cropped.
- **Overlay:** one span per visible text, `z` = track order then start, with that format's placement (16:9: x, y, size; 9:16: `at916` or derived).
- **Audio:** media sound plays only at speed 1, unmuted, volume > 0, on a visible track (T2: Sam's voice is never sped up). Under a transition a's sound runs `post` frames into its tail and b's starts `pre` frames early, equal-power over the window: `gOut = cos(q·π/2)`, `gIn = sin(q·π/2)`, `q = clamp((f − w0) / n)` (ffmpeg `qsin`). Edge fades fade the one sound; Flash cuts it at the cut. The export mixer adds a 5 ms fade at every span edge (no clicks).
- `planAt(plan, f) → {layers, trans: {kind, k, n, p, params} | null, overlay, sounds}` is what the preview calls per frame. `frame.ts` becomes a thin layer over the plan: `resolveFrame(...).picture` stays (the top layer), so T2's 13 frame tests and 23 deck tests keep their meaning; `nextPictureAt` becomes `nextLayersAt`.

### 8.4 Preview renderer
- **Stack inside `.pv-frame`, bottom to top:** poster (until GL has drawn once) · hidden `<video>` slots · `<canvas class="pv-gl">` WebGL2 · `<canvas class="pv-gfx">` 2D (texts, later stickers) · `.pv-text` DOM boxes (transparent words, handles, drag, typing) · pills. Both canvases are `pointer-events: none`, so T2's press rules are unchanged.
- **Decoders: 3 slots in T3** (2 in a transition, 1 preloading; 4 in T4 for PiP). `pickVideo` never gives two layers one slot (a split = one proxy at two times). `needs` has one entry per layer, so T2's hold-then-play-together and `SYNC_S` 0.12 s carry over (measured: drift 0.000 s, ≤ 1 frame; a preloaded slot shows its first new frame 38 ms after `play()`).
- **Proxy requests:** when the playhead is inside a transition window or within 1 s of one, request both clips (b right after a). The waiting layer shows its own poster, dimmed, under "Loading the clip…" (T2), so the transition still plays on posters.
- **CORS:** slots get `crossOrigin="anonymous"` before `src` (Tauri 2.12.7's asset protocol and the dev bridge send ACAO; without the attribute `texImage2D` throws). **On the first CORS failure the whole preview switches to T2's DOM path for the session** (hard cuts, the `noWebgl` chip): a half-GL transition cannot be drawn, because the GL canvas would cover the DOM video. Tested by serving a proxy without ACAO.
- **Uploads:** before every `texImage2D`, `UNPACK_COLORSPACE_CONVERSION_WEBGL = NONE`, `UNPACK_FLIP_Y_WEBGL = false`, `UNPACK_PREMULTIPLY_ALPHA_WEBGL = false`. **Orientation rule:** texel row 0 = picture top everywhere (uploads and every FBO pass address pixels top-down); only the final draw to the canvas flips y; the harness reads the last FBO, so it never flips.
- **Compositor (`preview/gl.ts`):**
  - Pass 1: each layer sampled from its video texture through the plan's crop (bilinear) into an FBO the size of the canvas: the twin of "crop + scale to out".
  - Pass 2: one uber-shader (`u_kind` switch, compiled once at start) runs the transition with `texelFetch` at whole pixels, in **8-bit BT.709 limited YUV** (RGB → YUV rounded; the formula; truncated like C's float → uint8; back to RGB), as xfade does on 8-bit 4:4:4. Integer wrap uses `((x % W) + W) % W` (GLSL `%` with a negative operand is undefined).
  - Pass 3 (Blur, Whip): **row prefix sums** in an RGBA32F FBO (Hillis–Steele, ⌈log₂ W⌉ passes; sums ≤ 255 × 1920 are exact in float32), then 2 fetches per pixel for any box width. A direct loop would cost up to 960 fetches per pixel at 1920 px. Whip adds avgblur's 3-row vertical pass (§8.5).
  - RGBA8 textures (not SRGB8); uploads only on a new frame (rVFC) or `seeked`; at most one draw per animation frame (dirty flag); canvas backing = frame rect × DPR, capped at the export size.
- **Exact paused frames:** draw only when every layer has `!seeking && readyState ≥ 2` for its wanted frame; until then keep the last drawn frame of the same clip, or its poster (REAL-8: never another clip's video).
- **Speed and cost:** SwiftShader: two 960×540 uploads + a mix = 10.3 ms. GPU target ≤ 6 ms per frame (inside 16.7 ms at 60 fps), measured on the RTX 3070 in T7. When `UNMASKED_RENDERER` names SwiftShader / WARP / llvmpipe, cap the canvas at 960×540 and log it.
- **Colour of the video path:** Chromium's own YUV → RGB is exact on greys but up to ~10 levels off on saturated colours. Gate (parity.cjs plays a BT.709 patch proxy and compares each cell with ffmpeg's decode): **greys ≤ 2 levels, every cell ≤ 12 levels**. T7 logs the same check on WebView2 (D3D11 decode). Above 12 levels there, the slots upload planes through WebCodecs `VideoFrame.copyTo` and convert with exact BT.709 in the shader.
- **Preview sound across a transition (T3):** per animation frame, `element.volume = clamp(gain, 0, 1)` with the plan's qsin curve; the outgoing element pauses at the window end. WebAudio gains replace this in T5, only where CORS is proven.
- **Context loss:** show the DOM path until restored, then rebuild textures. **No WebGL:** T2's DOM path, hard cuts, a quiet one-time `noWebgl` chip, text still drawn (2D canvas); tested with `--disable-webgl`.
- **Demo (no video):** layers use the clips' poster images as textures, so transitions and text animations play on the fake clock.
- **Known T2 issue made more visible:** ≈ 0.06 s picture lag after a cut (HANDOFF §7 14a) shows on both layers mid-transition; tuned on Windows in T7.

### 8.5 The 27 transitions
**LGPL key** (`smoke_bundle.FILTERS`, `test_ffmpeg_lgpl.GPL_ONLY`): **L✓** LGPL and proven in n8.1.3 · **L+** LGPL, proven by **T3's own `[win-build]`** (E's done-when, §10) · **GPL✗** forbidden.

**Every export twin is an isolated chunk:** A = exactly n frames, B = exactly n frames, each `settb=den/num, setpts=N` (pts = k), then `xfade=…:duration=n·den/num:offset=0` → exactly n frames matching the formula (an untrimmed A leaks 2 extra p = 0 frames into wipe edges; squeeze reads a NaN row). Filters: `xfade` `trim` `setpts` `settb` `concat` L+; `fps` `scale` `crop` `format` `color` L✓.

| # | id | EN | AR | Default | Export | PSNR group |
|---|---|---|---|---|---|---|
| 1 | fade | Crossfade | مزج | 0.5 s | xfade `fade` | G1 |
| 2 | fadegrays | Grey fade | تلاشٍ رمادي | 0.5 s | `fadegrays` | G1 |
| 3 | dipBlack | Dip to black | مرور بالأسود | 0.5 s | `fadeblack` | G1 |
| 4 | dipWhite | Dip to white | مرور بالأبيض | 0.5 s | `fadewhite` | G1 |
| 5 | flash | Flash | ومضة | 0.3 s | `fade` A → white over `pre`, white → B over `post` (`color=white`, Y 235 / 128) | G1 |
| 6–9 | wipeL / R / U / D | Wipe left / right / up / down | مسح لليسار / لليمين / للأعلى / للأسفل | 0.4 s | `wipeleft` … `wipedown` | G3 |
| 10 | softWipe | Soft wipe | مسح ناعم | 0.5 s | `smoothleft` | G2 |
| 11–14 | pushL / R / U / D | Push … | دفع … | 0.4 s | `slideleft` … `slidedown` | G3 |
| 15–18 | slideL / R / U / D | Slide in … | انزلاق … | 0.4 s | `coverleft` … `coverdown` | G3 |
| 19 | zoomIn | Zoom in | تكبير | 0.5 s | `zoomin` | G1 |
| 20 | zoomOut | Zoom out | تصغير | 0.5 s (max 1 s) | `reverse` both chunks → `zoomin` with A / B swapped → `reverse` (L+) | G1 |
| 21 | circleOpen | Circle open | دائرة تنفتح | 0.5 s | `circleopen` | G2 |
| 22 | circleClose | Circle close | دائرة تنغلق | 0.5 s | `circleclose` | G2 |
| 23 | clock | Clock wipe | مسح دائري | 0.5 s | `radial` | G2 |
| 24 | pixelate | Pixelate | بكسلة | 0.5 s | `pixelize` | G1 |
| 25 | blur | Blur | تمويه | 0.5 s | `hblur` | G2 |
| 26–27 | whipL / R | Whip pan left / right | انعطاف سريع لليسار / لليمين | 0.3 s | `slideleft` / `slideright` → `sendcmd` → `avgblur=sizeX=r_k:sizeY=1` (`sendcmd` L+, `avgblur` L✓) | G2 |

**Edge fades** (not kinds): Fade in from black (ظهور من الأسود) 0.5 s, Fade out to black (اختفاء إلى الأسود) 1.0 s: xfade `fade` against `color=black` (16, 128, 128).

**Why these defaults and choices:**
- 0.5 s soft is the common editor default for short clips; gameplay montages lose pace when longer. Moving kinds feel slow beyond 0.4 s. Whip and flash are fast by definition (0.3 s = 9 frames). Zoom out ≤ 1 s: `reverse` buffers 2 × 30 frames × 6.2 MB (1080p 4:4:4) = 372 MB.
- **Grey fade replaces v1's Dissolve** (`fadeslow`): to a gamer it looked the same as Crossfade; Grey fade drains the colour and brings B's back, a visibly different look with the dips' exact maths (verified: 0 levels off on host 6.1.1).
- xfade `dissolve` and `wind` are left out (float32 `sin` hash: CPU vs CPU already flips 0.35 % of pixels; the exact `custom` hash costs 0.9 s per frame).
- **Slide in gets up / down** (`coverup` / `coverdown`), so Wipe, Push and Slide all take the same 4-arrow picker (§8.7).

**Shader = formula** (Appendix A; exact or within 1 level on 8-bit 4:4:4; one reference in numpy, `xfade_ref.py`, checked against ffmpeg 6.1 here and n8.1.3 in CI). Quirks to copy: float32 p; dip backgrounds full-range (0 / 255, chroma 127); `zoomin` samples with `ceil`; `hblur` is a one-sided box `[x, x + size)`; pushL / pushU read one column / row out of bounds at k = 0 (the test skips that frame); whip `r_k = round(W × 0.045 × sin(π(k + 0.5)/n))` px, horizontal radius `min(r_k, W/2)` + vertical radius 1, with avgblur's edge counting and its float buffer between passes pinned by a numpy probe before the shader is frozen; zoomOut frame k = `zoomin(B, A)` at frame n − 1 − k.

**Length rules:** default `round(s × srcRate)`, clamped by §8.2. On VOD #1's first-open cuts the handles allow [600, 453, 105, 600, 600, 237, 600, 600, 600] frames, so the 90-frame cap binds.

### 8.6 Text and text animations
**Decision: the app draws all text, for preview and export. The engine only lays finished pictures over the video.** Reasons: words are Sam's #1 priority and this makes the export pixel-identical to what he sees (same Chromium shaping and rasteriser); Arabic is right in the export whenever it is right on screen; no TTFs or libass calibration for Nunito / Inter / Cairo 400–900 (@fontsource ships woff / woff2 only); ASS cannot express line height, justify or the border stroke; animations need no FFmpeg twin (only `overlay`, L✓). Single-clip caption exports keep their tested libass path.

**Layout** (`preview/textLayout.ts`): `layoutText(item, aspect, outW, outH) → {box, lines: [{dir, words}], words: [{text, dir, x, y, w}], centre}`.
- A hidden DOM measurer with `.pv-text`'s CSS at **export scale** (size × outH/1080, or the 9:16 size; max width 96 % of outW; padding 0.1em 0.3em). Word rects from `Range.getClientRects()`, so the browser does bidi, line breaks, justify and shaping. Canvas `measureText` equals the DOM width (538.56 px, measured).
- Computed **once per format at export size**, scaled for the preview, so the preview cannot break lines differently from the export. **Sprites are rendered per format from that format's layout.**
- Edge margin: centre clamped so the box stays `TEXT_EDGE_FRAC = 0.015 × min(outW, outH)` inside (16 px at 1080; ≈ 6 px on a 400 px preview = T2's `HANDLE_ROOM`), replacing T2's 6 screen px, which depended on the window size.
- **Fonts:** `await document.fonts.load(font, text)` **with the item's actual text** (textFonts.css splits latin / arabic by `unicode-range`, so a text-less load never fetches Cairo's Arabic subset), then `document.fonts.check(font, text)`; false → the export stops with `FONT_MISSING`. A worker (T6) builds `FontFace` objects from the same @fontsource URLs and adds them to `self.fonts` first.

**Drawing** (`preview/graphics.ts`): `drawGraphics(ctx2d, item, layout, localFrame, rate, scale)`.
- Fill, then border as a centred stroke under the fill (`paint-order` as T2), italic, letter-spacing (0 on Arabic).
- **`ctx.direction` per line from its first strong character** (the `unicode-bidi: plaintext` rule), never inherited from the UI's `dir`.
- Whole lines go through `fillText`, except: **justified lines and per-word animations draw each word at its measured rect** (the DOM already justified them), with `direction` = the word's own. Underline = a rect at baseline + 0.1 em, 0.06 em thick.
- **Blur radii (`ctx.filter`) and `shadowBlur` ignore the canvas transform**, so every radius is multiplied by `scale` by hand, in preview and export alike.
- Arabic rules (measured): never one box per letter (joining broke: 519 px against 407 px); never per-word inline flow in the DOM (it reversed word order); reveal by whole words only; no tracking tweens.
- The preview draws on `.pv-gfx` with `setTransform(canvasH / outH)` and redraws only when something animates or changes. While a text is typed or dragged, the canvas skips it and the DOM shows it at rest (T2).
- **The selection box stays at rest during In / Out animations** (a Pop at k = 0 has zero size; a slide starts off-frame). Keyframed texts (T4) follow S3's rule instead (§9.1).

**The 12 animations** (`model/textAnim.ts`, pure: `textAnimAt(item, localFrame, rate) → {opacity, dx, dy, scale, reveal, blurPx, glitch, current}`):

| id | EN | AR | In / Out | Default | What moves (q = 0 → 1; Out runs it backwards) |
|---|---|---|---|---|---|
| fade | Fade | تلاشٍ | both | 0.4 s | opacity q |
| pop | Pop | قفزة | both | 0.4 s | scale easeOutBack(q) 0 → 1 (peak ≈ 1.10), opacity over the first 40 % |
| typewriter | Typewriter | آلة كاتبة | both | 1.0 s | EN: floor(q × letters) letters from the full layout; any Arabic: floor(q × words) whole words |
| slideUp / Down / Left / Right | Slide | انزلاق | both | 0.4 s | dy ±(1 − easeOutCubic(q)) × 0.20 H or dx ± … × 0.25 W, + fade |
| bounce | Bounce | ارتداد | both | 0.6 s | dy from −0.15 H, easeOutBounce (Penner) |
| glitch | Glitch | تشويش | both | 0.4 s | 3 slice offsets + red / cyan ghosts, amplitude (1 − q) × 0.04 W, seeded by the item id, on the drawn raster (Arabic stays joined) |
| zoom | Zoom | تكبير | both | 0.4 s | scale 1.6 → 1 (easeOutCubic) + fade |
| blur | Blur | تمويه | both | 0.4 s | `blur((1 − q) × 0.08 em × scale)` + fade |
| kinetic | Word by word | كلمة بكلمة | In only | whole item | word i pops in (0.2 s) at `wordAt[i]`; the newest word takes the preset's current-word colour when set |

- Word by word with no `wordAt` spaces words evenly over `[0, max(1, dur − pop − 0.5 s))` (the full line stays readable ≥ 0.5 s).
- 0.4 s defaults: short enough to keep pace, long enough to read as motion (12 frames at 30 fps).

**Export of text:**
- **Run list computed analytically**, not by hashing frames: `changeFrames(item)` = every frame inside In / Out windows, inside each word's pop `[wordAt[i], wordAt[i] + pop)` and the glitch span; elsewhere an item is static. The union over items gives runs; one sprite per static run, one per frame inside animated windows. A unit test asserts the sprite count for a fixture timeline.
- Full-frame RGBA PNGs per format (a constant overlay size avoids re-initialising the graph); ≈ 21.7 KB per one-line frame.
- The engine turns the run list into an ffconcat file with `option framerate num/den` per entry → `fps=num/den` → `scale=in_range=pc:out_range=tv:out_color_matrix=bt709` → `format=yuva444p` → `overlay=0:0:format=yuv444:eof_action=pass` (L✓; without the matrix colours shift to BT.601). New in smoke lists: `concat` demuxer, `image2`, `png` decoder (L+).

### 8.7 Inspector, panes and timeline UI
**Transition chip:**
- Centred on its cut in a 22 px band at the bottom of the MEDIA 1 lane (`LANE_H` 62). Where a chip sits, the clip's end tab is drawn only in the top 40 px, so what Sam sees is what he presses.
- Drawn width = max(window px, 24 px); **hit area ≥ 32 px wide over the full band**. Kind icon (lucide, no emoji) at ≥ 24 px.
- Selected: **2 px white outline** (T2's selection), two 10 px stretch handles with a resize cursor. Edge fades: a half-chip at frame 0 / the end. Locked MEDIA 1: greyed, no handles, no drop.
- Right-click: Remove transition (alone in its section) · Use on every cut.
- **Keyboard:** each chip is in the Tab order right after its clip (`role="button"`, label "Crossfade 0.5 s between Skill_01 and Funny_02"). Enter shows it in the inspector. Delete / Backspace / Shift+Delete remove it (no ripple) and focus moves to the clip after the cut. **Plain X** adds the last-used transition (default Crossfade) at the nearest cut and selects it.

**Drag, drop and stretch:**
- While a tile is dragged: every MEDIA 1 cut shows a marker; the cut within 24 px of the pointer glows; a ghost chip at the default length shows there; with no cut in reach, "Drop on a cut" follows the pointer.
- Fade in / out tiles target frame 0 / the end. Any other kind dropped within reach of frame 0 or the end becomes that edge fade, with a toast saying so.
- **After an add or swap** (drop, click, X): the chip is selected, the preview plays `[w0 − 0.5 s, w1 + 0.5 s]` once and stops (any key or click stops it sooner). Not after Use on every cut.
- **A refused add** shows a toast that says why and what fits: "These clips are too short for 0.5 s here; up to 0.1 s fits", or "No room for a transition here".
- **Stretch:** relative to the press, `dur = clamp(dur0 + 2·Δx / s)` with `s = max(pxPerFrame, 4)` px per frame (at fit zoom 1 px was 15 frames), snapped to 0.1 s (Shift: single frames). The drawn handle stays under the pointer the whole drag (clamped at the limits), a live "0.6 s" label sits above the chip, the preview scrubs to the window's middle, Esc cancels (T2). Applies once on release.

**Transitions pane** (rail → Transitions; the `SOON` entry goes):
- **Reuses `.ed-tiles` / `.ed-tile`** (2 columns ≈ 104 px at 1280×800, 80 px pictures, like Media). Names 12 px EN / 13 px AR, up to 2 lines, no ellipsis.
- **17 tiles, most-used first:** *Soft:* Crossfade · Dip to black · Fade in from black · Fade out to black · Dip to white · Grey fade. *Fast:* Whip pan · Zoom · Flash. *Moves:* Wipe · Push · Slide in · Soft wipe. *Shapes:* Circle · Clock wipe · Pixelate · Blur. Directional families carry their default direction (← for Wipe / Push / Slide / Whip, In for Zoom, Open for Circle); the card's picker changes it. All 27 kinds stay in the catalog.
- Tile pictures: a still at p = 0.5 on **the posters of the two clips around the selected or nearest cut** (code-drawn pictures when there are none, e.g. no clips), rendered at tile size × DPR through one shared WebGL context, redrawn when that cut changes.
- **Motion exception (written into docs/03 §0):** a tile loops only while hovered or focused, at most 3 loops (0.35 s A, the transition, then B), and stops when the pointer leaves. `prefers-reduced-motion` → the still only.
- **Click / Enter target:** a selected transition → swap its kind; one selected MEDIA 1 clip → its end cut (its start cut if it is the last clip); otherwise the cut nearest the playhead at any distance. The hint text says exactly this.
- States: loading (grey tiles until drawn, ≤ 1 s) · no WebGL (names only + `noWebgl`) · locked MEDIA 1 (tiles disabled + `locked`) · no cuts (`noCuts`).

**Text pane** (rail → Text; the "comes in T3" line goes):
- Add text (T2) · **Word-by-word captions** · 9 animation tiles (Fade, Pop, Typewriter, Slide, Bounce, Glitch, Zoom, Blur, Word by word).
- Each tile shows a **characteristic still at rest** (Pop at its peak, Typewriter half typed, Glitch with its ghosts, Slide part-way in) drawn by the real `drawGraphics`; it animates on hover / focus under the same 3-loop rule.
- Click → In animation on the selected text (opens its Animation tab), or a new text that has it. The tile of the selected text's current In animation is marked.
- Grey tile skeletons until `document.fonts.load` resolves. Captions empty state: `editor.text.noWords` (says why).

**Inspector → Transition card:** Type (select, grouped) · Direction picker (4 arrows, or 2 / In-Out / Open-Close; 44 px, `dir="ltr"`) · Length (seconds, frames in the tooltip; limited by `transitionLimits`; hint names the `[ ]` keys) · **Use on every cut** · **Remove transition** alone in the last row. On an edge half-chip: Length and Remove only. Locked → disabled fieldset.

**Inspector → Text setting:** a two-tab switch (44 px) at the top, **Style | Animation**. Animation tab: In (None + 12, direction for Slide) + Length; Out (None + 11) + Length; with Word by word, the line `wordsSynced` or `wordsEven`. Lengths limited by invariant 5. Clicking a text tile opens this tab.

**Keys** (by code, never Alt): Delete / Backspace / Shift+Delete on a chip as above · `[` / `]` shorten / lengthen the selected transition by 0.1 s (Shift: 0.5 s) · X adds the last-used one · Ctrl+C ignores transitions · Esc deselects. `entityById` replaces `itemById` in commit / restore / select.

**Strings:** Appendix B (EN + AR, one glossary). Retire `editor.soon.transitions`, `editor.text.soon`. RTL panels as T1; the timeline still runs left → right.

### 8.8 Engine timeline export
**Protocol** (replies at once; work on the heavy lane, one item at a time):
- `export.stage {job_id}` → `{stage_id}` (`<data>/cache/stage/<stage_id>/`).
- `export.put {stage_id, name, data, part?, parts?}` → `{bytes}`: `name` `^[a-z0-9_.-]{1,64}\.(png|json)$`, `data` base64 ≤ 700,000 chars (a line stays under 1 MiB), large JSON in numbered parts, stage ≤ 2 GB.
- `export.timeline {stage_id, job_id, rev, formats, out_dir}` → `{batch_id, queue_position}`. The stage holds `plan_16x9.json`, `gfx_16x9.json` + PNGs, the same for 9:16.
- `export.stage.drop {stage_id}`; `export.timeline.cancel {batch_id}`.
- **Own events**, so T2's per-clip path (`engineSync.ts` keys rows by `clip_id`) is untouched: `export.timeline.progress {batch_id, format, stage: "audio"|"video"|"qc", files_done, files_total, file_pct, overall_pct}` (≤ every 0.5 s) · `export.timeline.file {…, path, frames, duration_s, lufs, true_peak_db, qc_pass, encoder, size_bytes, error}` · `export.timeline.done` · `export.timeline.failed {code}`. Heartbeat `{batch_id, stage: "export"}`.
- **Snapshot:** the app builds the plans and the audio plan once at Start; the export renders that snapshot. Later edits do not touch a running export; `rev` is recorded, never checked (no STALE error).

**Checks:** `NOT_FOUND` · `BAD_ARGS {arg}` · `PLAN_INVALID {path, why}` (schema, gap-free spans, kinds in the catalog, the job's own clips, source times inside the VOD) · `TIMELINE_TOO_LONG {inputs, max: 48}` (T3 only: one ffmpeg run opens every decoder; 16 clips with a transition on every cut = 16 + 2 × 15 = 46) · `DISK_FULL` · `FONT_MISSING` (app side). Stages are deleted when the batch ends, after 6 h unused, and at engine start.

**Work per batch:**
1. **Audio once (both formats share it), `mixer.py`:**
   - Tracks and gains from `render.audio_plan(ctx)` (T2's real export mix: mic 0 dB + game −3 dB, or the one track).
   - Each audio span, per track: decode **stereo** at 44,100 Hz from `t0 = max(0, srcTime − 0.25)` (written `%.6f`), slice in numpy at `round((srcTime − t0) × 44100)`, apply the track gain, sum (= `amix normalize=0`). Not `media.decode_audio` (mono, ms-rounded, "not for whole-VOD use").
   - Span gains, crossfades and 5 ms edge fades in numpy; frame f sits at `round(f × den / num × 44100)` samples. Speed ≠ 1 spans are silent (T2 rule).
   - Then render.py's measured loudness loop on that file only: gain → `aresample` 176,400 → `alimiter` −2 dBFS → `aresample` 44,100 → AAC 192 k → measure; ≤ 4 passes; −14 ± 0.5 LUFS, TP ≤ −1 dBTP → `audio.m4a`. The AAC priming (1,024 samples) stays in the MP4 edit list when the audio is stream-copied into each format.
2. **Video per format, one ffmpeg run:**
   - One input per part (clip body, a's tail, b's head): `-ss (startFrame − 0.5) × den / num` (accurate seek lands on `startFrame = srcFrame(f0)`), `-threads 2`.
   - **Frame pick by frame index** (FEAS-01, probed): `format=yuv444p` → `crop` (the plan's integers, `exact=1`) → `scale=out:flags=lanczos` (+ `unsharp` when upscaling, as render.py) → `setsar=1` → `settb=den/num` → `setpts='max(0, ceil((N + startFrame − s0) / speed − 1e−6))'` (s0 = `srcIn × num/den`; output rate = source rate, so the speed term is `speed`) → `fps=num/den:round=down` → `trim=end_frame=<frames>`. Each slot then keeps the largest source frame n with `k_first(n) ≤ k`, which is exactly `srcFrame(k)`, and OBS's ms-rounded timestamps cannot move it.
   - **CFR check per part:** `ffprobe -count_packets -read_intervals` over the part must give `(last − first pts) × rate + 1` packets. A part that fails (or any part of an `isVfr` recording) uses the timestamp chain (`setpts=(PTS−STARTPTS)/speed, fps=round=near`), and the report says "timestamps used for n parts".
   - `trans` spans run their §8.5 chunk; `black` spans are `color=black`.
   - `concat=n=K:v=1:a=0` → **`settb=den/num, setpts=N`** (a 1-frame part would otherwise share a pts and put the text one frame late from then on) → overlay (§8.6) → `format=yuv420p` once (4:4:4 until here, so the xfades keep chroma) → encoder args from `encoders.choose` (NVENC → AMF → QSV → MF; libx264 only on dev / CI; H.264 High, BT.709 tags, 8 Mbps at 1080 and ≤ 30 fps) → `-r num/den -frames:v <frames>` → `-i audio.m4a -c:a copy` → `+faststart` → `<name>.part` → rename.
   - The graph goes through a script file: `-/filter_complex <file>` on ffmpeg ≥ 7, `-filter_complex_script <file>` on 6.x (avoids the 32,767-char Windows command line).
3. **QC per file:** frames exact, I = −14 ± 1 LU, TP ≤ −1 dBTP, a full decode with no errors. Results in `timeline_exports.qc_json`; a failure sets `QC_FAILED` and is shown with its next step, never hidden.

**Streaming runner (`procs.py`):** `CancelToken.stream(args, on_progress)`: stdin PIPE, stdout = `-progress pipe:1 -stats_period 0.5` read line by line (`frame=`), **stderr drained on its own thread into a 64 KB ring** (kept for the error text). An undrained stderr deadlocks once it fills the ~64 KB pipe. Cancel: write `q`, kill after 1.5 s, delete the `.part`, drop the stage, mark the row `cancelled` (< 2 s in all). Test: a graph that floods stderr runs to the end; cancel mid-run takes < 2 s.

**Storage and naming:**
- `{Game}_Montage_{mm-ss}_{16x9|9x16}.mp4` (Game = profile title without spaces, docs/02; mm-ss = length) in `out_dir` (the export-folder setting); `_v2`, `_v3`, never an overwrite.
- Migration `0005_timeline_exports.sql`: `(id, job_id REFERENCES jobs(id) ON DELETE CASCADE, rev, batch_id, format, path, encoder, status, frames, lufs, true_peak_db, size_bytes, qc_json, error_code, created_at, updated_at)` (`exports.clip_id` is NOT NULL). Foreign keys are on, so removing a VOD removes its montage rows.
- In `core.py` timeline batches live in **their own dict** (`_timeline_exports`), so `remove_vod`'s `b["clip_ids"]` loop never meets one. `remove_vod` raises `BUSY {what: "vod", why: "export"}` while one of its jobs has a montage export queued or running (T2's rule for clip exports). At start, rows still `running` become `failed` / `INTERRUPTED`.

**App side** (`editor/export/`):
- The Export menu's disabled "Export the montage: comes in T6" line becomes **Export the montage** (one line, no "(test)").
- It opens a small sheet: a checkbox per format, **each with a still of the current frame in that aspect** (texts at that format's size and place), the folder, the limit note ("Up to about 16 clips with transitions until T6"), "Blurred background for 9:16 comes in T4", and **Start**.
- Flow: flush the save → snapshot `renderPlan` per format → render sprites ("Preparing the text… 42 %") → stage → put (sequential, back-pressured) → `export.timeline`.
- **Progress is a persistent chip on the Export button** ("Exporting 42 %"); clicking it reopens the card with Cancel. Done: "Show in folder".
- The demo's mock transport fakes stage / put / timeline with progress; its done card says "Demo: no file is made. The Windows app saves the real file."
- `tools/dev_bridge.py` unmasks frames with `int.from_bytes` XOR per block (it loops per byte today, so a 700 KB put crawls in dev and e2e).

### 8.9 Proof
**Unit tests:**
- Every new op; settle (the extended 9,000-op fuzz, 0 problems, idempotent); the v1 fixture; the history upgrade; the refresh test (load → shrink a proxy window → refresh → `problems()` empty).
- `renderPlan`: gap-free cover; picture rules; a window split by MEDIA 2; `xfadeP` bit-exact against a float32 table; `srcFrame` at 30/1 and 30000/1001; crop integers equal render.py's for 1280×720 and 1920×1080; audio gains; per-format text placement.
- `textAnimAt` (12 × In / Out at k = 0, 1, mid, last; Arabic → words mode); `captionsToText` (new Captions track, no shift, preset style); the run-list sprite count.
- Engine: plan validation; graph strings; mixer gains against `planAt` at 10 sample points (±0.05 dB); **a one-clip montage matches T2's single-clip export** (2 channels, LUFS ±0.5 LU, audio lag 0 ± 1 ms by cross-correlation, identical frame codes); staging limits; version range; catalog through `importlib.resources`; `remove_vod` with a queued montage (BUSY, no KeyError) and after it (rows gone).

**Frame-pick test** (real graph builder, burned-in frame codes in ≥ 16 px cells so they survive the 540p proxy): every exported frame's code = `srcFrame(k)` at speeds 0.25, 0.5, 1, 1.5, 2, 4, with `srcIn` on a frame and at 100.6 frames, at 30/1 and 30000/1001, on both sides of every transition, **with a 1-frame body and a 1-frame part beside a transition**. The paused preview (readPixels) shows the same code. 0 frames off.

**A/V sync:** a flash + beep fixture through the montage: offset ≤ 10 ms in both files.

**PSNR parity** (`tools/parity/` + `app/scripts/parity.cjs`; Playwright from the machine as `shots.cjs` does, pinned in the CI job only, never shipped):
- Sources: two RGB-generated patterns (`testsrc2`, `smptehdbars` + moving noise), converted once to yuv444p BT.709 limited; saved as raw .yuv (export side) and **untagged PNG / raw rgb24** (preview side), so neither side colour-manages. A one-cell check proves a known pixel round-trips at 0 difference.
- Export side: E's real chunk graph builder → rawvideo yuv444p → RGB BT.709 (no H.264: codec loss is not maths). Preview side: headless Chromium runs the real `gl.ts`; readPixels of the last FBO.
- Frames: all n = 15 frames of all 27 kinds plus the frame before and after the window, at 640×360; fade, wipeL, circleOpen, pixelate, whipL, blur also at 1920×1080 (int boundaries and box widths scale with W, H).
- Thresholds (minimum PSNR of any frame, RGB):

  | Group | Threshold | Reason |
  |---|---|---|
  | **G1** exact maths | **45 dB** | ±1 level everywhere = 48.1 dB; 3 dB left for the RGB ↔ YUV round trip. |
  | **G2** GPU transcendentals, smoothstep bands, box sums | **42 dB** | Not correctly rounded on GPUs (GLSL division allows 2.5 ULP), so ±1–2 levels. |
  | **G3** hard edges | **40 dB** | One column off at 640 px with a 120-level step ≈ 35 dB, so 40 means every edge lands on the same pixel. |
  | Text overlay (one sprite, both sides), at 2 canvas sizes | **42 dB** | Alpha blend in YUV vs RGB, rounding only; the second size proves blur / shadow radii scale. |

  pushL / pushU skip k = 0.
- **Cost:** Blur and Whip at 1080p must run ≤ 2× the Crossfade's time in the same SwiftShader run, and the pass count is asserted (≤ ⌈log₂ W⌉ + 2). The absolute ≤ 6 ms budget is measured on the RTX 3070 (T7): SwiftShader timings are too noisy to gate on.
- **Video path:** the patch-proxy check of §8.4 (greys ≤ 2, cells ≤ 12 levels).
- **End to end:** a synthetic 1920×1080 source through the real encoder at 8 Mbps against the preview function on source frames: mean ≥ 32 dB, worst frame ≥ 30 dB (H.264 at 8 Mbps ≈ 33–40 dB; a wrong frame, crop or matrix lands ≈ 20–25 dB). On VOD #1 the number is reported, not gated.
- **Text:** every animation at k = 0, 1, mid, last for In and Out plus a rest frame, in EN (Nunito), AR (Cairo), and mixed ("GG يا شباب").
- **DOM = canvas:** `.pv-text` at rest with visible words (test mode) against the canvas at the same size, for EN, AR, a Latin-first mixed line, an Arabic-first mixed line, and a justified multi-line text, **in both UI languages**: per-word ink boxes within 1 px, whole-frame PSNR ≥ 35 dB (antialiasing differs).
- **Arabic:** the last frame of Typewriter and Word by word against the whole-line drawing: PSNR ≥ 40 dB, or max difference ≤ 24 with ≤ 0.1 % of pixels over. **Per-letter detector:** on mid-animation frames, each drawn Arabic word's ink width and bounds equal that word's isolated shaped drawing within 1 px (a per-letter draw is wider: 519 vs 407 px).

**CI:** a new `.github/workflows/parity.yml` (Ubuntu; **BtbN linux64 LGPL n8.1.3 of the same autobuild tag as the Windows bundle, SHA-256 pinned**, so the Linux gate tests the shipped xfade, not Ubuntu's 6.1; the engine; pinned Playwright Chromium), path filters `app/src/editor/**`, `engine/**`, `tools/parity/**`. The `[win-build]` run adds `test_xfade_ref` (27 kinds, n8.1.3 vs numpy) and the new smoke FILTERS.

**Sam sees (T3):** see §10 "Sam sees" (demo, named test export, timecodes, screenshots, verdict line).

---

## 9. T4–T6 architecture (same plan, extended)

**Rules that carry over:**
- Every new value is evaluated by one pure TS function, baked into the plan per frame where it moves, and drawn twice: by the shader and by an LGPL filter chain driven by `sendcmd` (frame-exact).
- Anything that does not depend on the video pixels (stickers, shapes, kill badge, title, vignette, black bars) is drawn by the app into the graphics overlay: exact, no FFmpeg twin.
- **One sound rule for every speed ≠ 1** (constant or ramp), preview and export alike: the **game-only track** plays varispeed (pitch follows speed, like film slow motion); the **voice track and the mixed track are muted**. On a recording without a separate mic track (VOD #1) that means silence, as in T2.
- **Before each phase's UI package starts**, the lead turns the UI contract below into a §9.x section in §8.7's detail (panes, cards, states, keys, every EN + AR string from the Appendix B glossary) and runs the Sam-lens check on it.

### 9.1 T4: keyframes, zoom punch, speed ramp, effects, stickers, looks, crop
**Model (v3):**
- `tf?: {x, y, scale, rotation, opacity}` on media / still / sticker items; text gains `scale`, `rotation`, `opacity`.
- `kf?: Record<prop, {at, v, ease}[]>`: `at` in frames from the item start (tied to the content); `ease` linear · in (t³) · out (1 − (1 − t)³) · inOut (smoothstep) · bounce (Penner) · hold; ≤ 64 per property, sorted, unique. Pure `evalProp(item, prop, local)`.
- Key moves: start trim by d → `at − d`; split → each part keeps its keys plus a boundary key with the interpolated value; speed change scales `at` by old / new; keys cut by an end trim are kept (trimming back restores them).
- `setPropAt(p, id, prop, frame, v)`: keys the playhead when that property has keys, else sets the base value.
- **Zoom punch** = an op that inserts 3 scale keys (1 → 1.25 at +4 frames, out; → 1 at +12, inOut; catalog values). A tool, never automatic.
- **Speed ramp:** `ramp?: {src (VOD s), speed}[]`, 2–32 points, 0.25–4×, monotone cubic (Fritsch–Carlson) over source time; `dur = round(srcRate × ∫ du / v(u))` (Simpson, 1/16-frame steps), so `srcLen` stays the invariant. One cached time map per item replaces the constant-speed sums in `mediaDur`, `fitSource`, `trimLimits`, the handle rooms and `srcTimeAt`.
- New items: `still` (freeze frame = split + insert + ripple; unlimited handles for transitions); an `fx` track (last in order) with `effect` items `{fx, amount, params}` applied to the picture under it, never to graphics; `sticker` items on TEXT tracks `{shape: arrow | circle | ring | box | killBadge, color, counts?: {at, n}[] ≤ 32}`. `HOSTS: Record<TrackKind, ItemKind[]>` replaces `kind === track.kind`.
- `crop?: {l, t, r, b}` (l + r, t + b ≤ 0.9); `color?: {look, strength 0–1, exposure −2…+2 EV, contrast 0.5–1.5, saturation 0–2}`; per project `fit9x16: "crop" | "blurFit"` (layout C maths); PiP facecam = a preset op (a copy on MEDIA 2 with crop + tf + rounded corners).
- Edge fades move to the **composite of all media layers** (with PiP on MEDIA 2, the whole picture fades), still under the graphics.

**Plan:** `clip` spans hold `layers[]` bottom to top, each with crop, colour and per-frame transform arrays only where a value moves; ramped layers carry `srcFrames: j_k[]`; `fx[]` per span with per-frame params (shake = seeded sum of sines; RGB-split amount); `overlay` gains stickers / vignette / bars.

**Preview:** 4 decoder slots; layer passes crop → colour → transform → composite with opacity (positions and sizes quantised to the export's integers); effect passes under an FX item; a still is captured once into a texture. Ramps drive `playbackRate` per frame; the **mixed proxy element is muted on every frame whose effective speed ≠ 1**; when INGEST found a separate mic track, a game-only audio proxy (`proxy_game.m4a`, T4's proxy stage) plays varispeed with `preservesPitch = false`. Unit test: `planAt(...).sounds` holds no voice-bearing source on any ramped frame.

**Keyframed text box:** while paused, `.pv-text` (box, handles, reach, grip) sits at the transform evaluated at the playhead. It is static while paused, so nothing moves under a resting mouse; during playback it stays at its last paused place with handles hidden. A drag of a keyed text edits the key at the playhead.

**Export** (filter, verdict):
- Transform: `scale` w / h by `sendcmd` (L✓ / L+), `rotate` by `sendcmd` (L+), opacity `lutyuv=a=val*o` by `sendcmd` (L✓, command use proven in T4's probe), position `overlay` x / y by `sendcmd` (L✓, measured).
- Crop: `crop=…:exact=1` on yuv444p (L✓).
- Looks: `scale` to gbrp bt709 → `lutrgb` exposure + contrast (L+) → `colorchannelmixer` saturation, BT.709 weights (L+) → `split` → `lut3d=interp=trilinear` (L+) → `blend all_opacity=strength` (L+) → yuv444p bt709 tv. **`eq` is GPL✗, never used.** 10 looks as 33³ `.cube` files from `looks.py` (closed-form: Warm, Cool, Teal & Orange, Vivid, Matte, Noir, Bleach, Sunset, Night, Helldiver), committed, byte-checked; the app imports the same files through vite (no fetch); the shader does trilinear by hand (8 `texelFetch` on RGBA32F 3D) to match ffmpeg's float maths.
- Shake: fixed `scale` by (1 + 2·amp) + `crop` x / y by `sendcmd` (L✓). Blur: `avgblur` × 2 with explicit `sizeY` (L✓; `boxblur` / `smartblur` GPL✗). Glow: `split` → `lutyuv` highlights → `avgblur` × 2 → luma-only additive `blend` (L+), default 30 %, small radius, never automatic. RGB split: gbrp → `rgbashift` by `sendcmd` (L+). Freeze frame: `trim` 1 frame + `tpad=stop_mode=clone` (L+). PiP: `crop` + `scale` + `alphamerge` with an app-drawn rounded mask (L+) + `overlay`. 9:16 blur-fit: layout C (`avgblur` + `lutyuv`, L✓).
- **Ramp video:** the T3 frame-index construction with a step sum: `settb=den/num` → `setpts='<sum of k_first steps over N>'` → `fps=num/den:round=down`; `k_first(n) = min{k : srcFrame_k ≥ n}`. Proven by the frame-code test.
- **Ramp / speed sound:** the game-only track resampled along the time map in numpy; voice and mixed muted (the rule above).
- Dropped honestly: 3D tilt (`perspective` GPL✗); `gblur` (recursive, no shader twin); `zoompan` (integer jitter); the `vignette` filter (the overlay draws it); `rubberband` / `vidstab` / `frei0r` (GPL external libraries).

**UI contract (expanded into §9.x before E starts):**
- **Clip inspector tabs** (44 px): Clip · Move · Speed · Colour. Text inspector: Style · Animation · Move.
- **Panes** reuse `.ed-tiles`: Effects (tiles with live previews on the current frame through the real shader), Shapes (stickers), Looks (None + 10, previews on the current frame).
- **Keyframes:** K keys the selected item's property at the playhead; diamonds in a 10 px strip on the selected block only; an **"Animated"** badge on keyed blocks; per-key ease in the Move tab. The first keyed drag shows a toast: "This moves it only at 0:12 (it has keyframes)" with Undo.
- **Crop mode** (the preview toolbar's Crop): handles on the frame edges; texts dimmed and not pressable; only the Done pill shows; Esc / Done leaves. Crop handles win over the grip.
- **Speed tab:** a speed curve (0.25–4×, log scale, ≤ 32 points) with presets (Slow-mo hit, Speed up, Ramp in) and, when the clip has voice, "Your voice is muted where the speed is not 1×".
- Freeze frame: a Clip-tab button "Freeze this frame (1 s)". Facecam: an Effects tile that opens crop mode on the source, then places it top-right at 25 %.

**Tests:** `evalProp` / easing / time map (dur exact, inverse monotone, `srcLen` invariant); frame-code test for ramps; voice muted on ramped frames (preview and export); PSNR per effect 42 dB for exact maths (blur, RGB split, looks, crop) and 35 dB for resampled layers (transform, shake, zoom punch, PiP: swscale and GPU bilinear weights differ), with geometry exact on a grid pattern (edges within 0 px); `test_ffmpeg_lgpl` builds **every catalog graph** and requires every filter to be in smoke FILTERS; LUT bytes.

**Risks:** per-frame `scale` re-initialisation cost; `lutrgb` truncation points copied in the shader; history budget (hence the 64 / 32 caps); a ~12 KB `setpts` expression for a 20 s ramp (flat sum, parser depth unverified).

### 9.2 T5: audio
**Model (v4):**
- `SourceInfo.kind: clip | file | sfx`. Imported video → media item, image → still, music / SFX → audio items at speed 1. A missing imported file is **kept** and marked (red block), never dropped.
- Audio fields: `fadeIn` / `fadeOut` frames (sum ≤ dur; split: left keeps In, right keeps Out); `vol?: {at, gainDb}[]` ≤ 64, −60…+6 dB; `duck?: boolean`.
- **Duck default: on only when the recording has a separate mic track.** Without one (VOD #1) the "voice" track is the mix, so the duck would follow teammates and the game's shouted voice lines and pump through the whole montage; the Audio card says "No mic track: ducking would follow game voices".
- **Default music level relative to the game:** `gain = clamp((L_game − 12) − L_music, −30, +6) dB` (catalog `music.bedLu = −12`), L_music from import, L_game = integrated loudness of the timeline's media sound (`job.loudness`).
- Pure `gainAt(p, ctx, item, t)` = volume × line × fades × duck × transition crossfade; `duckEnvelope` from speech spans.

**Engine:** migration `0006_assets`; `asset.import {path}` / `asset.list` / `asset.remove` (probe + proxies: video → the 540p proxy; image → PNG / JPEG ≤ 4,096 px; audio → 44.1 kHz proxy + `wave.json` peaks + ebur128 I); `job.speech {job_id}` (spans from HEAR's speech scores on the voice track, threshold in the profile); `job.loudness {job_id}`; `sfx.list` → SFX made in code by `sfx.py` (numpy, fixed seeds, 44.1 kHz, peak −3 dBFS, 3 variants each): whoosh 0.6 s (noise band-pass 300 Hz → 3 kHz, sin² envelope, L → R pan), hit 0.35 s (sine 60 → 40 Hz, τ 0.08 s, + 5 ms click), riser 2.0 s (saw 200 → 1,600 Hz + rising noise), boom 1.5 s (45 + 30 Hz, τ 0.5 s, + low-passed noise, tanh). No licences, no AI.

**Plan:** each `ASpan` carries envelope breakpoints (dB, linear in dB between them).

**Preview:** WebAudio `MediaElementSource` → `GainNode` per sound, set per rAF from `gainAt` (needs the same CORS as WebGL); fallback `element.volume` clamped to 1 with a quiet note; audio pool 6; waveforms reuse `wave.ts` (its fetch works in production once A adds `asset:` to `connect-src`).

**Export:** `mixer.py` adds music, SFX and envelopes, sample-exact, in 10 s blocks (a 30-minute mix never sits in RAM: 635 MB as float32). Duck −12 dB, attack 0.15 s, release 0.4 s, from the computed envelope (not `sidechaincompress`: its envelope cannot be copied into WebAudio). Then T3's loudness loop. Smoke lists (all L+): mp3float, flac, pcm s16 / s24 / f32, vorbis, opus, png, mjpeg; mp3, wav, flac, ogg, image2, mov, matroska. WebP stays out until smoke proves libwebp.

**UI contract:** Audio pane (Import music; own files as rows with waveforms; SFX: 4 tiles × 3 variants, each with a 44 px play button); Library Import + Image tab; audio inspector: Volume, Fade in / out (s), Duck under voice (switch; disabled with the line above when there is no mic track), Volume line on / off. **Hit priority on an audio block:** volume point (8 px radius) > fade handle (10 px square at the top corners) > trim zone (8 px edges) > volume line (±4 px) > move.

**Tests:** `gainAt` / duck / fades; mixer against `gainAt` at sample points (±0.05 dB); voice never sped up (a plan at speed 2 → RMS < −80 dBFS on that span, preview and export); SFX length / peak / LUFS within tolerance (not byte hashes: numpy `sin` / `exp` differ by 1 ulp across OSes); import of each format; duck default off without a mic track.

**Risks:** CORS on WebView2; imports enlarge the cache (show the size in Settings → Storage, T7 nit).

### 9.3 T6: Auto Montage + whole-montage export
**Model (v5):** pure `autoMontage(input, opts) → Project`, applied as **one undo step**; it asks first when the project has edits ("Replace your timeline? Undo brings it back."). `snapTargets` adds beat and word frames.

**Options sheet** (Auto Montage button in the top bar): **Music** (pick an imported song / None) · **Pace:** Calm (default) / Fast · **Length:** All clips (default) / Fit to the song · Start. Building takes < 100 ms for 50 clips, so it is on the timeline "in seconds".

| Step | What happens | Default and reason |
|---|---|---|
| 1. Order | Kept clips by `s_final`, high → low, ties by rank. | "Orders them by score" (§2); on VOD #1 the 5 skill clips come first. Catalog `order: score \| rank \| interleave`. |
| 2. Spans | **Calm:** each clip keeps its full kept span (Sam trimmed and approved them). **Fast:** each clip is cut to `[anchor_s − 2.5 s, anchor_s + 1.5 s]` (catalog), inside its kept span. | Fast = 4 s a clip, the moment centred slightly early so the payoff lands. |
| 3. Length | **All clips:** every clip. **Fit to the song:** clips in score order until the song is filled; lower-scored clips are left out, never cut mid-moment. | |
| 4. Beat snap (with music) | Each cut moves to the nearest beat within ±0.5 s, by extending into the tail handle or shortening the clip. | A clip never drops under 3 s or ends before `anchor_s + 1 s`. A cut with no beat in reach stays. |
| 5. Transitions | Crossfade 0.5 s on every 3rd cut, all others clean. Fade in from black 0.5 s; fade out to black 1.0 s. | "Clean cuts + a few soft transitions" (Sam's taste), in both paces. |
| 6. Title | TEXT 1, 0–3 s, "{game} highlights" / "أبرز لقطات {game}" from `strings.json` (typed in code, never AI), `{game}` = the profile title ("Helldivers 2"). Title preset: y 0.33 in 16:9, `at916.y` 0.40 in 9:16 (clear of the 0.25 caption band and the HUD). Pop in, Fade out. | |
| 7. Music | AUDIO 2 from frame 0, at the relative default level, duck per §9.2, 2 s fade-out, no loop. With All clips and a shorter song, it fades out 2 s before its own end, and a note says "The song ends at m:ss; the rest plays with game sound". | |
| 8. Captions | Word-by-word captions on a Captions track for clips that have words (on by default: words are Sam's #1 priority). | VOD #1 has none. |
| 9. Never | No shake, flash, zoom punch, RGB split or speed change. | These are tools only. |

**Beat detection** (`beats.py`, numpy only, once at music import, cached): mono 22,050 Hz, STFT 2048 / hop 512 (23 ms), `log1p(1000·|X|)`, spectral flux minus a 0.5 s local mean; tempo by autocorrelation over 60–180 BPM with a log-normal prior at 120; beats by dynamic programming (Ellis 2007, tightness 100), refined to the onset peak within ±35 ms. Tests: click tracks at 90 / 120 / 150 BPM with noise → every beat within ±12 ms, tempo ±1 BPM; a tempo change must not crash it.

**Whole-montage export** (extends §8.8; same commands and events):
- **Chunks:** ≤ 8 media items and ≤ 60 s each, split only inside a `clip` body ≥ 1 s from any transition (bounded decoders and RAM, progress per chunk, a cancel loses ≤ 60 s of work). Each chunk is encoded with the final encoder to MPEG-TS (`-output_ts_offset f0 × den/num`, starting on an IDR), joined with the `concat` demuxer `-c copy`, then muxed with `audio.m4a` to MP4 `+faststart`. If the stitched file fails QC, that format is re-rendered once in a single run and the report says so.
- **Formats:** 16:9 1920×1080 (VOD #1's 720p upscaled with lanczos + unsharp: crisp, no haze) and 9:16 1080×1920 (layout A, or blur-fit from T4); both at 8 Mbps (12 above 30 fps), **the exact source rate** (`p.rate`), AAC 192 k 44.1 kHz, −14 LUFS, TP ≤ −1 dBTP. The T3 cap of 48 inputs is lifted.
- **Progress:** frames done / total over audio + chunks + stitch + QC, both formats; Cancel at any point.
- **Overlay at montage scale:** kinetic captions through 5 minutes ≈ 2,700 distinct frames × ~25 KB ≈ 68 MB (estimate from 21.7 KB per line). The analytic run list keeps this to frames that really change; sprites are encoded in 4 workers (OffscreenCanvas `convertToBlob`, fonts via `self.fonts`) to keep "Preparing the text" ≈ 30 s. Measured in T6; if too slow, per-item boxes with `overlay` x / y by `sendcmd`.

**UI contract:** the options sheet above; beat ticks on the music block; the montage export is T3's Export the montage sheet (no cap note).

**Tests:** `autoMontage` (order, both paces, both lengths, beat-snap limits, transitions every 3rd cut, no VFX, one undo step, the title preset per aspect); beats; chunk boundaries never inside a transition; stitched frame count exact; cancel mid-chunk leaves no `.part`.

**Risks:** stitching NVENC chunks is untested on Windows; 1080p upscale softness from 720p (HANDOFF §7 4); ≈ 29 saved undo steps for a ~20 KB montage.

---

## 10. Build plan

**Who writes what:**
- Each phase: package **A (model + saving)** goes first and alone (shared types, call sites, config). Then the others run **in parallel** against A's store contract and each other's stubs.
- A file has exactly one owner per phase; where a file passes from A to another package, it is marked "after A" (A's edit lands before that package starts).
- The lead alone writes docs (05 §8–§10, the docs/03 motion exception, 02, HANDOFF), the §9.x UI sections before each UI package, and the PR.

**Day 0 (before T3 code):** the lead asks Sam in one line to keep the VOD #1 link alive or re-send the file (it expires 2026-12-06 and exists only in this session); the file in the session's data folder is never deleted. **Plan B:** if it is gone in a later session, the T3–T5 test exports use the synthetic fixtures plus whatever recording Sam sends, and the T6 proof waits for VOD #2 or the re-sent VOD #1.

### T3
| Pkg | Owns (only these files) | Done when |
|---|---|---|
| **A Model + save** (first, alone) | app: `model/types.ts`, `ops.ts`, `build.ts`, `build.test.ts`, `time.ts` (`srcRate`), `testkit.ts`, new `model/transitions.ts`, new `model/captions.ts`, new `model/catalog.ts`, new `model/upgrade.ts`, new `model/fixtures/project_v1.json`, `editor/state.ts`, `editor/keys.ts` (X, `[ ]`), `vite.config.ts`; **pure move** of `LivePicture` / `TextLayer` out of `Preview.tsx` into new `preview/LivePicture.tsx` / `preview/TextLayer.tsx`; the mechanical `p.fps → srcRate(p)` edit in `model/frame.ts` and `preview/deck.ts`; app `engine/types.ts`, `engine/mockTransport.ts` (version range, `clip.words`, fixture words); `src-tauri/tauri.conf.json` (`connect-src` + devCsp gain `asset: http://asset.localhost`); new `scripts/csp-check.cjs`; `.github/workflows/app-tests.yml` (path filter + `engine/clipforge_engine/data/**`). Engine: `core.py` (version range, `clip.words`), `engine.py`, `pyproject.toml` (package-data `data/*.json`, `data/looks/*.cube`), new `data/catalog.json`, `test_projects.py`, new `test_clip_words.py`, new `test_catalog.py` | T2 tests green (the `v` literal updated; VOD #1 numbers unchanged by `srcRate`); new ops tested; the extended fuzz (9,000 ops incl. text ops, edge fades, first / last reorder and delete, ctx refresh) gives 0 problems; settle idempotent; v1 fixture opens identical; engine accepts v2, refuses v3; catalog loads through `importlib.resources`; the store contract (§8.2) exists with tests; csp-check fetches an asset URL under the production CSP. |
| **B Plan + compositor** | new `model/plan.ts` (+ tests), `model/frame.ts` (after A), `preview/deck.ts` (after A), new `preview/gl.ts`, new `preview/glsl.ts`, new `preview/framing.ts`, new `preview/thumbs.ts` (tile API for D), new `preview/gl.css`, `preview/LivePicture.tsx` (after A), `preview/media.ts`, new `scripts/parity.cjs` | Plan + deck tests pass; GLSL vs `xfade_ref.py` (numpy, from E's first milestone) meets G1 / G2 / G3 for 27 kinds at 640×360 and 6 at 1080p; the 0-difference upload check; the video-path tolerance; Blur / Whip cost check; no-WebGL and CORS-failure fallbacks; transitions animate in the demo; both proxies requested near a window. |
| **C Text + graphics** | new `model/textAnim.ts`, new `preview/textLayout.ts`, new `preview/graphics.ts`, new `preview/GraphicsLayer.tsx`, `preview/TextLayer.tsx` (after A; `at916` placement), `preview/look.ts` (`TEXT_EDGE_FRAC`, `K916`), new `preview/text.css`, new `editor/export/sprites.ts` (analytic run list), new `scripts/parity-text.cjs` | 12 × In / Out tests; DOM = canvas within 1 px (5 cases × 2 UI languages); Arabic tolerance + per-letter detector; overlay ≥ 42 dB at 2 canvas sizes; run-list count test; fonts awaited with the text; T2 pill / grip / editing tests green. |
| **D UI** | `MediaPanel.tsx`, new `TransitionPane.tsx`, new `TextAnimPane.tsx`, `Inspector.tsx` (Style / Animation tabs), new `TransitionSetting.tsx`, new `AnimationCard.tsx`, `EditorScreen.tsx` (dropped-transitions Undo toast), `Timeline.tsx`, new `timeline/TransitionChip.tsx`, `timeline/Block.tsx` (end tab top 40 px), `timeline/dnd.ts`, `timeline/geometry.ts`, new `timeline/transitions.css`, `editor.css` (tile names 12 / 13 px, 2 lines), `content/strings.json` (**every** T3 key, E's included, Appendix B) | Drag (markers, glow, ghost, "Drop on a cut"), click (the defined target), keyboard (Tab to chips, Enter, Delete focus, X, `[ ]`) all work; auto-play after add; refusal toasts; stretch keeps the handle under the pointer with a live label; every state shown; buttons ≥ 44 px; Remove never beside Use / Add; reduced motion honoured; `soon` keys retired. Builds against B's `thumbs.ts` and C's `textAnim.ts` stubs first. |
| **E Export** | engine: new `timeline.py`, new `mixer.py`, new `staging.py`, `procs.py` (`stream`), `exporter.py`, `media.py` (filter-script flag, stereo span decode), `core.py` + `engine.py` (after A; `_timeline_exports`, `remove_vod`), new `migrations/0005_timeline_exports.sql`, new tests (`test_timeline_graph.py`, `test_frame_pick.py`, `test_mixer.py`, `test_staging.py`, `test_procs_stream.py`, `test_xfade_ref.py` + `tests/xfade_ref.py` **delivered first**), `test_ffmpeg_lgpl.py`, `tools/win/smoke_bundle.py`, new `tools/parity/*.py`, `tools/dev_bridge.py`, new `.github/workflows/parity.yml`; app: `engine/types.ts` + `mockTransport.ts` (after A), new `editor/export/exportTimeline.ts`, new `editor/export/exportStore.ts`, new `editor/export/ExportSheet.tsx`, `TopBar.tsx`, `state/engineSync.ts` (only a heartbeat guard: timeline batches are not T2 rows) | Engine tests green; frame-pick (all cases of §8.9) on the real graph builder; mixer = T2 single-clip export; A/V ≤ 10 ms; stderr-flood and cancel (< 2 s) tests; `remove_vod` tests; every catalog graph LGPL-clean and in the smoke lists (+ `-h filter=xfade` name check); **one `[win-build]` push green** (smoke FILTERS on the LGPL n8.1.3 binary, `test_xfade_ref` on n8.1.3) **before T4 starts**; progress ≤ 0.5 s; the VOD #1 test export passes QC in both formats. |

**Order:** Day 0 → A → B, C, D, E in parallel (E ships `xfade_ref.py` first) → **join gate** (after B, C, E): ffmpeg graph vs GLSL PSNR for all kinds, preview readPixels frame codes = export, end-to-end 32 / 30 dB, text overlay parity, parity.yml green → 5-lens review (as T2) → fixes → Sam sees.

### T4
| Pkg | Owns | Done when |
|---|---|---|
| **A Model** (first) | `types.ts`, `ops.ts`, `build.ts` (v3), `testkit.ts`, new `model/keys.ts` (`evalProp`, easing), new `model/timeMap.ts`, `catalog.json` (effects, looks, stickers), `state.ts`, `keys.ts` (K), engine version range | Units; fuzz with `tf` / `kf` / ramps / stills gives 0 problems; `srcLen` invariant holds. |
| **B Plan + compositor** | `plan.ts`, `frame.ts`, `deck.ts` (4 slots, muting rule), `gl.ts`, `glsl.ts`, `framing.ts`, `LivePicture.tsx`, `parity.cjs` | PSNR 42 / 35 dB per effect; ramp frame-pick in the preview; geometry 0 px; no voice-bearing sound on ramped frames. |
| **C Graphics** | `graphics.ts` (stickers, kill badge, vignette, bars, keyframed text), `TextLayer.tsx` (box at the evaluated transform while paused), `GraphicsLayer.tsx`, `sprites.ts`, `look.ts` | Sticker / text-key tests; overlay ≥ 42 dB; the paused box test. |
| **D Engine** | `timeline.py` (sendcmd chains, edge fades on the composite), new `looks.py` + `data/looks/*.cube`, `mixer.py` (varispeed game track), `stages/preview.py` (`proxy_game.m4a` when there is a mic track), tests, `test_ffmpeg_lgpl.py`, `smoke_bundle.py` | Every effect graph LGPL and smoke-listed; LUT bytes; ramp frame-pick in the export; voice muted on ramps; a `[win-build]` green. |
| **E UI** | Effects / Shapes / Looks panes, inspector tabs (Clip · Move · Speed · Colour) and cards, Timeline FX lane + diamonds + Animated badge, `timeline/Controls.tsx` (speed curve), the Preview toolbar (Crop mode / Adjust), `strings.json` | Per the §9.x UI section the lead writes first: states, keys, toasts, EN + AR screenshots. |

### T5
| Pkg | Owns | Done when |
|---|---|---|
| **A Model** (first) | `types.ts`, `ops.ts`, `build.ts` (v4), new `model/audio.ts` (`gainAt`, `duckEnvelope`), `state.ts` (ctx: assets, speech, loudness), `catalog.json` (SFX, `music.bedLu`), engine version range | Units; missing assets kept; fades follow split; duck default off without a mic track. |
| **B Engine assets + SFX** | `core.py`, `engine.py`, new `assets.py`, new `sfx.py`, new `migrations/0006_assets.sql`, `smoke_bundle.py`, `mockTransport.ts`, app `engine/types.ts` | Import of each format; `sfx.list`; `job.speech`; `job.loudness`; smoke lists updated. |
| **C Mixer** | `mixer.py`, new `test_mixer_t5.py` | Gains match `gainAt` ±0.05 dB; voice never sped up; −14 LUFS / −1 dBTP in QC. |
| **D Preview audio** | `deck.ts` audio pool → new `preview/audioGraph.ts`, `LivePicture.tsx`, `timeline/wave.ts` | WebAudio gains; CORS fallback; waveforms for assets in the production CSP. |
| **E UI** | Audio pane, Library Import + Image tab, audio inspector, `Timeline.tsx` / `Block.tsx` (volume line, fade handles, hit priority), `strings.json` | Per the §9.x UI section: states, hit-priority tests, EN + AR screenshots. |

### T6
| Pkg | Owns | Done when |
|---|---|---|
| **A Auto Montage** (first) | new `model/autoMontage.ts`, `catalog.json` (`montage`: paces, title preset), `snap.ts`, `state.ts`, `build.ts` (v5) | Units for both paces and lengths; one undo step; asks before replacing an edited project. |
| **B Beats** | new `beats.py`, `assets.py` (beats on import), tests | Click-track tests pass. |
| **C Chunked export** | `timeline.py`, `exporter.py`, `procs.py`, tests | Chunks + stitch + QC; cancel; recovery of interrupted rows. |
| **D UI** | `TopBar.tsx` (Auto Montage button + options sheet), `ExportSheet.tsx` (no cap note), beat ticks on the music block, `strings.json` | Per the §9.x UI section: states, EN + AR screenshots. |
| **E Proof run** (lead / verifier, no source files) | — | The real VOD #1 montage in both formats, QC report, screenshots, demo link. |

### Sam sees (every phase; the only checkpoints, since ALL PHASES has no stops)
1. **The demo is republished to the same link** with a short "New in Tn: try this" list of 3–5 steps.
2. **A named test export, both formats**, sent to Sam directly (file card or a private artifact), **never on the GitHub release: the repo is public since 2026-12-05 and the exports are made from his recordings**, with a timecode table ("0:31 Whip pan right"):
   - **T3:** VOD #1's first-open timeline with 9 different transitions (Crossfade, Dip to black, Whip pan right, Zoom in, Flash, Wipe left, Push up, Circle open, Pixelate), fade in / out, a title with Pop, an Arabic line with Typewriter, a word-by-word line (even spacing).
   - **T4:** a zoom punch, a speed ramp, 2 looks, shake on a kill, a facecam PiP, a crop.
   - **T5:** music with ducking (on the fixture with a mic track) or the relative level (VOD #1), a whoosh and a hit, fades, a volume line.
   - **T6:** the Auto Montage of VOD #1 (Calm), plus a Fast version.
   - Each with its report line: encoder (libx264 on the dev machine until T7), size, LUFS, TP, frames, end-to-end PSNR.
3. **EN + AR screenshots** of every new screen and state.
4. **Sam's verdict line:** `Tn OK` or `Tn FIX: <what>`. FIX lines are fixed in the next phase's first package without stopping the run.

### T7 (`[win-build]` installer)
1. Caption-render tests on `CLIPFORGE_FONTS`: done in `ce81c76` (run 16: 342 pass, 1 skip); kept as a regression check.
2. `smoke_bundle.py` additions arrive with each phase (T3: xfade, concat, trim, setpts, settb, reverse, sendcmd, concat demuxer, image2, png; T4: tpad, rotate, lutrgb, colorchannelmixer, lut3d, blend, rgbashift, alphamerge; T5: decoders / demuxers; T6: mpegts muxer). `-h filter=xfade` lists every catalog name.
3. **Already covered before T7:** the parity CI job tests GLSL = numpy = ffmpeg n8.1.3 (BtbN linux64, same tag) on every push, and each phase's `[win-build]` runs `test_xfade_ref` on the Windows n8.1.3. T7 only re-runs them on the release commit.
4. Confirm `-/filter_complex` on n8.1.3.
5. App self-checks logged on Sam's PC: WebGL renderer string, `crossOrigin` video from `asset.localhost` (206 + ACAO), WebAudio CORS, **the patch-proxy colour check on WebView2 (D3D11 decode)**, preview fps during a transition, export speed (minutes of render per minute of montage) on NVENC.
6. Bundle the catalog, `.cube` files and fonts (SFX are generated at runtime).
7. Installer → Sam's one verdict line.

---

## Appendix A: xfade formulas the shaders copy (verified on host 6.1.1, 8-bit 4:4:4; re-checked on n8.1.3 by `test_xfade_ref`)
**Notation:** p = `xfadeP(k, n)` (1 → 1/n); `mix(a, b, m) = a·m + b·(1 − m)`; ss = GLSL `smoothstep`; A outgoing, B incoming; truncate to an integer on output.

**Wipes and moves:**
- **wipeleft:** `x > int(W·p) ? B : A`. **wiperight:** `x > int(W(1−p)) ? A : B`. **wipeup / wipedown:** the same on y with H.
- **slide\*:** `z = int(−p·W)` (left / up) or `int(p·W)` (right / down); `zx = x + z`; `zz = ((zx % W) + W) % W`; output `0 ≤ zx < W ? B[zz] : A[zz]`.
- **cover\*** (left / right / up / down): `in range ? B[zz] : A[x]`.

**Soft and shaped:**
- **fade:** `mix(A, B, p)`.
- **smoothleft:** `s = 1 + x/W − 2p`; `mix(B, A, ss(0, 1, s))`.
- **circleopen:** `s = hypot(x − W/2, y − H/2) / hypot(W/2, H/2) + (p − 0.5)·3`; `mix(A, B, ss(0, 1, s))`. **circleclose:** `s = 1 − hypot / z + (p − 0.5)·3`, same mix.
- **radial:** `s = atan2(x − W/2, y − H/2) − (p − 0.5)·2.5π`; `mix(B, A, ss(0, 1, s))`.

**Dips:**
- **fadeblack / fadewhite:** `mix(mix(A, BG, ss(0.8, 1, p)), mix(BG, B, ss(0.2, 1, p)), p)`, BG = YUV (0, 127, 127) / (255, 127, 127).
- **fadegrays** (YUV input): the dip shape with each picture's own grey, `BG_A = (A.Y, 128, 128)`, `BG_B = (B.Y, 128, 128)`: `mix(mix(A, BG_A, ss(0.8, 1, p)), mix(BG_B, B, ss(0.2, 1, p)), p)`. Verified on host 6.1.1: 0 levels off over all 15 frames.

**Pixel and blur:**
- **pixelize:** `d = min(p, 1 − p)`; `dist = ceil(d·50)/50`; `sq = 2·dist·min(W, H)/20`; `sx = int(min((floor(x/sq) + 0.5)·sq, W − 1))`, sy likewise; `mix(A[sy, sx], B[sy, sx], p)`. Needs float32 p.
- **hblur:** `prog = p ≤ 0.5 ? 2p : 2(1 − p)`; `size = int(1 + (W div 2)·prog)`; mean over `[x, x + size)` with the count shrinking at the right edge (prefix sums: `(S[min(x + size, W)] − S[x]) / count`); `mix(meanA, meanB, p)`.
- **zoomin:** `zf = ss(0.5, 1, p)`; `u = zf(x/W − 0.5) + 0.5` (v likewise); sample `A[ceil(v(H−1)), ceil(u(W−1))]`; `mix(Asample, B, ss(0, 0.5, p))`.
- **whip blur** (after slide): avgblur horizontal radius `min(r_k, W/2)` then vertical radius 1, edge counting and inter-pass rounding as pinned by the numpy probe.

## Appendix B: T3 strings (EN / AR) and the one AR glossary
**Glossary** (used in T3 and every later phase; read aloud as an Omani gamer would say it): cut = **نقطة القطع** · blur = **تمويه** · whip pan = **انعطاف سريع** · zoom in / out = **تكبير / تصغير** · dip to black / white = **مرور بالأسود / بالأبيض** · effects = المؤثرات (the rail only) · None = **بدون** · In / Out = الدخول / الخروج · Length = المدة · Direction = الاتجاه (left يسار, right يمين, up أعلى, down أسفل). **Buttons are verbal nouns** (حذف، استخدام، تصدير، عرض), as in T2.

**Transitions:**
- `editor.trans.pane.title` Transitions / الانتقالات
- `editor.trans.group.soft` Soft / ناعمة · `.fast` Fast / سريعة · `.moves` Moves / حركة · `.shapes` Shapes / أشكال
- `editor.trans.tile.<family>`: Crossfade / مزج · Dip to black / مرور بالأسود · Fade in from black / ظهور من الأسود · Fade out to black / اختفاء إلى الأسود · Dip to white / مرور بالأبيض · Grey fade / تلاشٍ رمادي · Whip pan / انعطاف سريع · Zoom / تكبير · Flash / ومضة · Wipe / مسح · Push / دفع · Slide in / انزلاق · Soft wipe / مسح ناعم · Circle / دائرة · Clock wipe / مسح دائري · Pixelate / بكسلة · Blur / تمويه
- `editor.trans.kind.<id>`: the 27 full names of §8.5 (e.g. Wipe left / مسح لليسار, Zoom out / تصغير, Circle close / دائرة تنغلق), used by the Type select and chip labels.
- `editor.trans.dir.<left|right|up|down|in|out|open|close>` Left / يسار · Right / يمين · Up / أعلى · Down / أسفل · In / تكبير · Out / تصغير · Open / تنفتح · Close / تنغلق
- `editor.trans.hint` Drag one onto a cut between two clips. A click adds it at the end of the selected clip, or at the cut nearest the playhead. / اسحب انتقالًا إلى نقطة قطع بين مقطعين. النقر يضيفه عند نهاية المقطع المحدد، أو عند أقرب نقطة قطع إلى مؤشر التشغيل.
- `editor.trans.dropHere` Drop on a cut / أفلته على نقطة قطع
- `editor.trans.noCuts` Add two clips to MEDIA 1 to make a cut. / أضف مقطعين إلى MEDIA 1 لتظهر بينهما نقطة قطع.
- `editor.trans.locked` MEDIA 1 is locked. Unlock it to add transitions. / المسار MEDIA 1 مقفل. افتح قفله لإضافة انتقالات.
- `editor.trans.noWebgl` This PC can't preview transitions, so they show as cuts here. The export still has them. / لا يستطيع هذا الجهاز معاينة الانتقالات، لذا تظهر هنا كقطع مباشر. الملف المُصدَّر يحتويها.
- `editor.trans.tooShort` These clips are too short for {want} here; up to {max} fits. / المقطعان قصيران على {want} هنا؛ يناسب حتى {max}.
- `editor.trans.noRoom` No room for a transition here: these clips are too short. / لا مكان لانتقال هنا: المقطعان قصيران جدًا.
- `editor.trans.becameEdgeIn` At the very start this becomes Fade in from black. / في البداية يصبح هذا ظهورًا من الأسود. · `.becameEdgeOut` At the very end this becomes Fade out to black. / في النهاية يصبح هذا اختفاءً إلى الأسود.
- `editor.trans.dropped` Transitions removed ({n}): those clips no longer touch. / حُذفت انتقالات ({n}): المقاطع لم تعد متجاورة. (action: Undo / تراجع)
- `editor.trans.setting` Transition / الانتقال · `.type` Type / النوع · `.dir` Direction / الاتجاه · `.length` Length / المدة
- `editor.trans.lengthHint` {min}–{max} here (the clips on both sides set the limit). Keys: [ and ] / من {min} إلى {max} هنا (يحددها المقطعان على الجانبين). المفاتيح: [ و ]
- `editor.trans.useAll` Use on every cut / استخدامه عند كل نقاط القطع
- `editor.trans.remove` Remove transition / حذف الانتقال
- `editor.trans.chip` {kind}, {len}, between {a} and {b} / {kind}، {len}، بين {a} و{b}

**Text and animation:**
- `editor.anim.tab.style` Style / الشكل · `editor.anim.tab.anim` Animation / الحركة
- `editor.anim.in` In / الدخول · `.out` Out / الخروج · `.none` None / بدون · `.length` Length / المدة · `.dir` Direction / الاتجاه
- `editor.anim.kind.<id>`: Fade / تلاشٍ · Pop / قفزة · Typewriter / آلة كاتبة · Slide / انزلاق · Bounce / ارتداد · Glitch / تشويش · Zoom / تكبير · Blur / تمويه · Word by word / كلمة بكلمة
- `editor.anim.wordsSynced` Words follow the caption timing. / تتبع الكلمات توقيت التسميات التوضيحية.
- `editor.anim.wordsEven` Words appear evenly (no caption timing here). / تظهر الكلمات بفواصل متساوية (لا توجد توقيتات تسميات هنا).
- `editor.text.animPane` Text animations / حركات النص
- `editor.text.captions` Word-by-word captions / تسميات توضيحية كلمة بكلمة
- `editor.text.captionsTrack` Captions / التسميات
- `editor.text.noWords` No words were heard in these clips. Your voice on its own mic track gives words. / لم تُسمع كلمات في هذه المقاطع. صوتك على مسار ميكروفون منفصل يعطي كلمات.

**Export** (`{pct}` arrives formatted by `fmtPct`, sign included; `{fmt}` is "16:9" / "9:16"):
- `editor.export.montage` Export the montage / تصدير المونتاج (replaces "comes in T6")
- `editor.export.sheet.formats` Formats / الصيغ · `.folder` Save to / الحفظ في · `.start` Start export / بدء التصدير
- `editor.export.sheet.limit` Up to about 16 clips with transitions until T6. / حتى نحو 16 مقطعًا مع انتقالات حتى المرحلة T6.
- `editor.export.sheet.blurSoon` Blurred background for 9:16 comes in T4. / الخلفية المموّهة لصيغة 9:16 تأتي في المرحلة T4.
- `editor.export.prepText` Preparing the text… {pct} / جارٍ تجهيز النص… {pct}
- `editor.export.audio` Mixing the sound… / جارٍ مزج الصوت…
- `editor.export.video` Making {fmt}… {pct} / جارٍ إنشاء {fmt}… {pct}
- `editor.export.qc` Checking the files… / جارٍ فحص الملفات…
- `editor.export.chip` Exporting {pct} / جارٍ التصدير {pct}
- `editor.export.done` Montage saved. / حُفظ المونتاج. · `editor.export.showFolder` Show in folder / عرض في المجلد
- `editor.export.demoDone` Demo: no file is made. The Windows app saves the real file. / عرض تجريبي: لا يُنشأ ملف. تطبيق Windows يحفظ الملف الحقيقي.
- `err.timeline_too_long` This montage has too many parts for now ({inputs} of 48). Remove some transitions or clips; the full montage export comes in T6. / هذا المونتاج فيه أجزاء كثيرة حاليًا ({inputs} من 48). احذف بعض الانتقالات أو المقاطع؛ تصدير المونتاج الكامل يأتي في المرحلة T6.
- `err.qc_failed` The check after export failed ({what}). Export again; if it fails again, open Settings → Logs. / فشل الفحص بعد التصدير ({what}). صدّر مرة أخرى؛ وإن تكرر، افتح الإعدادات ← السجلات.
- `err.plan_invalid` The montage could not be prepared ({why}). Undo your last change and export again; if it repeats, open Settings → Logs. / تعذّر تجهيز المونتاج ({why}). تراجع عن آخر تعديل وصدّر مرة أخرى؛ وإن تكرر، افتح الإعدادات ← السجلات.
- `err.font_missing` A text font did not load ({font}). Restart {app} and export again. / لم يُحمَّل خط نص ({font}). أعد تشغيل {app} وصدّر مرة أخرى.
- `editor.export.interrupted` {app} closed before the montage finished. Export again. / أُغلق {app} قبل اكتمال المونتاج. صدّر مرة أخرى.
- Reused: `err.disk_low`, `err.cancelled`, `export.cancelled`, `err.ffmpeg_failed`, `err.busy` (+ a `why: export` variant: "This recording is being exported. Wait for it to finish, or cancel it first." / "يجري تصدير هذا التسجيل. انتظر حتى ينتهي، أو ألغِه أولًا.").

**Retire:** `editor.soon.transitions`, `editor.text.soon`, the "comes in T6" text of `editor.export.montage`.

---

## Open risks
1. **WebView2 CORS** (`crossOrigin` video and posters from `asset.localhost`, 206 responses) is unverified. Without it: the whole preview on the DOM path, no WebAudio gains. First proved on Sam's PC (T7).
2. **RTX 3070 speed is unmeasured:** preview cost with 3–4 decoders plus passes; NVENC export speed. SwiftShader gave 10.3 ms for two uploads.
3. **xfade on n8.1.3:** formulas are proven on 6.1.1; the parity job (BtbN linux64 n8.1.3) and T3's `[win-build]` close this before T4. If 8.1 differs on a kind, `xfade_ref.py` and the shader follow 8.1 (the shipped build).
4. **WebView2's video colour** may differ from Chromium's (D3D11 decode); the plane-upload plan B is ready but unmeasured.
5. **Text sprite volume** for long kinetic-caption montages (~68 MB per 5 min, estimate).
6. **Kinetic captions on VOD #1** cannot use real words (0 words in the spans); fixture words until VOD #2.
7. **Ramp game sound and ducking on VOD #1:** impossible / off, because its sound is one mixed track.
8. **VOD #1 file:** expires 2026-12-06 and lives only in this session (Day 0 step, plan B in §10).
9. **Text pixels on Windows:** CI checks Linux FreeType text; on Windows preview and export share one WebView2, so they match each other, but CI pixels are not Windows pixels.
10. **History budget:** ≈ 29 saved undo steps at 20 KB.
11. **Post-cut lag** (≈ 0.06 s) is more visible mid-transition; tuned in T7.
12. **29.97 / 59.94 labels:** the ruler and timecodes use the rounded rate, so a 10:00.0 timeline lasts 10:00.6 in a player. The file itself is at the exact source rate.

## Decisions made on Sam's behalf (change any with one line)
1. Transitions are centred on the cut and use the clips' hidden extra footage; the timeline length never changes.
2. Transitions go only on MEDIA 1 cuts, one per cut; fade in from black and fade out to black are separate start / end settings that stay at the start / end whatever you reorder.
3. A transition belongs to the clip before it: it follows that clip when you move, insert or delete around it, and anything removed shows an Undo toast for 5 s.
4. Default lengths: 0.5 s soft, 0.4 s wipes / pushes / slides, 0.3 s flash / whip; minimum 0.1 s, maximum 3 s (zoom out 1 s). Swapping a kind keeps your length only if you set it by hand.
5. The sound crossfades (equal power) under every transition and is cut at a flash.
6. "Grey fade" replaces "Dissolve" (it looked the same as Crossfade); the pixel-noise dissolve is left out (the GPU can't match it, the exact version renders at 0.9 s per frame).
7. 17 tiles: directional transitions are one tile each with a direction picker; all 27 kinds remain.
8. After you add a transition, the preview plays it once (any key stops it).
9. The app draws all text, for preview and export alike; the engine only lays it over the video. Single-clip caption exports keep libass.
10. Typewriter and word-by-word reveal Arabic by whole words.
11. The text edge margin is 1.5 % of the frame (was 6 screen pixels), so preview and export place text identically.
12. Texts get a separate 9:16 place and size; until you move one in 9:16, it uses the 16:9 place at 0.75 × the size (the ratio of your approved caption sizes).
13. Word-by-word captions copy your approved caption look (white, black border, yellow current word, upper band in 9:16) in Inter 800 / Cairo 900, on their own Captions track.
14. The project version goes up once per phase (v2 … v5).
15. 9:16 montage export is centre-crop until T4's blurred background.
16. Speed changes: game-only sound changes pitch with speed (like film slow motion); your voice, and any track that contains it, is muted there.
17. Auto-duck lowers music by 12 dB under speech, from a computed envelope, and is on only when your voice has its own mic track. Music starts 12 LU under the game sound.
18. Auto Montage: order by score; Calm (full clips) or Fast (4 s around each moment); All clips or Fit to the song; cuts snap to a beat within ±0.5 s; a crossfade on every 3rd cut; fade in 0.5 s and out 1.0 s; a 3 s title "Helldivers 2 highlights"; captions where there are words; no VFX, no speed changes.
19. The montage is 16:9 1920×1080 even from a 720p recording (sharp upscale), with audio at 44.1 kHz.
20. File name `{Game}_Montage_{mm-ss}_{16x9|9x16}.mp4` in your export folder, `_v2` instead of overwriting.
21. Vignette, black bars, stickers and the kill badge are drawn by the app over the video, not by FFmpeg filters.
22. No 3D tilt: its only FFmpeg filter is GPL.
23. Zoom, PiP and rotation pass at 35 dB instead of 40+: FFmpeg and the GPU resample slightly differently; positions are exact.
24. Keys: X adds your last transition at the nearest cut; `[` / `]` change its length by 0.1 s (Shift: 0.5 s); K adds a keyframe (T4).
25. One catalog file (in the engine package) holds every kind, default and filter list; the app imports the same file.
26. Glow is a tool (default 30 %, small radius), never automatic.
27. An export renders the timeline as it was when you pressed Start; later edits do not change it.
