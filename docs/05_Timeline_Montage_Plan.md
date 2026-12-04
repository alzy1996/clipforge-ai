# ClipForge: Timeline + Montage Plan (v0.2), draft for Sam's APPROVED

**Status:** APPROVED by Sam 2026-12-04. T1 (look test) built, waiting for his OK. **AI credits:** 0 (everything is code).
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
| T4 | Keyframes, zoom punch, speed ramp, effects, looks | Demo + a test export |
| T5 | Audio: music, ducking, SFX, waveforms | Demo + a test export |
| T6 | Auto Montage + export of the whole montage (16:9 + 9:16, −14 LUFS) | A real montage from VOD #1 for you to score |
| T7 | Windows installer `[win-build]` → you test it on the RTX 3070 | Installer link + one verdict line |

The demo link (https://claude.ai/artifact/Fo5a1tXQsQ2wNyYRJN7RpQ) is updated after every phase, so you can try it with no install.

## 6. Locked defaults (change any one with one line)
- The exact copy, with only the 3 differences in §1.
- Speed ramps never speed up your voice (§2).
- The SFX and music features use only our own sounds or your files. No AI music.
- Step 7 (your install test of test.11) can still happen any time; it doesn't block T1.
