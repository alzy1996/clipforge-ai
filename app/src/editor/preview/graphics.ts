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
 *
 * T4 (docs/05 §9.1): a text's keyed transform (x, y, scale, rotation, opacity; x / y keys are in the
 * 16:9 frame, and in 9:16 the keyed change is added to the text's 9:16 place) and the stickers
 * (arrow, circle, ring, box, kill badge with its counter) are drawn here too, for the preview's
 * canvas and the export sprites alike; so are the vignette and the black bars. Nothing here depends
 * on the video's pixels.
 */
import { placementFor } from "../model/captions";
import { STICKER_SIZE } from "../model/catalogT4";
import { evalProp, evalTransform, isAnimated, keysOf } from "../model/keys";
import { compareTracks, countAt, itemEnd } from "../model/ops";
import { frameKey, changeFrames, textAnimAt, glitchSlices, graphemes, type AnimState } from "../model/textAnim";
import { TF_PROPS, type Aspect, type KeyProp, type Project, type StickerItem, type TextItem, type TextStyle, type Transform } from "../model/types";
import { rgba } from "./look";
import { placeLayout, type LaidLine, type LaidWord, type TextLayout } from "./textLayout";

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
  const st = textAnimAt(item, localFrame, rate);
  if (!hasTextTf(item)) {
    drawTextState(ctx, item, layout, st, scale, opts);
    return;
  }
  const tf = textTfAt(item, localFrame, layout.aspect);
  if (!(tf.opacity > 0) || !(tf.scale > 0)) return;
  const placed = placeLayout(layout, layout.aspect, layout.outW, layout.outH, tf.x, tf.y);
  const cx = placed.box.x + placed.box.w / 2;
  const cy = placed.box.y + placed.box.h / 2;
  ctx.save();
  try {
    ctx.globalAlpha *= tf.opacity;
    ctx.translate(cx, cy);
    if (tf.rotation) ctx.rotate((tf.rotation * Math.PI) / 180);
    if (tf.scale !== 1) ctx.scale(tf.scale, tf.scale);
    ctx.translate(-cx, -cy);
    // Blur radii ignore the transform: the device px per output px grow with the text's scale.
    drawTextState(ctx, item, placed, st, scale * tf.scale, opts);
  } finally {
    ctx.restore();
  }
}

// --- T4: keyed text transform --------------------------------------------------------------------

