/**
 * Draws texts on a 2D canvas (docs/05 §8.6): the preview's .pv-gfx and the export sprites call the
 * same function with the same layout (textLayout.ts) and the same animation numbers (textAnim.ts),
 * so what Sam sees is what is exported.
 *
 * - Fill over a centred stroke (BORDER_EM; paint-order stroke fill, as the DOM), per line.
 * - `ctx.direction` per line from its paragraph's first strong letter, never the UI's `dir`.
 * - Whole lines go through one fillText at their measured left; justified lines and per-word
 *   animations (Typewriter, Word by word) draw each word at its measured rect. Arabic is never cut
 *   into letters: Typewriter on Arabic reveals whole words (textAnim.ts).
 * - Blur radii (`ctx.filter`) ignore the canvas transform, so they are multiplied by `scale` here.
 * - Blur and Glitch draw the text into a raster at device resolution first (one blur for stroke +
 *   fill; the glitch slices and ghosts move the drawn raster, so Arabic stays joined).
 *
 * The caller sets the canvas transform: identity for an export sprite (output px), or
 * setTransform(canvasH / outH) for the preview; `scale` is that factor.
 */
import { textAnimAt, glitchSlices, graphemes, type AnimState } from "../model/textAnim";
import type { TextItem } from "../model/types";
import { rgba } from "./look";
import type { LaidLine, LaidWord, TextLayout } from "./textLayout";

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Underline: a rect this far under the baseline, this thick (em). */
export const UNDERLINE_OFFSET_EM = 0.1;
export const UNDERLINE_EM = 0.06;
/** Skia's default miter limit, which the DOM's text stroke uses (the canvas default is 10). */
export const STROKE_MITER = 4;
/** Glitch ghosts: colours, opacity and offset (× the amplitude). */
export const GHOST_RED = "#FF2A4D";
export const GHOST_CYAN = "#2AE8FF";
export const GHOST_ALPHA = 0.55;
export const GHOST_SHIFT = 0.5;

export interface DrawOptions {
  /** Word by word: the colour of the newest word (the caption preset's current-word colour); none = the text colour. */
  currentColor?: string | null;
}

/** One string to draw: at `x` (its left, or its right for `align` "right") on `baseline`, output px. */
interface Run {
  text: string;
  x: number;
  baseline: number;
  w: number;
  align: "left" | "right";
  dir: "ltr" | "rtl";
  line: number;
  /** Word index (−1: a whole line). */
  word: number;
}

/** The runs of a text for an animation state (see the file comment), in output px. */
function runsOf(layout: TextLayout, st: AnimState): Run[] {
  const bx = layout.box.x;
  const by = layout.box.y;
  const runs: Run[] = [];
  const lineOf = (w: LaidWord): LaidLine => layout.lines[w.line];
  const pieceRun = (w: LaidWord, text = w.text, width = w.w, align: "left" | "right" = "left"): Run => {
    const ln = lineOf(w);
    return { text, x: bx + (align === "left" ? w.x : w.x + w.w), baseline: by + ln.baseline, w: width, align, dir: ln.dir, line: ln.i, word: w.i };
  };
  const perWord = st.reveal !== null || st.words !== null;
  if (!perWord) {
    for (const ln of layout.lines) {
      if (!ln.pieces.length) continue;
      if (ln.justified) for (const k of ln.pieces) runs.push(pieceRun(layout.words[k]));
      else runs.push({ text: ln.text, x: bx + ln.x, baseline: by + ln.baseline, w: ln.w, align: "left", dir: ln.dir, line: ln.i, word: -1 });
    }
    return runs;
  }
  const order = layout.words.map((_, k) => k).sort((a, b) => layout.words[a].start - layout.words[b].start);
  if (st.reveal?.unit === "letters") {
    let left = st.reveal.n;
    for (const k of order) {
      if (left <= 0) break;
      const w = layout.words[k];
      const gs = graphemes(w.text);
      const letters = gs.filter((g) => !/^\s+$/.test(g)).length;
      if (letters <= left) runs.push(pieceRun(w));
      else {
        let n = 0;
        let cut = 0;
        while (cut < gs.length && n < left) {
          if (!/^\s+$/.test(gs[cut])) n++;
          cut++;
        }
        // A partly typed word: its first letters at its start edge (the right one in an RTL line).
        runs.push(pieceRun(w, gs.slice(0, cut).join(""), Number.NaN, lineOf(w).dir === "rtl" ? "right" : "left"));
      }
      left -= letters;
    }
    return runs;
  }
  for (const k of order) {
    const w = layout.words[k];
    if (st.reveal?.unit === "words" && w.i >= st.reveal.n) continue;
    if (st.words && !(st.words[w.i]?.opacity > 0)) continue;
    runs.push(pieceRun(w));
  }
  return runs;
}

