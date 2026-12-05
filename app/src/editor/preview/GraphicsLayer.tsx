/**
 * The preview's text canvas (docs/05 §8.4 / §8.6): `<canvas class="pv-gfx">` over the video, under
 * the DOM text boxes and the pills, pointer-events none. It draws every text at the playhead with
 * graphics.ts from the layout measured at EXPORT size (textLayout.ts), scaled by canvasH / outH, so
 * the preview shows what the export will. Backing store = frame × devicePixelRatio, capped at the
 * export size.
 *
 * It draws synchronously when the store changes (before React paints the DOM words transparent) and
 * only when what it would draw changes: a static text is not redrawn every frame of playback.
 * Texts in `skip` (being typed in or dragged) are left to their DOM box.
 *
 * T4: stickers (TEXT tracks) are drawn here too, in track order with the texts, and keyed texts and
 * stickers at their transform at the playhead (graphics.ts overlayKey: a moving item is redrawn on
 * every frame, a resting one is not).
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { countAt } from "../model/ops";
import { currentColorOf } from "../model/textAnim";
import { srcRate } from "../model/time";
import type { Aspect } from "../model/types";
import { useEditor } from "../state";
import { BADGE_FONT, badgeText, drawGraphics, drawSticker, overlayAt, overlayKey, type OverlayItem } from "./graphics";
import type { Rect } from "./look";
import { OUT_SIZE, canvasSize, ensureFonts, fontsReady, layoutText, styleFor } from "./textLayout";

/** What was drawn last: equal → nothing to draw. */
interface Drawn {
  w: number;
  h: number;
  aspect: Aspect;
  items: readonly OverlayItem[];
  keys: readonly string[];
  preset: unknown;
  tracks: unknown;
}

export function GraphicsLayer({ frame, aspect, skip }: { frame: Rect; aspect: Aspect; skip: readonly string[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = useRef<Drawn | null>(null);
  const args = useRef({ frame, aspect, skip });
  args.current = { frame, aspect, skip };

  const draw = useCallback(() => {
    const el = canvas.current;
    if (!el) return;
    const { frame: fr, aspect: asp, skip: sk } = args.current;
    const s = useEditor.getState();
    const p = s.project;
    const size = canvasSize(fr, asp, typeof window !== "undefined" ? window.devicePixelRatio : 1);
    const f = Math.floor(s.playhead);
    const texts = p ? overlayAt(p, f).filter((it) => !sk.includes(it.id)) : [];
    const rate = p ? srcRate(p) : 30;
    const keys = texts.map((it) => overlayKey(it, f - it.start, rate) ?? `@${f - it.start}`);
    const prev = last.current;
    if (
      prev &&
      prev.w === size.w &&
      prev.h === size.h &&
      prev.aspect === asp &&
      prev.preset === s.ctx.captionPreset &&
      prev.tracks === p?.tracks &&
      prev.items.length === texts.length &&
      prev.items.every((it, i) => it === texts[i]) &&
      prev.keys.every((k, i) => k === keys[i])
    )
      return;
    if (el.width !== size.w) el.width = size.w;
    if (el.height !== size.h) el.height = size.h;
    const g = el.getContext("2d");
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, el.width, el.height);
    const out = OUT_SIZE[asp];
    const scale = el.height / out.h;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    let complete = true;
    const redraw = () => {
      last.current = null;
      draw();
    };
    for (const it of texts) {
      if (it.kind === "sticker") {
        if (it.shape === "killBadge") {
          const words = badgeText(countAt(it.counts, f - it.start) ?? 0);
          if (!fontsReady(BADGE_FONT, words)) {
            complete = false;
            void ensureFonts(BADGE_FONT, words).then(redraw);
            continue;
          }
        }
        drawSticker(g, it, f - it.start, out.w, out.h);
        continue;
      }
      const layout = layoutText(it, asp);
      if (!layout) {
        // Its fonts are not loaded yet: load them WITH its words, then draw again.
        complete = false;
        void ensureFonts(styleFor(it, asp).style, it.text).then(redraw);
        continue;
      }
      drawGraphics(g, it, layout, f - it.start, rate, scale, { currentColor: p ? currentColorOf(p, s.ctx, it) : null });
    }
    last.current = complete ? { w: size.w, h: size.h, aspect: asp, items: texts, keys, preset: s.ctx.captionPreset, tracks: p?.tracks } : null;
  }, []);

  // Every store change (playhead, edits, ctx): drawn at once, so the canvas is ready with the DOM.
  useEffect(() => useEditor.subscribe(draw), [draw]);
  // A new frame size, format or skip list.
  useLayoutEffect(() => {
    last.current = null;
    draw();
  }, [draw, frame.width, frame.height, aspect, skip]);
  // The screen moved to another monitor (DPR) or a font finished loading elsewhere.
  useEffect(() => {
    const again = () => {
      last.current = null;
      draw();
    };
    window.addEventListener("resize", again);
    document.fonts?.addEventListener("loadingdone", again);
    return () => {
      window.removeEventListener("resize", again);
      document.fonts?.removeEventListener("loadingdone", again);
    };
  }, [draw]);

  return <canvas ref={canvas} className="pv-gfx" aria-hidden="true" />;
}