/** Whether a text has a transform beyond T3's (keys, or a scale / turn / opacity of its own). */
export function hasTextTf(item: TextItem): boolean {
  return isAnimated(item) || (item.scale ?? 1) !== 1 || (item.rotation ?? 0) !== 0 || (item.opacity ?? 1) !== 1;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * A text's transform at item frame `local` in a format: x / y = its box centre in that frame's
 * shares. 16:9: the keyed x / y. 9:16: the text's 9:16 place plus the keyed change from its 16:9
 * base (so a text with its own 9:16 place keeps it and moves as the keys say).
 */
export function textTfAt(item: TextItem, local: number, aspect: Aspect): Transform {
  const tf = evalTransform(item, local);
  if (aspect === "16x9") return tf;
  const pl = placementFor(item, aspect);
  return { ...tf, x: clamp01(pl.x + tf.x - item.x), y: clamp01(pl.y + tf.y - item.y) };
}

/**
 * A move of a text's box to (x, y) (shares of the `aspect` frame) at item frame `local`, split into
 * what is written where: a KEYED axis gets a key value (16:9 shares: its value there plus the move),
 * an unkeyed axis its placement in that format, as T3 did.
 */
export function textMoveTargets(
  item: TextItem,
  aspect: Aspect,
  local: number,
  x: number,
  y: number,
): { keys: Partial<Record<"x" | "y", number>>; place: Partial<Record<"x" | "y", number>> } {
  const shown = textTfAt(item, local, aspect);
  const keys: Partial<Record<"x" | "y", number>> = {};
  const place: Partial<Record<"x" | "y", number>> = {};
  for (const [axis, to] of [
    ["x", x],
    ["y", y],
  ] as const) {
    if (keysOf(item, axis).length) keys[axis] = clamp01(evalProp(item, axis, local) + to - shown[axis]);
    else place[axis] = to;
  }
  return { keys, place };
}

/** The item frame a text's DOM box is placed for: the playhead while paused, else the last paused one. */
export function boxLocal(item: { start: number; dur: number }, restFrame: number): number {
  return Math.min(Math.max(0, Math.round(restFrame) - item.start), Math.max(0, item.dur - 1));
}

// --- T4: stickers --------------------------------------------------------------------------------

/** The kill badge's face (Inter 800, loaded with the digits before drawing). */
export const BADGE_FONT: Pick<TextStyle, "font" | "weight" | "italic"> = Object.freeze({ font: "Inter", weight: 800, italic: false });
/** Sticker drawing shares of its height: outline under the fills, ring and box line widths. */
export const STICKER_OUTLINE = 0.05;
export const RING_WIDTH = 0.14;
export const BOX_WIDTH = 0.1;
/** The arrow is this many heights wide; the box is this wide (a 4:3 frame around a target). */
export const ARROW_W = 1.5;
export const BOX_W = 4 / 3;
/** Kill badge: digit height and side padding (shares of its height), its plate colour. */
export const BADGE_DIGITS = 0.62;
export const BADGE_PAD = 0.32;
export const BADGE_PLATE = "rgba(0, 0, 0, 0.7)";
const OUTLINE = "rgba(0, 0, 0, 0.6)";

/** What a sticker draws at item frame `local` in an `outW` × `outH` frame (output px). */
export interface StickerGeom {
  /** Centre and height (px); rotation (degrees, clockwise); opacity. */
  cx: number;
  cy: number;
  h: number;
  rotation: number;
  opacity: number;
  /** Kill badge: the count shown (0 before its first step). */
  n: number | null;
}

/** A sticker's place and look at item frame `local` (scale 1 = STICKER_SIZE × the shorter side). */
export function stickerGeom(item: StickerItem, local: number, outW: number, outH: number): StickerGeom {
  const tf = evalTransform(item, local);
  return {
    cx: tf.x * outW,
    cy: tf.y * outH,
    h: STICKER_SIZE * Math.min(outW, outH) * tf.scale,
    rotation: tf.rotation,
    opacity: tf.opacity,
    n: item.shape === "killBadge" ? (countAt(item.counts, local) ?? 0) : null,
  };
}

/** The kill badge's words for a count: "×N". */
export function badgeText(n: number): string {
  return `\u00D7${Math.max(0, Math.round(n))}`;
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const k = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + k, y);
  ctx.lineTo(x + w - k, y);
  ctx.arcTo(x + w, y, x + w, y + k, k);
  ctx.lineTo(x + w, y + h - k);
  ctx.arcTo(x + w, y + h, x + w - k, y + h, k);
  ctx.lineTo(x + k, y + h);
  ctx.arcTo(x, y + h, x, y + h - k, k);
  ctx.lineTo(x, y + k);
  ctx.arcTo(x, y, x + k, y, k);
  ctx.closePath();
}

/**
 * Draws a sticker at item frame `local` in an `outW` × `outH` frame (output px; the caller's canvas
 * transform maps them to device px). Shapes sit in a box `h` high around the centre; every shape has
 * a thin dark outline so it reads over any picture.
 */
