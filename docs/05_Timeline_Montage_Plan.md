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
