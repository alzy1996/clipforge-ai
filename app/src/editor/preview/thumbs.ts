/**
 * Transition tile pictures for the Transitions pane (docs/05 §8.7, the tile API D builds on).
 *
 * - One shared WebGL2 compositor (gl.ts, `preserveDrawingBuffer`) on an offscreen canvas draws
 *   every tile; each tile canvas gets a 2D copy at its own size × DPR (one context for 17 tiles,
 *   not 17 contexts).
 * - Pictures: the posters of the two clips around the selected or nearest cut (`a` before, `b`
 *   after); with none, code-drawn pictures (two gradients with a bar: no media in the repo).
 * - `drawTile`: the still at p = 0.5 (window frame 8 of 16). `playTile`: the loop shown while a tile
 *   is hovered or focused, at most 3 loops of 0.35 s A, the transition at its default length, then
 *   B; under `prefers-reduced-motion` only the still. Edge fades are "edge:in" (from black) and
 *   "edge:out" (to black).
 * - No WebGL2: `tilesAvailable()` is false and the draws do nothing (the pane shows names only
 *   and the `noWebgl` line).
 */
import { DEFAULT_TRANSITION_KIND, transDefaultFrames } from "../model/catalog";
import { EDGE_IN, EDGE_OUT } from "../model/transitions";
import { Compositor, type DrawLayer, type RawPixels, type TexId } from "./gl";

/** Poster URLs of the clips around the cut (null: a code-drawn picture). */
export interface TilePictures {
  a: string | null;
  b: string | null;
}

/** The still's window frame k of n: p = 1 − 8/16 = 0.5 exactly. */
export const STILL_K = 8;
export const STILL_N = 16;
/** The loop: A shown this long before the transition and B after it (seconds). */
export const HOLD_S = 0.35;
/** Loops per hover / focus. */
export const MAX_LOOPS = 3;
/** The tile loop runs at this rate (frames per second). */
const TILE_FPS = 30;
/** Code-drawn picture size (16:9). */
const CODE_W = 160;
const CODE_H = 90;

interface Shared {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  comp: Compositor;
  posters: Map<string, Promise<TexId | null>>;
  code: { a: TexId; b: TexId };
}

let shared: Shared | null | undefined;

/** A code-drawn picture: a diagonal two-colour gradient with a light bar (A warm, B cool). */
export function codePicture(which: "a" | "b", w = CODE_W, h = CODE_H): RawPixels {
  const data = new Uint8Array(w * h * 4);
  const [c0, c1] =
    which === "a"
      ? [
          [214, 92, 54],
          [246, 186, 80],
        ]
      : [
          [36, 74, 160],
          [70, 186, 196],
        ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = (x / (w - 1)) * 0.7 + (y / (h - 1)) * 0.3;
      const bar = which === "a" ? Math.abs(x - w * 0.3) < w * 0.06 : Math.abs(y - h * 0.62) < h * 0.08;
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = bar ? 240 : Math.round(c0[c] + (c1[c] - c0[c]) * t);
      data[i + 3] = 255;
    }
  }
  return { data, w, h };
}

function sharedStage(): Shared | null {
  if (shared !== undefined) return shared;
  shared = null;
  try {
    const canvas: HTMLCanvasElement | OffscreenCanvas =
      typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(CODE_W, CODE_H) : Object.assign(document.createElement("canvas"), { width: CODE_W, height: CODE_H });
    const comp = Compositor.create(canvas, { preserve: true });
    if (!comp) return null;
    const a = comp.texture();
    const b = comp.texture();
    comp.upload(a, codePicture("a"));
    comp.upload(b, codePicture("b"));
    shared = { canvas, comp, posters: new Map(), code: { a, b } };
  } catch {
    shared = null;
  }
  return shared;
}

/** Whether tiles can be drawn (WebGL2 here). */
export function tilesAvailable(): boolean {
  return sharedStage() !== null;
}

function posterTex(s: Shared, url: string): Promise<TexId | null> {
  const have = s.posters.get(url);
  if (have) return have;
  const p = new Promise<TexId | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const t = s.comp.texture();
        s.comp.upload(t, img);
        resolve(t);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
  s.posters.set(url, p);
  return p;
}

/** The two layer textures for a tile (posters, else the code-drawn pictures). */
async function layers(s: Shared, pics: TilePictures): Promise<{ a: TexId; b: TexId }> {
  const [a, b] = await Promise.all([pics.a ? posterTex(s, pics.a) : null, pics.b ? posterTex(s, pics.b) : null]);
  return { a: a ?? s.code.a, b: b ?? s.code.b };
}