/** Sets a context up to draw a layout's font. */
function setFont(ctx: Ctx2D, layout: TextLayout): void {
  const f = layout.font;
  ctx.font = f.css;
  ctx.letterSpacing = `${f.letterSpacingPx}px`;
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "miter";
  ctx.miterLimit = STROKE_MITER;
  ctx.lineWidth = f.strokePx;
  ctx.fontKerning = "auto";
}

/** Strokes then fills runs (one line at a time, as the DOM paints each line: stroke, then fill). */
function paintRuns(ctx: Ctx2D, item: TextItem, layout: TextLayout, runs: Run[], st: AnimState, opts: DrawOptions): void {
  const s = item.style;
  const fill = rgba(s.color, s.colorOpacity);
  const stroke = s.borderOpacity > 0 && layout.font.strokePx > 0 ? rgba(s.border, s.borderOpacity) : null;
  const current = st.words && st.current >= 0 && opts.currentColor ? rgba(opts.currentColor, s.colorOpacity) : null;
  const px = layout.font.px;
  const one = (r: Run, what: "stroke" | "fill") => {
    ctx.direction = r.dir;
    ctx.textAlign = r.align;
    if (what === "stroke") ctx.strokeText(r.text, r.x, r.baseline);
    else {
      ctx.fillStyle = current && r.word === st.current ? current : fill;
      ctx.fillText(r.text, r.x, r.baseline);
      if (s.underline) {
        const w = Number.isFinite(r.w) ? r.w : ctx.measureText(r.text).width;
        ctx.fillRect(r.align === "left" ? r.x : r.x - w, r.baseline + UNDERLINE_OFFSET_EM * px, w, UNDERLINE_EM * px);
      }
    }
  };
  if (st.words) {
    // Word by word: each word pops about its own centre.
    for (const r of runs) {
      const pop = st.words[r.word];
      if (!pop || pop.opacity <= 0 || pop.scale <= 0) continue;
      const w = Number.isFinite(r.w) ? r.w : 0;
      const cx = r.align === "left" ? r.x + w / 2 : r.x - w / 2;
      const cy = r.baseline - layout.font.px * 0.35;
      ctx.save();
      ctx.globalAlpha *= pop.opacity;
      if (pop.scale !== 1) {
        ctx.translate(cx, cy);
        ctx.scale(pop.scale, pop.scale);
        ctx.translate(-cx, -cy);
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        one(r, "stroke");
      }
      one(r, "fill");
      ctx.restore();
    }
    return;
  }
  const lines = [...new Set(runs.map((r) => r.line))];
  for (const li of lines) {
    const rs = runs.filter((r) => r.line === li);
    if (stroke) {
      ctx.strokeStyle = stroke;
      for (const r of rs) one(r, "stroke");
    }
    for (const r of rs) one(r, "fill");
  }
}

// --- rasters (blur, glitch) ---------------------------------------------------------------------

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
const pool = new Map<string, AnyCanvas>();

/** A scratch canvas of at least `w` × `h` device px, reused per role (cleared). */
function scratch(role: string, w: number, h: number): { canvas: AnyCanvas; ctx: Ctx2D } | null {
  let c = pool.get(role);
  const W = Math.max(1, Math.ceil(w));
  const H = Math.max(1, Math.ceil(h));
  if (!c) {
    if (typeof OffscreenCanvas !== "undefined") c = new OffscreenCanvas(W, H);
    else if (typeof document !== "undefined") c = document.createElement("canvas");
    else return null;
    pool.set(role, c);
  }
  if (c.width !== W || c.height !== H) {
    c.width = W;
    c.height = H;
  }
  const ctx = c.getContext("2d") as Ctx2D | null;
  if (!ctx) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.filter = "none";
  ctx.clearRect(0, 0, W, H);
  return { canvas: c, ctx };
}

/** The region (output px) a text's ink can reach: its box grown by the stroke, overhangs and a blur. */
function inkRegion(layout: TextLayout, blurPx: number): { x: number; y: number; w: number; h: number } {
  const pad = layout.font.px * 0.6 + layout.font.strokePx + blurPx * 3;
  return { x: layout.box.x - pad, y: layout.box.y - pad, w: layout.box.w + 2 * pad, h: layout.box.h + 2 * pad };
}

/** Draws a text's runs into a raster at device resolution: returns it with its region (output px). */
function rasterize(item: TextItem, layout: TextLayout, runs: Run[], st: AnimState, scale: number, opts: DrawOptions, blurOutPx: number) {
  const reg = inkRegion(layout, blurOutPx);
  const r = scratch("raster", reg.w * scale, reg.h * scale);
  if (!r) return null;
  r.ctx.setTransform(scale, 0, 0, scale, -reg.x * scale, -reg.y * scale);
  setFont(r.ctx, layout);
  paintRuns(r.ctx, item, layout, runs, st, opts);
  return { ...r, reg };
}