export function drawSticker(ctx: Ctx2D, item: StickerItem, local: number, outW: number, outH: number): void {
  const g = stickerGeom(item, local, outW, outH);
  if (!(g.opacity > 0) || !(g.h > 0)) return;
  const h = g.h;
  const color = rgba(item.color, 1);
  ctx.save();
  try {
    ctx.globalAlpha *= g.opacity;
    ctx.translate(g.cx, g.cy);
    if (g.rotation) ctx.rotate((g.rotation * Math.PI) / 180);
    ctx.lineJoin = "round";
    switch (item.shape) {
      case "arrow": {
        // Pointing right: a shaft half the height thick, a head 0.6 of the width long.
        const w = ARROW_W * h;
        const x0 = -w / 2;
        const xh = w / 2 - 0.6 * h;
        const t = 0.22 * h;
        ctx.beginPath();
        ctx.moveTo(x0, -t);
        ctx.lineTo(xh, -t);
        ctx.lineTo(xh, -h / 2);
        ctx.lineTo(w / 2, 0);
        ctx.lineTo(xh, h / 2);
        ctx.lineTo(xh, t);
        ctx.lineTo(x0, t);
        ctx.closePath();
        ctx.lineWidth = 2 * STICKER_OUTLINE * h;
        ctx.strokeStyle = OUTLINE;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.fill();
        break;
      }
      case "circle": {
        ctx.beginPath();
        ctx.arc(0, 0, h / 2, 0, 2 * Math.PI);
        ctx.lineWidth = 2 * STICKER_OUTLINE * h;
        ctx.strokeStyle = OUTLINE;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.fill();
        break;
      }
      case "ring":
      case "box": {
        const lw = (item.shape === "ring" ? RING_WIDTH : BOX_WIDTH) * h;
        ctx.beginPath();
        if (item.shape === "ring") ctx.arc(0, 0, h / 2 - lw / 2, 0, 2 * Math.PI);
        else roundRect(ctx, -(BOX_W * h) / 2 + lw / 2, -h / 2 + lw / 2, BOX_W * h - lw, h - lw, 0.08 * h);
        ctx.lineWidth = lw + 2 * STICKER_OUTLINE * h;
        ctx.strokeStyle = OUTLINE;
        ctx.stroke();
        ctx.lineWidth = lw;
        ctx.strokeStyle = color;
        ctx.stroke();
        break;
      }
      case "killBadge": {
        const words = badgeText(g.n ?? 0);
        const px = BADGE_DIGITS * h;
        ctx.font = `${BADGE_FONT.weight} ${px}px "CF Text Inter", sans-serif`;
        ctx.letterSpacing = "0px";
        ctx.direction = "ltr";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const tw = ctx.measureText(words).width;
        const w = Math.max(h, tw + 2 * BADGE_PAD * h);
        roundRect(ctx, -w / 2, -h / 2, w, h, h / 2);
        ctx.fillStyle = BADGE_PLATE;
        ctx.fill();
        ctx.lineWidth = BOX_WIDTH * h * 0.6;
        ctx.strokeStyle = color;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.fillText(words, 0, 0.04 * h);
        break;
      }
    }
  } finally {
    ctx.restore();
  }
}

// --- T4: vignette and black bars ---------------------------------------------------------------

/** Vignette: clear inside this share of the half-diagonal, `amount` black at the corners. */
export const VIGNETTE_INNER = 0.55;