/** A whole texture cropped to the tile's 16:9 (centre), in texture pixels. */
function crop16x9(s: Shared, tex: TexId): DrawLayer["crop"] {
  const size = s.comp.texSize(tex) ?? { w: CODE_W, h: CODE_H };
  const want = (size.h * 16) / 9;
  if (want <= size.w) return { x: (size.w - want) / 2, y: 0, w: want, h: size.h };
  const h = (size.w * 9) / 16;
  return { x: 0, y: (size.h - h) / 2, w: size.w, h };
}

/** The kind the compositor draws and which side is black for a tile id (edge fades). */
function tileKind(kind: string): { kind: string; black: "a" | "b" | null } {
  if (kind === EDGE_IN) return { kind: "fade", black: "a" };
  if (kind === EDGE_OUT) return { kind: "fade", black: "b" };
  return { kind: kind || DEFAULT_TRANSITION_KIND, black: null };
}

/** Sizes `canvas`'s backing store to its box × DPR (at least 2 × 2). */
function fit(canvas: HTMLCanvasElement): { w: number; h: number } {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const w = Math.max(2, Math.round((canvas.clientWidth || CODE_W) * dpr));
  const h = Math.max(2, Math.round((canvas.clientHeight || CODE_H) * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  return { w, h };
}

/** Draws one tile frame: window frame k of n (k < 0: A alone; k ≥ n: B alone). */
function paint(s: Shared, canvas: HTMLCanvasElement, kind: string, tex: { a: TexId; b: TexId }, k: number, n: number): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx || s.comp.lost) return false;
  const { w, h } = fit(canvas);
  s.comp.setSize(w, h);
  const tk = tileKind(kind);
  const la: DrawLayer = tk.black === "a" ? { tex: null } : { tex: tex.a, crop: crop16x9(s, tex.a) };
  const lb: DrawLayer = tk.black === "b" ? { tex: null } : { tex: tex.b, crop: crop16x9(s, tex.b) };
  if (k < 0) s.comp.draw({ layers: [la] });
  else if (k >= n) s.comp.draw({ layers: [lb] });
  else s.comp.draw({ layers: [la, lb], trans: { kind: tk.kind, k, n } });
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(s.comp.canvas as CanvasImageSource, 0, 0, w, h);
  return true;
}

/**
 * Draws a tile's still (p = 0.5) on `canvas` at its size × DPR. Resolves false with no WebGL2 or a
 * lost context (the tile shows its name only).
 */
export async function drawTile(canvas: HTMLCanvasElement, kind: string, pics: TilePictures): Promise<boolean> {
  const s = sharedStage();
  if (!s) return false;
  const tex = await layers(s, pics);
  return paint(s, canvas, kind, tex, STILL_K, STILL_N);
}

/** Options for playTile. */
export interface PlayOptions {
  /** prefers-reduced-motion: the still only (default: read from the media query). */
  reduced?: boolean;
  /** Loops (at most MAX_LOOPS). */
  loops?: number;
  /** Called once the loops end (the still is drawn back). */
  onEnd?: () => void;
}

/**
 * Plays a tile while hovered or focused: 0.35 s A, the transition at its default length, 0.35 s B,
 * up to 3 loops, then the still again. Returns stop() (pointer leaves, blur): draws the still back.
 */
export function playTile(canvas: HTMLCanvasElement, kind: string, pics: TilePictures, opts: PlayOptions = {}): () => void {
  const reduced = opts.reduced ?? (typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const s = sharedStage();
  let stopped = false;
  let raf = 0;
  const still = () => void drawTile(canvas, kind, pics);
  if (!s || reduced) {
    still();
    return () => undefined;
  }
  // Edge fades are not catalog kinds: transDefaultFrames falls back to the edge fade's length.
  const n = Math.max(2, transDefaultFrames(kind, TILE_FPS));
  const hold = Math.round(HOLD_S * TILE_FPS);
  const loopFrames = hold + n + hold;
  const loops = Math.min(MAX_LOOPS, Math.max(1, opts.loops ?? MAX_LOOPS));
  void layers(s, pics).then((tex) => {
    if (stopped) return;
    const t0 = performance.now();
    const step = (now: number) => {
      raf = 0;
      if (stopped) return;
      const f = Math.floor(((now - t0) / 1000) * TILE_FPS);
      if (f >= loopFrames * loops) {
        stopped = true;
        still();
        opts.onEnd?.();
        return;
      }
      const g = f % loopFrames;
      paint(s, canvas, kind, tex, g - hold, n);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });
  return () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    still();
  };
}

/** Test hook: forget the shared stage (a new one is made on next use). */
export function resetTilesForTests(): void {
  shared?.comp.dispose();
  shared = undefined;
}