/** Draws a raster with its glitch: two colour ghosts, then the picture with 3 shifted slices. */
function drawGlitch(ctx: Ctx2D, raster: AnyCanvas, reg: { x: number; y: number; w: number; h: number }, st: AnimState, layout: TextLayout): void {
  const g = st.glitch;
  if (!g) return;
  const amp = g.amp * layout.outW;
  const sw = raster.width;
  const sh = raster.height;
  for (const [color, sign] of [
    [GHOST_RED, -1],
    [GHOST_CYAN, 1],
  ] as const) {
    const t = scratch(`ghost${sign}`, sw, sh);
    if (!t) continue;
    t.ctx.drawImage(raster, 0, 0);
    t.ctx.globalCompositeOperation = "source-in";
    t.ctx.fillStyle = color;
    t.ctx.fillRect(0, 0, sw, sh);
    ctx.save();
    ctx.globalAlpha *= GHOST_ALPHA;
    ctx.drawImage(t.canvas, 0, 0, sw, sh, reg.x + sign * GHOST_SHIFT * amp, reg.y, reg.w, reg.h);
    ctx.restore();
  }
  // Rows of the box: the slices move, the rest stays.
  const slices = glitchSlices(g.seed, g.k);
  const bounds = new Set<number>([0, 1]);
  for (const s of slices) {
    bounds.add(s.y0);
    bounds.add(s.y1);
  }
  const ys = [...bounds].sort((a, b) => a - b);
  // Rows are shares of the text box; the raster also holds the padding around it.
  const top = (layout.box.y - reg.y) / reg.h;
  const span = layout.box.h / reg.h;
  const at = (v: number) => (v === 0 ? 0 : v === 1 ? 1 : top + v * span);
  for (let i = 0; i + 1 < ys.length; i++) {
    const a = ys[i];
    const b = ys[i + 1];
    if (b <= a) continue;
    const mid = (a + b) / 2;
    const s = [...slices].reverse().find((x) => mid >= x.y0 && mid < x.y1);
    const dx = s ? s.shift * amp : 0;
    const y0 = Math.round(at(a) * sh);
    const y1 = Math.round(at(b) * sh);
    if (y1 <= y0) continue;
    ctx.drawImage(raster, 0, y0, sw, y1 - y0, reg.x + dx, reg.y + (y0 / sh) * reg.h, reg.w, ((y1 - y0) / sh) * reg.h);
  }
}

/**
 * Draws one text at an animation state (see the file comment). `scale` = the canvas transform the
 * caller set (device px per output px). Use {@link drawGraphics} for an item at a frame.
 */
export function drawTextState(ctx: Ctx2D, item: TextItem, layout: TextLayout, st: AnimState, scale: number, opts: DrawOptions = {}): void {
  if (!(st.opacity > 0) || !(st.scale > 0) || !item.text.trim()) return;
  if (st.reveal && st.reveal.n <= 0) return;
  const runs = runsOf(layout, st);
  if (!runs.length) return;
  const cx = layout.box.x + layout.box.w / 2;
  const cy = layout.box.y + layout.box.h / 2;
  ctx.save();
  try {
    ctx.globalAlpha *= st.opacity;
    ctx.translate(st.dx * layout.outW, st.dy * layout.outH);
    if (st.scale !== 1) {
      ctx.translate(cx, cy);
      ctx.scale(st.scale, st.scale);
      ctx.translate(-cx, -cy);
    }
    const blurOut = st.blurEm * layout.font.px;
    if (blurOut > 0 || st.glitch) {
      const r = rasterize(item, layout, runs, st, scale, opts, blurOut);
      if (r) {
        if (st.glitch) drawGlitch(ctx, r.canvas, r.reg, st, layout);
        else {
          // ctx.filter ignores the transform: the radius in device px is the output radius × scale.
          ctx.filter = `blur(${blurOut * scale}px)`;
          ctx.drawImage(r.canvas, 0, 0, r.canvas.width, r.canvas.height, r.reg.x, r.reg.y, r.reg.w, r.reg.h);
          ctx.filter = "none";
        }
        return;
      }
    }
    setFont(ctx, layout);
    paintRuns(ctx, item, layout, runs, st, opts);
  } finally {
    ctx.restore();
  }
}

/**
 * Draws a text item as it looks at item frame `localFrame` (docs/05 §8.6), from its layout in that
 * format, at `rate` frames per second. `scale` = the canvas transform the caller set.
 */
export function drawGraphics(ctx: Ctx2D, item: TextItem, layout: TextLayout, localFrame: number, rate: number, scale: number, opts: DrawOptions = {}): void {
  drawTextState(ctx, item, layout, textAnimAt(item, localFrame, rate), scale, opts);
}