/** Darkens the frame's edges (0 … 1 at the corners); the overlay draws it, never ffmpeg's `vignette`. */
export function drawVignette(ctx: Ctx2D, w: number, h: number, amount: number): void {
  const a = clamp01(Number.isFinite(amount) ? amount : 0);
  if (a <= 0) return;
  const r = Math.hypot(w, h) / 2;
  const grad = ctx.createRadialGradient(w / 2, h / 2, VIGNETTE_INNER * r, w / 2, h / 2, r);
  grad.addColorStop(0, "rgba(0, 0, 0, 0)");
  grad.addColorStop(1, `rgba(0, 0, 0, ${Math.round(a * 1000) / 1000})`);
  ctx.save();
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

/** Black bars top and bottom, each `share` (0 … 0.5) of the height, rounded to whole px. */
export function barRects(w: number, h: number, share: number): { x: number; y: number; w: number; h: number }[] {
  const bh = Math.round(Math.min(0.5, Math.max(0, Number.isFinite(share) ? share : 0)) * h);
  return bh > 0 ? [
    { x: 0, y: 0, w, h: bh },
    { x: 0, y: h - bh, w, h: bh },
  ] : [];
}

export function drawBars(ctx: Ctx2D, w: number, h: number, share: number): void {
  const rs = barRects(w, h, share);
  if (!rs.length) return;
  ctx.save();
  ctx.fillStyle = "#000";
  for (const r of rs) ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.restore();
}

// --- T4: what the overlay shows, and when it changes ---------------------------------------------

/** What the graphics overlay draws: texts and stickers (TEXT tracks). */
export type OverlayItem = TextItem | StickerItem;

/** The overlay's items at `frame`: visible TEXT tracks (TEXT 1 lowest), each in project order. */
export function overlayAt(p: Project, frame: number): OverlayItem[] {
  const out: OverlayItem[] = [];
  const tracks = p.tracks.filter((t) => t.kind === "text" && !t.hidden).sort(compareTracks);
  for (const t of tracks) {
    for (const it of p.items) {
      if ((it.kind === "text" || it.kind === "sticker") && it.trackId === t.id && it.start <= frame && frame < itemEnd(it)) out.push(it);
    }
  }
  return out;
}

/** Whether some key segment of an item moves at item frame `local` (strictly between two keys). */
export function kfMovingAt(item: OverlayItem, local: number): boolean {
  for (const prop of TF_PROPS as readonly KeyProp[]) {
    const ks = keysOf(item, prop);
    for (let i = 0; i + 1 < ks.length; i++) {
      const a = ks[i];
      const b = ks[i + 1];
      if (a.ease !== "hold" && a.v !== b.v && a.at < local && local < b.at) return true;
    }
  }
  return false;
}

/** The item frames in [0, dur) where an item's keyed look can change from the frame before. */
export function kfChangeFrames(item: OverlayItem): number[] {
  const set = new Set<number>();
  for (const prop of TF_PROPS as readonly KeyProp[]) {
    const ks = keysOf(item, prop);
    for (let i = 0; i + 1 < ks.length; i++) {
      const a = ks[i];
      const b = ks[i + 1];
      if (a.v === b.v) continue;
      if (a.ease === "hold") set.add(b.at);
      else for (let f = Math.max(0, Math.ceil(a.at)); f <= Math.min(item.dur, b.at); f++) set.add(f);
    }
  }
  return [...set].filter((f) => f >= 0 && f < item.dur).sort((a, b) => a - b);
}

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** The keyed transform's values as a key part ("" for an item without keys). */
function tfKey(item: OverlayItem, local: number): string {
  if (!isAnimated(item)) return "";
  const tf = evalTransform(item, local);
  return `:${r6(tf.x)},${r6(tf.y)},${r6(tf.scale)},${r6(tf.rotation)},${r6(tf.opacity)}`;
}

/**
 * The look of an overlay item at item frame `local` as a key: equal keys draw the same picture;
 * null = it moves on this frame (its own sprite). Texts: textAnim's frameKey plus the keyed values;
 * stickers: the kill-badge count plus the keyed values.
 */
export function overlayKey(item: OverlayItem, local: number, rate: number): string | null {
  if (kfMovingAt(item, local)) return null;
  if (item.kind === "text") {
    const k = frameKey(item, local, rate);
    return k === null ? null : k + tfKey(item, local);
  }
  const n = item.shape === "killBadge" ? `n${countAt(item.counts, local) ?? 0}` : "s";
  return n + tfKey(item, local);
}

/** The item frames (sorted) where an overlay item's look can change: text animation, keys, counts. */
export function overlayChangeFrames(item: OverlayItem, rate: number): number[] {
  const set = new Set<number>(item.kind === "text" ? changeFrames(item, rate) : [0]);
  for (const f of kfChangeFrames(item)) set.add(f);
  if (item.kind === "sticker") for (const c of item.counts ?? []) if (c.at >= 0 && c.at < item.dur) set.add(c.at);
  return [...set].sort((a, b) => a - b);
}
