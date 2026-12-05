/**
 * The preview compositor (docs/05 §8.4): WebGL2, one context, programs compiled once.
 *
 *   Pass 1  layers   each layer (a video slot, a poster, black) through the plan's crop into a
 *                    canvas-sized RGBA8 target (MRT: A and B in one draw).
 *   Pass 3  sums     Blur and Whip only: row prefix sums in RGBA32F (radix-4 Hillis–Steele,
 *                    ⌈log₄ W⌉ passes; the first one converts / slides as it reads).
 *   Pass 2  trans    the uber-shader (glsl.ts TRANS_FS) in 8-bit BT.709 limited YUV.
 *   Present          the last target to the canvas, rows flipped.
 *
 * Every number the shader can be handed instead of computing it (progress, offsets, smoothstep
 * weights, sample indices, box sizes, radii) is computed here in float32 with Math.fround, the same
 * operations in the same order as engine/tests/xfade_ref.py: {@link transUniforms} is pure and
 * unit-tested. Uploads always set UNPACK_COLORSPACE_CONVERSION_WEBGL = NONE, FLIP_Y = false and
 * PREMULTIPLY_ALPHA = false first (Chromium colour-manages tagged images otherwise: 13 levels off).
 *
 * No React; `Compositor.create` returns null where WebGL2 is missing (the preview then uses T2's DOM
 * path). Used by LivePicture (video slots), the demo (posters), thumbs.ts (tiles) and
 * scripts/parity.cjs (readPixels of the last target).
 */
import { CATALOG, transitionKind } from "../model/catalog";
import { colorCurve, mixTables, parseCube, xfadeP, type Cube, type FxAt, type PlanColor } from "../model/plan";
import { BLURH_FS, BLURV_FS, FXOP, FX_FS, LAYER2_FS, LAYER_FS, OP, PREFIX_RADIX, PRESENT_FS, TRANS_FS, VERT, prefixFs } from "./glsl";

const fr = Math.fround;
const ONE = 1;
const HALF = 0.5;

// ------------------------------------------------------------------------------ float32 helpers

/** vf_xfade.c smoothstep in float32 (as xfade_ref.smoothstep). */
export function ss32(e0: number, e1: number, x: number): number {
  const a = fr(e0);
  const b = fr(e1);
  let t = fr(fr(fr(x) - a) / fr(b - a));
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return fr(fr(t * t) * fr(3 - fr(2 * t)));
}

/** JS Math.round (= xfade_ref.round_half_up): the whip radius rounding. */
const roundHalfUp = (x: number) => Math.floor(x + 0.5);

/** The whip's avgblur sizeX at window frame k of n: round(W × frac × sin(π(k + 0.5)/n)), in [1, W div 2]. */
export function whipRadius(k: number, n: number, w: number, frac: number = CATALOG.transitions.whip_blur_frac): number {
  const r = roundHalfUp(w * frac * Math.sin((Math.PI * (k + 0.5)) / n));
  return Math.max(1, Math.min(r, Math.floor(w / 2)));
}

/** The flash colour as BT.709 limited YUV (catalog flash_color; white → 235, 128, 128). */
export function flashYuv(hex: string = CATALOG.transitions.flash_color): [number, number, number] {
  const c = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const u = (b - y) / (2 * (1 - 0.0722));
  const v = (r - y) / (2 * (1 - 0.2126));
  const q = (x: number) => Math.min(255, Math.max(0, Math.floor(x + 0.5)));
  return [q(16 + 219 * y), q(128 + 224 * u), q(128 + 224 * v)];
}

/** Dip backgrounds as xfade sets them on 8-bit YUV (full range, chroma max/2 = 127). */
const DIP_BLACK: [number, number, number] = [0, 127, 127];
const DIP_WHITE: [number, number, number] = [255, 127, 127];

/** Everything the transition passes need for one frame (see the file comment). */
export interface TransUniforms {
  op: number;
  /** float32 progress for the formula (flash: the phase's own; zoom out: frame n − 1 − k's). */
  p: number;
  /** Mix weight (zoom: smoothstep(0, 0.5, p)). */
  w: number;
  s1: number;
  s2: number;
  bgA: [number, number, number];
  bgB: [number, number, number];
  grays: 0 | 1;
  flash: [number, number, number];
  phase: 0 | 1;
  axis: 0 | 1;
  z: number;
  flip: 0 | 1;
  cz: number;
  cq: number;
  roff: number;
  size: number;
  rx: number;
  ry: number;
  swap: 0 | 1;
  /** Row prefix sums needed first: "two" (A and B: Blur) or "slide" (the slide frame: Whip). */
  sums: "none" | "two" | "slide";
  /** Pixelize / zoom sample indices: row 0 = x → column, row 1 = y → row (length max(W, H) each). */
  lut: Float32Array | null;
}

const base = (): TransUniforms => ({
  op: OP.COPY,
  p: 1,
  w: 1,
  s1: 0,
  s2: 0,
  bgA: [0, 0, 0],
  bgB: [0, 0, 0],
  grays: 0,
  flash: [235, 128, 128],
  phase: 0,
  axis: 0,
  z: 0,
  flip: 0,
  cz: 1,
  cq: 0,
  roff: 0,
  size: 1,
  rx: 0,
  ry: 0,
  swap: 0,
  sums: "none",
  lut: null,
});

/** The xfade name and the twin's export recipe of a kind ("xfade:<name>", "flash", "zoomout", "whip:<slide>"). */
export function exportOf(kind: string): string {
  return transitionKind(kind)?.export ?? "xfade:fade";
}

/** slide* / cover* geometry: axis, z = int(∓p × N). */
function shift(name: string, p: number, W: number, H: number): { axis: 0 | 1; z: number } {
  const axis: 0 | 1 = name.endsWith("up") || name.endsWith("down") ? 1 : 0;
  const n = axis === 0 ? W : H;
  const neg = name.endsWith("left") || name.endsWith("up");
  return { axis, z: Math.trunc(fr((neg ? -p : p) * n)) };
}

/** zoomin's sample indices: iu = ceil(u (W − 1)), u = 0.5 + (x/W − 0.5) × zf (float32), likewise v. */
function zoomLut(zf: number, W: number, H: number): Float32Array {
  const L = Math.max(W, H);
  const lut = new Float32Array(2 * L);
  const fw = fr(W);
  const fh = fr(H);
  for (let x = 0; x < W; x++) {
    const u = fr(HALF + fr(fr(fr(x / fw) - HALF) * zf));
    lut[x] = Math.ceil(fr(u * fr(fw - ONE)));
  }
  for (let y = 0; y < H; y++) {
    const v = fr(HALF + fr(fr(fr(y / fh) - HALF) * zf));
    lut[L + y] = Math.ceil(fr(v * fr(fh - ONE)));
  }
  return lut;
}

/** pixelize's sample indices: min((floor(x / sq) + 0.5) × sq, W − 1) (float32), likewise y. */
function pixelLut(p: number, W: number, H: number): Float32Array {
  const L = Math.max(W, H);
  const lut = new Float32Array(2 * L);
  const d = Math.min(p, fr(ONE - p));
  const dist = fr(Math.ceil(fr(d * 50)) / 50);
  const sq = fr(fr(fr(2 * dist) * Math.min(W, H)) / 20);
  for (let x = 0; x < W; x++) lut[x] = dist > 0 ? Math.trunc(Math.min(fr(fr(Math.floor(fr(x / sq)) + HALF) * sq), W - 1)) : x;
  for (let y = 0; y < H; y++) lut[L + y] = dist > 0 ? Math.trunc(Math.min(fr(fr(Math.floor(fr(y / sq)) + HALF) * sq), H - 1)) : y;
  return lut;
}

/**
 * The uniforms of window frame k of n for a catalog kind at output size W × H. Pure; float32 exact
 * where xfade_ref.py is. An unknown kind runs as Crossfade.
 */
export function transUniforms(kind: string, k: number, n: number, W: number, H: number): TransUniforms {
  const u = base();
  const exp = exportOf(kind);
  const p = xfadeP(k, n);
  u.p = p;
  if (exp === "flash") {
    const pre = Math.floor(n / 2);
    const post = n - pre;
    u.op = OP.FLASH;
    u.flash = flashYuv();
    if (k < pre) u.p = xfadeP(k, pre);
    else {
      u.phase = 1;
      u.p = xfadeP(k - pre, post);
    }
    return u;
  }
  if (exp === "zoomout") {
    const q = xfadeP(n - 1 - k, n);
    u.op = OP.ZOOM;
    u.swap = 1;
    u.p = q;
    u.w = ss32(0, 0.5, q);
    u.lut = zoomLut(ss32(0.5, 1, q), W, H);
    return u;
  }
  if (exp.startsWith("whip:")) {
    const s = shift(exp.slice(5), p, W, H);
    u.op = OP.WHIP;
    u.sums = "slide";
    u.axis = s.axis;
    u.z = s.z;
    u.rx = Math.min(whipRadius(k, n, W), Math.floor(W / 2));
    u.ry = Math.min(1, Math.floor(H / 2));
    return u;
  }
  const name = exp.startsWith("xfade:") ? exp.slice(6) : "fade";
  switch (name) {
    case "fade":
      u.op = OP.FADE;
      return u;
    case "fadeblack":
    case "fadewhite":
    case "fadegrays": {
      u.op = OP.DIP;
      const phase = fr(0.2);
      u.s1 = ss32(fr(ONE - phase), 1, p);
      u.s2 = ss32(phase, 1, p);
      if (name === "fadegrays") u.grays = 1;
      else u.bgA = u.bgB = name === "fadeblack" ? DIP_BLACK : DIP_WHITE;
      return u;
    }
    case "wipeleft":
    case "wiperight":
    case "wipeup":
    case "wipedown": {
      u.op = OP.WIPE;
      const vertical = name === "wipeup" || name === "wipedown";
      const N = vertical ? H : W;
      const flip = name === "wiperight" || name === "wipedown";
      u.axis = vertical ? 1 : 0;
      u.flip = flip ? 1 : 0;
      u.z = Math.trunc(fr(N * (flip ? fr(ONE - p) : p)));
      return u;
    }
    case "slideleft":
    case "slideright":
    case "slideup":
    case "slidedown":
    case "coverleft":
    case "coverright":
    case "coverup":
    case "coverdown": {
      const s = shift(name, p, W, H);
      u.op = OP.SHIFT;
      u.axis = s.axis;
      u.z = s.z;
      u.flip = name.startsWith("cover") ? 1 : 0;
      return u;
    }
    case "smoothleft":
      u.op = OP.SMOOTH;
      return u;
    case "circleopen":
    case "circleclose": {
      u.op = OP.CIRCLE;
      u.cz = fr(Math.hypot(Math.floor(W / 2), Math.floor(H / 2)));
      u.cq = name === "circleopen" ? fr(fr(p - HALF) * 3) : fr(fr(fr(ONE - p) - HALF) * 3);
      u.flip = name === "circleopen" ? 0 : 1;
      return u;
    }
    case "radial":
      u.op = OP.RADIAL;
      u.roff = fr(fr(p - HALF) * (Math.PI * 2.5));
      return u;
    case "pixelize":
      u.op = OP.PIXEL;
      u.lut = pixelLut(p, W, H);
      return u;
    case "hblur": {
      u.op = OP.HBLUR;
      u.sums = "two";
      const prog = p <= HALF ? fr(p * 2) : fr(fr(ONE - p) * 2);
      u.size = Math.trunc(fr(ONE + fr(Math.floor(W / 2) * prog)));
      return u;
    }
    case "zoomin":
      u.op = OP.ZOOM;
      u.w = ss32(0, 0.5, p);
      u.lut = zoomLut(ss32(0.5, 1, p), W, H);
      return u;
    default:
      u.op = OP.FADE;
      return u;
  }
}

/** Prefix passes needed for a row of W pixels: ⌈log_R W⌉ (0 for W ≤ 1). */
export function prefixPasses(W: number): number {
  let n = 0;
  for (let span = 1; span < W; span *= PREFIX_RADIX) n++;
  return n;
}

// ------------------------------------------------------------------------------------ renderer

/** UNMASKED_RENDERER names of software rasterisers: the canvas is capped at 960 × 540 there. */
export function isSoftwareRenderer(name: string): boolean {
  return /swiftshader|warp|llvmpipe|software|basic render/i.test(name);
}

/** A texture the compositor owns (a slot, a poster, a tile picture, a harness frame). */
export type TexId = number;

/** Raw pixels to upload (parity harness, code-drawn tile pictures). */
export interface RawPixels {
  data: Uint8Array | Uint8ClampedArray;
  w: number;
  h: number;
  /** Bytes per pixel: 3 (RGB) or 4 (RGBA, default). */
  channels?: 3 | 4;
}

/**
 * One layer to draw: a texture through a crop (texture pixels; default the whole texture), or black.
 * T4 adds the box it fills in target px (`rect`, unrotated; absent = the whole frame), its turn in
 * degrees clockwise, opacity, rounded corners (share of the box's shorter side) and colour.
 */
export interface DrawLayer {
  tex: TexId | null;
  crop?: { x: number; y: number; w: number; h: number };
  rect?: { x: number; y: number; w: number; h: number };
  rot?: number;
  op?: number;
  radius?: number;
  color?: PlanColor | null;
}

/** An effect on the composited picture, numbers in target px (plan.ts FxAt scaled to the canvas). */
export type DrawFx = FxAt;

/**
 * One frame: 1 layer (a clip), or 2 layers and a transition at window frame k of n (T3). T4: without
 * a transition `layers` is a stack, bottom to top; `over` are the layers above MEDIA 1 (drawn on top
 * of the transition, or into the faded side of an edge fade: `edge` 1 in / 2 out); `fx` run last.
 */
export interface DrawFrame {
  layers: DrawLayer[];
  trans?: { kind: string; k: number; n: number } | null;
  over?: DrawLayer[];
  edge?: number;
  fx?: DrawFx[];
}

/** A layer T3's pass draws as it is (no T4 parts). */
export function isPlain(l: DrawLayer): boolean {
  return !l.rect && !l.rot && (l.op === undefined || l.op >= 1) && !l.radius && !l.color;
}

/** The colour lookup rows of a plan colour: row 0 = lutrgb table, rows 1 … 9 = colorchannelmixer terms (256 wide). */
export function curveRows(c: PlanColor): Float32Array {
  const out = new Float32Array(256 * 10);
  out.set(colorCurve(c.expr), 0);
  out.set(mixTables(c.mix), 256);
  return out;
}

// --- looks (data/looks/<id>.cube, through vite: no fetch) ---------------------------------------

/** The look files package D writes (engine/clipforge_engine/data/looks/<id>.cube), loaded on demand. */
const CUBE_FILES: Record<string, () => Promise<unknown>> = (() => {
  try {
    return import.meta.glob("../../../../engine/clipforge_engine/data/looks/*.cube", { query: "?raw", import: "default" });
  } catch {
    return {};
  }
})();
const cubes = new Map<string, Promise<Cube | null>>();

/** A look's parsed cube (null when the file is missing or not a 3D .cube). */
export function loadLook(id: string): Promise<Cube | null> {
  let p = cubes.get(id);
  if (!p) {
    const key = Object.keys(CUBE_FILES).find((k) => k.endsWith(`/${id}.cube`));
    p = key ? CUBE_FILES[key]().then((t) => (typeof t === "string" ? parseCube(t) : null)).catch(() => null) : Promise.resolve(null);
    cubes.set(id, p);
  }
  return p;
}

/** An identity cube of size S (tests and the parity harness before the look files exist). */
export function identityCube(size = 33): Cube {
  const data = new Float32Array(size * size * size * 3);
  let o = 0;
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    data[o++] = r / (size - 1);
    data[o++] = g / (size - 1);
    data[o++] = b / (size - 1);
  }
  return { size, data };
}

export interface DrawStats {
  /** Draw calls before the present pass (pass 1 + sums + pass 2). */
  passes: number;
}

interface Tex {
  t: WebGLTexture;
  w: number;
  h: number;
}

interface Target {
  fb: WebGLFramebuffer;
  tex: WebGLTexture[];
  /** One framebuffer per attachment (T4 draws the MRT layer target's A and B one at a time). */
  singles?: WebGLFramebuffer[];
}

type Prog = { p: WebGLProgram; u: Map<string, WebGLUniformLocation | null> };

/** Texture unit used only to create and upload textures (passes sample units 0 … 6). */
const SCRATCH_UNIT = 7;

const CTX_ATTRS: WebGLContextAttributes = {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  powerPreference: "high-performance",
};

/** The WebGL2 compositor (see the file comment). */
export class Compositor {
  readonly renderer: string;
  readonly software: boolean;
  /** Float render targets (EXT_color_buffer_float): without them Blur / Whip draw as Crossfade. */
  readonly sums: boolean;
  private w = 0;
  private h = 0;
  private texs = new Map<TexId, Tex>();
  private nextTex = 1;
  private layers: Target | null = null;
  private out: Target | null = null;
  private pre: Target[] = [];
  private lut: WebGLTexture;
  private lutLen = 0;
  private last: WebGLTexture | null = null;
  private lastFb: WebGLFramebuffer | null = null;
  private vao: WebGLVertexArrayObject;
  private progs: { layer: Prog; trans: Prog; prefixBlur: Prog; prefixWhip: Prog; prefixNext: Prog; present: Prog };
  private lostFlag = false;
  private fxT: Target[] = [];
  private midT: Target | null = null;
  private sumT: Target | null = null;
  private progs4: { layer: Prog; fx: Prog; blurH: Prog; blurV: Prog } | null = null;
  private curves = new Map<string, WebGLTexture>();
  private looks = new Map<string, { tex: WebGLTexture; size: number }>();

  private constructor(
    readonly gl: WebGL2RenderingContext,
    readonly canvas: HTMLCanvasElement | OffscreenCanvas,
  ) {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    this.renderer = String((dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? "");
    this.software = isSoftwareRenderer(this.renderer);
    this.sums = gl.getExtension("EXT_color_buffer_float") !== null;
    this.vao = gl.createVertexArray()!;
    this.progs = {
      layer: this.program(LAYER_FS),
      trans: this.program(TRANS_FS),
      prefixBlur: this.program(prefixFs("blur")),
      prefixWhip: this.program(prefixFs("whip")),
      prefixNext: this.program(prefixFs("next")),
      present: this.program(PRESENT_FS),
    };
    this.lut = this.makeTex(gl.R32F, 1, 2, gl.RED, gl.FLOAT, gl.NEAREST);
  }

  /** A compositor on `canvas`, or null (no WebGL2, or the shaders do not compile). */
  static create(canvas: HTMLCanvasElement | OffscreenCanvas, opts: { preserve?: boolean } = {}): Compositor | null {
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2", { ...CTX_ATTRS, preserveDrawingBuffer: !!opts.preserve }) as WebGL2RenderingContext | null;
    } catch {
      gl = null;
    }
    if (!gl) return null;
    try {
      return new Compositor(gl, canvas);
    } catch (e) {
      console.warn("preview: WebGL compositor unavailable", e);
      return null;
    }
  }

  /** The context was lost (a restore needs a new compositor). */
  get lost(): boolean {
    return this.lostFlag || this.gl.isContextLost();
  }

  markLost(): void {
    this.lostFlag = true;
  }

  get size(): { w: number; h: number } {
    return { w: this.w, h: this.h };
  }

  /** Sets the output size (canvas backing and every target). */
  setSize(w: number, h: number): void {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.freeTargets();
  }

  /** A new, empty texture. */
  texture(): TexId {
    const gl = this.gl;
    const id = this.nextTex++;
    this.texs.set(id, { t: this.makeTex(gl.RGBA8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR), w: 1, h: 1 });
    return id;
  }

  /** Size of a texture's last upload. */
  texSize(id: TexId): { w: number; h: number } | null {
    const t = this.texs.get(id);
    return t ? { w: t.w, h: t.h } : null;
  }

  /**
   * Uploads a picture (a video element's current frame, an image, a canvas, raw pixels) with the
   * UNPACK flags set first. Throws what texImage2D throws (a SecurityError for a cross-origin video
   * without CORS: the caller switches to the DOM path).
   */
  upload(id: TexId, src: TexImageSource | RawPixels): { w: number; h: number } {
    const gl = this.gl;
    const t = this.texs.get(id);
    if (!t) throw new Error(`no texture ${id}`);
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, t.t);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if ("data" in src && !(typeof ImageData !== "undefined" && src instanceof ImageData)) {
      const raw = src as RawPixels;
      const ch = raw.channels ?? 4;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      const data = raw.data instanceof Uint8Array ? raw.data : new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
      gl.texImage2D(gl.TEXTURE_2D, 0, ch === 3 ? gl.RGB8 : gl.RGBA8, raw.w, raw.h, 0, ch === 3 ? gl.RGB : gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      t.w = raw.w;
      t.h = raw.h;
    } else {
      const el = src as TexImageSource;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, el);
      const d = sourceSize(el);
      t.w = d.w;
      t.h = d.h;
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { w: t.w, h: t.h };
  }

  deleteTexture(id: TexId): void {
    const t = this.texs.get(id);
    if (!t) return;
    this.gl.deleteTexture(t.t);
    this.texs.delete(id);
  }

  /**
   * Draws one frame into the targets and, unless `present` is false, onto the canvas. A frame of
   * plain layers (T3: one clip, or two and a transition) takes T3's passes unchanged; anything with
   * T4 parts (a box, turn, opacity, corners, colour, layers over MEDIA 1, effects) takes {@link drawT4}.
   */
  draw(frame: DrawFrame, opts: { present?: boolean } = {}): DrawStats {
    const gl = this.gl;
    if (this.w < 1 || this.h < 1) this.setSize(this.canvas.width, this.canvas.height);
    const W = this.w;
    const H = this.h;
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, W, H);
    let passes = 0;
    const t3 = !frame.over?.length && !frame.fx?.length && frame.layers.length <= 2 && frame.layers.every(isPlain);
    if (!t3) passes = this.drawT4(frame, W, H);
    else {
      const L = this.layerTarget();
      // Pass 1: the layers.
      const lp = this.progs.layer;
      gl.useProgram(lp.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, L.fb);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      const la = frame.layers[0] ?? { tex: null };
      const lb = frame.layers[1] ?? { tex: null };
      this.bindLayer(lp, "A", 0, la, W, H);
      this.bindLayer(lp, "B", 1, lb, W, H);
      gl.uniform2f(this.loc(lp, "u_size"), W, H);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      passes++;
      this.last = L.tex[0];
      this.lastFb = L.fb;
      const tr = frame.trans;
      if (tr && frame.layers.length >= 2) passes += this.runTrans(L, tr, W, H);
    }
    if (opts.present !== false) this.present();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { passes };
  }

  /** The transition passes on the layer target's A and B (T3: prefix sums when needed, then the uber-shader). */
  private runTrans(L: Target, tr: { kind: string; k: number; n: number }, W: number, H: number): number {
    const gl = this.gl;
    let passes = 0;

    let u = transUniforms(tr.kind, tr.k, tr.n, W, H);
    if (u.sums !== "none" && !this.sums) u = transUniforms("fade", tr.k, tr.n, W, H);
    let sums: Target | null = null;
    if (u.sums !== "none") {
      // Pass 3: row prefix sums, the first pass reading the layers (its own compiled variant).
      const first = u.sums === "slide" ? this.progs.prefixWhip : this.progs.prefixBlur;
      const nextP = this.progs.prefixNext;
      const n = Math.max(1, prefixPasses(W));
      let stride = 1;
      let prev: Target | null = null;
      for (let i = 0; i < n; i++) {
        const pp = prev ? nextP : first;
        gl.useProgram(pp.p);
        if (!prev) this.bindFetch(pp, L, u, W, H);
        else {
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, prev.tex[0]);
          gl.activeTexture(gl.TEXTURE3);
          gl.bindTexture(gl.TEXTURE_2D, prev.tex[1]);
          gl.uniform1i(this.loc(pp, "u_P0"), 2);
          gl.uniform1i(this.loc(pp, "u_P1"), 3);
        }
        const dst = this.prefixTarget(i % 2);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        gl.uniform1i(this.loc(pp, "u_stride"), stride);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        passes++;
        prev = dst;
        stride *= PREFIX_RADIX;
      }
      sums = prev;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    // Pass 2: the transition.
    const tp = this.progs.trans;
    const O = this.outTarget();
    gl.useProgram(tp.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, O.fb);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    this.bindFetch(tp, L, u, W, H);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, sums ? sums.tex[0] : null);
    gl.uniform1i(this.loc(tp, "u_SA"), 4);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, sums ? sums.tex[1] : null);
    gl.uniform1i(this.loc(tp, "u_SB"), 5);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    if (u.lut) this.uploadLut(u.lut);
    gl.uniform1i(this.loc(tp, "u_lut"), 6);
    gl.uniform1i(this.loc(tp, "u_op"), u.op);
    gl.uniform1f(this.loc(tp, "u_p"), u.p);
    gl.uniform1f(this.loc(tp, "u_w"), u.w);
    gl.uniform1f(this.loc(tp, "u_s1"), u.s1);
    gl.uniform1f(this.loc(tp, "u_s2"), u.s2);
    gl.uniform3f(this.loc(tp, "u_bgA"), ...u.bgA);
    gl.uniform3f(this.loc(tp, "u_bgB"), ...u.bgB);
    gl.uniform1i(this.loc(tp, "u_grays"), u.grays);
    gl.uniform3f(this.loc(tp, "u_flash"), ...u.flash);
    gl.uniform1i(this.loc(tp, "u_phase"), u.phase);
    gl.uniform1f(this.loc(tp, "u_cz"), u.cz);
    gl.uniform1f(this.loc(tp, "u_cq"), u.cq);
    gl.uniform1f(this.loc(tp, "u_roff"), u.roff);
    gl.uniform1i(this.loc(tp, "u_size"), u.size);
    gl.uniform1i(this.loc(tp, "u_rx"), u.rx);
    gl.uniform1i(this.loc(tp, "u_ry"), u.ry);
    gl.uniform1i(this.loc(tp, "u_swap"), u.swap);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    passes++;
    for (const unit of [gl.TEXTURE4, gl.TEXTURE5, gl.TEXTURE6]) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    this.last = O.tex[0];
    this.lastFb = O.fb;
    return passes;
  }

  /**
   * T4 frame (docs/05 §9.1): each side composited over black with blending (no transition: every
   * layer, bottom to top, then `over`; a transition: A = layers[0], B = layers[1]; an edge fade puts
   * `over` into the faded side), the transition when there is one, `over` on top of it otherwise,
   * then the effects in order.
   */
  private drawT4(frame: DrawFrame, W: number, H: number): number {
    const gl = this.gl;
    const L = this.layerTarget();
    const [fbA, fbB] = this.singleFbs(L);
    const tr = frame.trans && frame.layers.length >= 2 ? frame.trans : null;
    const over = frame.over ?? [];
    const edge = tr ? (frame.edge ?? 0) : 0;
    let sideA = tr ? [frame.layers[0]] : [...frame.layers, ...over];
    let sideB = tr ? [frame.layers[1]] : [];
    if (edge === 1) sideB = [...sideB, ...over];
    if (edge === 2) sideA = [...sideA, ...over];
    let passes = this.stack(fbA, sideA, W, H, true);
    this.last = L.tex[0];
    this.lastFb = fbA;
    if (tr) {
      passes += this.stack(fbB, sideB, W, H, true);
      passes += this.runTrans(L, tr, W, H);
      if (!edge && over.length && this.lastFb) passes += this.stack(this.lastFb, over, W, H, false);
    }
    passes += this.runFx(frame.fx ?? [], W, H);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, W, H);
    return passes;
  }

  /** Draws the last result onto the canvas (rows flipped). */
  present(): void {
    const gl = this.gl;
    if (!this.last) return;
    const pp = this.progs.present;
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.w, this.h);
    gl.useProgram(pp.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.last);
    gl.uniform1i(this.loc(pp, "u_src"), 0);
    gl.uniform2i(this.loc(pp, "u_dim"), this.w, this.h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** The last target's pixels, RGBA, row 0 = picture top (no flip: the harness reads these). */
  read(): Uint8Array {
    const gl = this.gl;
    const out = new Uint8Array(this.w * this.h * 4);
    if (!this.lastFb) return out;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.lastFb);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  /** Waits for the GPU (timing in the harness). */
  finish(): void {
    this.gl.finish();
  }

  dispose(): void {
    const gl = this.gl;
    for (const t of this.texs.values()) gl.deleteTexture(t.t);
    this.texs.clear();
    this.freeTargets();
    gl.deleteTexture(this.lut);
    for (const pr of Object.values(this.progs)) gl.deleteProgram(pr.p);
    for (const pr of Object.values(this.progs4 ?? {})) gl.deleteProgram(pr.p);
    for (const t of this.curves.values()) gl.deleteTexture(t);
    for (const l of this.looks.values()) gl.deleteTexture(l.tex);
    this.curves.clear();
    this.looks.clear();
    gl.deleteVertexArray(this.vao);
  }

  /** Uploads a look's cube as an RGBA32F 3D texture (layers then use it by id). */
  setLook(id: string, cube: Cube): void {
    const gl = this.gl;
    const S = cube.size;
    const rgba = new Float32Array(S * S * S * 4);
    for (let i = 0, j = 0; i < S * S * S; i++) {
      rgba[j++] = cube.data[3 * i];
      rgba[j++] = cube.data[3 * i + 1];
      rgba[j++] = cube.data[3 * i + 2];
      rgba[j++] = 1;
    }
    const old = this.looks.get(id);
    const t = old?.tex ?? gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT);
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA32F, S, S, S, 0, gl.RGBA, gl.FLOAT, rgba);
    gl.bindTexture(gl.TEXTURE_3D, null);
    this.looks.set(id, { tex: t, size: S });
  }

  /** Whether a look's cube is uploaded. */
  hasLook(id: string): boolean {
    return this.looks.has(id);
  }

  private t4(): { layer: Prog; fx: Prog; blurH: Prog; blurV: Prog } {
    return (this.progs4 ??= { layer: this.program(LAYER2_FS), fx: this.program(FX_FS), blurH: this.program(BLURH_FS), blurV: this.program(BLURV_FS) });
  }

  private singleFbs(t: Target): WebGLFramebuffer[] {
    const gl = this.gl;
    if (!t.singles) {
      t.singles = t.tex.map((tex) => {
        const fb = gl.createFramebuffer()!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        return fb;
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    return t.singles;
  }

  /** Draws layers bottom to top into `fb` with blending (after clearing it to black when `clear`). */
  private stack(fb: WebGLFramebuffer, layers: DrawLayer[], W: number, H: number, clear: boolean): number {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, W, H);
    if (clear) {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    let passes = 0;
    const pr = this.t4().layer;
    gl.useProgram(pr.p);
    // Every sampler gets its own unit even when unused: a sampler3D left on unit 0 with u_tex is an error.
    gl.uniform1i(this.loc(pr, "u_tex"), 0);
    gl.uniform1i(this.loc(pr, "u_curves"), 1);
    gl.uniform1i(this.loc(pr, "u_lut"), 2);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    for (const l of layers) {
      const t = l.tex === null ? undefined : this.texs.get(l.tex);
      if (!t) continue;
      const c = l.crop ?? { x: 0, y: 0, w: t.w, h: t.h };
      const r = l.rect ?? { x: 0, y: 0, w: W, h: H };
      const rot = ((l.rot ?? 0) * Math.PI) / 180;
      const whole = r.x === 0 && r.y === 0 && r.w === W && r.h === H && !rot;
      const exact = whole && c.w === W && c.h === H && Number.isInteger(c.x) && Number.isInteger(c.y);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t.t);
      gl.uniform1i(this.loc(pr, "u_tex"), 0);
      gl.uniform1i(this.loc(pr, "u_mode"), exact ? 2 : 1);
      gl.uniform4f(this.loc(pr, "u_uv"), c.x / t.w, c.y / t.h, c.w / t.w, c.h / t.h);
      gl.uniform4f(this.loc(pr, "u_uvClamp"), (c.x + 0.5) / t.w, (c.y + 0.5) / t.h, (c.x + c.w - 0.5) / t.w, (c.y + c.h - 0.5) / t.h);
      gl.uniform2i(this.loc(pr, "u_off"), Math.round(c.x), Math.round(c.y));
      gl.uniform4f(this.loc(pr, "u_rect"), r.x, r.y, r.w, r.h);
      gl.uniform2f(this.loc(pr, "u_rot"), Math.cos(rot), Math.sin(rot));
      gl.uniform1f(this.loc(pr, "u_alpha"), Math.trunc(255 * Math.min(1, Math.max(0, l.op ?? 1))) / 255);
      gl.uniform1f(this.loc(pr, "u_radius"), (l.radius ?? 0) * Math.min(r.w, r.h));
      let mode = 0;
      if (l.color) {
        mode = 1;
        const curves = this.curveTex(l.color); // first: it binds on the scratch unit
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, curves);
        gl.uniform1i(this.loc(pr, "u_curves"), 1);
        const look = l.color.look ? this.looks.get(l.color.look) : undefined;
        if (look) {
          mode = 2;
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_3D, look.tex);
          gl.uniform1i(this.loc(pr, "u_lut"), 2);
          gl.uniform1i(this.loc(pr, "u_lutSize"), look.size);
          gl.uniform1f(this.loc(pr, "u_strength"), l.color.strength);
        }
      }
      gl.uniform1i(this.loc(pr, "u_color"), mode);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      passes++;
    }
    gl.disable(gl.BLEND);
    for (const [unit, target] of [[gl.TEXTURE0, gl.TEXTURE_2D], [gl.TEXTURE1, gl.TEXTURE_2D], [gl.TEXTURE2, gl.TEXTURE_3D]] as const) {
      gl.activeTexture(unit);
      gl.bindTexture(target, null);
    }
    return passes;
  }

  /** The R32F 256 × 10 lookup rows of a colour (cached by its numbers). */
  private curveTex(c: PlanColor): WebGLTexture {
    const key = `${c.expr ?? ""}|${(c.mix ?? []).join(",")}`;
    const have = this.curves.get(key);
    if (have) return have;
    const gl = this.gl;
    if (this.curves.size >= 32) {
      for (const t of this.curves.values()) gl.deleteTexture(t);
      this.curves.clear();
    }
    const t = this.makeTex(gl.R32F, 256, 10, gl.RED, gl.FLOAT, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 10, gl.RED, gl.FLOAT, curveRows(c));
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.curves.set(key, t);
    return t;
  }

  /** The effects in order, each from the last result into a ping-pong target. */
  private runFx(fx: DrawFx[], W: number, H: number): number {
    const gl = this.gl;
    let passes = 0;
    for (const f of fx) {
      const src = this.last;
      if (!src) break;
      const dst = this.fxTarget(this.fxT[0]?.tex[0] === src ? 1 : 0);
      if (f.fx === "shake" || f.fx === "rgbSplit") {
        if (f.fx === "rgbSplit" && f.d === 0) continue;
        const pr = this.t4().fx;
        gl.useProgram(pr.p);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.viewport(0, 0, W, H);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, src);
        const linear = f.fx === "shake";
        if (linear) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }
        gl.uniform1i(this.loc(pr, "u_src"), 0);
        gl.uniform1i(this.loc(pr, "u_op"), f.fx === "shake" ? FXOP.SHAKE : FXOP.RGB);
        gl.uniform2i(this.loc(pr, "u_dim"), W, H);
        gl.uniform2f(this.loc(pr, "u_big"), f.fx === "shake" ? f.sw : W, f.fx === "shake" ? f.sh : H);
        gl.uniform2f(this.loc(pr, "u_off"), f.fx === "shake" ? f.x : 0, f.fx === "shake" ? f.y : 0);
        gl.uniform1i(this.loc(pr, "u_d"), f.fx === "rgbSplit" ? Math.round(f.d) : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (linear) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        passes++;
      } else {
        // Blur and glow need float targets for the exact box sums; without them they are left out.
        if (!this.sums) continue;
        const r = Math.round(f.r);
        if (r < 1 || (f.fx === "glow" && !(f.amount > 0))) continue;
        const rx = Math.min(r, Math.floor(W / 2));
        const ry = Math.min(r, Math.floor(H / 2));
        const mid = (this.midT ??= this.target(1, false));
        const glow = f.fx === "glow";
        passes += this.box(src, glow ? 2 : 0, mid, 0, rx, ry, W, H, glow ? f.t : 0, null, 0);
        passes += this.box(mid.tex[0], 1, dst, glow ? 2 : 1, rx, ry, W, H, 0, glow ? src : null, glow ? f.amount : 0);
      }
      this.last = dst.tex[0];
      this.lastFb = dst.fb;
    }
    return passes;
  }

  /** One avgblur (H sums then V floor) from `src` (in mode) into `dst` (out mode). */
  private box(src: WebGLTexture, inMode: number, dst: Target, outMode: number, rx: number, ry: number, W: number, H: number, t: number, orig: WebGLTexture | null, amount: number): number {
    const gl = this.gl;
    const sum = (this.sumT ??= this.target(1, true));
    const ph = this.t4().blurH;
    gl.useProgram(ph.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sum.fb);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, W, H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(this.loc(ph, "u_src"), 0);
    gl.uniform1i(this.loc(ph, "u_in"), inMode);
    gl.uniform1i(this.loc(ph, "u_r"), rx);
    gl.uniform1f(this.loc(ph, "u_t"), t);
    gl.uniform2i(this.loc(ph, "u_dim"), W, H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const pv = this.t4().blurV;
    gl.useProgram(pv.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sum.tex[0]);
    gl.uniform1i(this.loc(pv, "u_sums"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, orig);
    gl.uniform1i(this.loc(pv, "u_orig"), 1);
    gl.uniform1i(this.loc(pv, "u_out"), outMode);
    gl.uniform1i(this.loc(pv, "u_r"), ry);
    gl.uniform1i(this.loc(pv, "u_rx"), rx);
    gl.uniform1f(this.loc(pv, "u_amount"), amount);
    gl.uniform2i(this.loc(pv, "u_dim"), W, H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return 2;
  }

  private fxTarget(i: number): Target {
    return (this.fxT[i] ??= this.target(1, false));
  }

  // --- internals -------------------------------------------------------------------------------

  private program(fs: string): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram()!;
    const v = sh(gl.VERTEX_SHADER, VERT);
    const f = sh(gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`program: ${gl.getProgramInfoLog(p)}`);
    return { p, u: new Map() };
  }

  private loc(pr: Prog, name: string): WebGLUniformLocation | null {
    if (!pr.u.has(name)) pr.u.set(name, this.gl.getUniformLocation(pr.p, name));
    return pr.u.get(name) ?? null;
  }

  private makeTex(internal: number, w: number, h: number, format: number, type: number, filter: number): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    // A scratch unit: binding here must never leave a render target on a unit a pass samples.
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return t;
  }

  private target(count: number, float: boolean): Target {
    const gl = this.gl;
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const tex: WebGLTexture[] = [];
    for (let i = 0; i < count; i++) {
      const t = float
        ? this.makeTex(gl.RGBA32F, this.w, this.h, gl.RGBA, gl.FLOAT, gl.NEAREST)
        : this.makeTex(gl.RGBA8, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      tex.push(t);
    }
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (st !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) throw new Error(`framebuffer incomplete (${st})`);
    return { fb, tex };
  }

  private layerTarget(): Target {
    return (this.layers ??= this.target(2, false));
  }

  private outTarget(): Target {
    return (this.out ??= this.target(1, false));
  }

  private prefixTarget(i: number): Target {
    return (this.pre[i] ??= this.target(2, true));
  }

  private freeTargets(): void {
    const gl = this.gl;
    for (const t of [this.layers, this.out, ...this.pre, ...this.fxT, this.midT, this.sumT]) {
      if (!t) continue;
      for (const x of t.tex) gl.deleteTexture(x);
      gl.deleteFramebuffer(t.fb);
      for (const fb of t.singles ?? []) gl.deleteFramebuffer(fb);
    }
    this.layers = null;
    this.out = null;
    this.pre = [];
    this.fxT = [];
    this.midT = null;
    this.sumT = null;
    this.last = null;
    this.lastFb = null;
  }

  private bindLayer(pr: Prog, side: "A" | "B", unit: number, l: DrawLayer, W: number, H: number): void {
    const gl = this.gl;
    const t = l.tex === null ? undefined : this.texs.get(l.tex);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t ? t.t : null);
    gl.uniform1i(this.loc(pr, `u_tex${side}`), unit);
    if (!t) {
      gl.uniform1i(this.loc(pr, `u_mode${side}`), 0);
      return;
    }
    const c = l.crop ?? { x: 0, y: 0, w: t.w, h: t.h };
    const exact = c.w === W && c.h === H && Number.isInteger(c.x) && Number.isInteger(c.y);
    gl.uniform1i(this.loc(pr, `u_mode${side}`), exact ? 2 : 1);
    gl.uniform4f(this.loc(pr, `u_uv${side}`), c.x / t.w, c.y / t.h, c.w / t.w, c.h / t.h);
    gl.uniform2i(this.loc(pr, `u_off${side}`), Math.round(c.x), Math.round(c.y));
  }

  private bindFetch(pr: Prog, L: Target, u: TransUniforms, W: number, H: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, L.tex[0]);
    gl.uniform1i(this.loc(pr, "u_A"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, L.tex[1]);
    gl.uniform1i(this.loc(pr, "u_B"), 1);
    gl.uniform2i(this.loc(pr, "u_dim"), W, H);
    gl.uniform1i(this.loc(pr, "u_axis"), u.axis);
    gl.uniform1i(this.loc(pr, "u_z"), u.z);
    gl.uniform1i(this.loc(pr, "u_flip"), u.flip);
  }

  private uploadLut(lut: Float32Array): void {
    const gl = this.gl;
    const len = lut.length / 2;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    if (len !== this.lutLen) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, len, 2, 0, gl.RED, gl.FLOAT, lut);
      this.lutLen = len;
    } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, len, 2, gl.RED, gl.FLOAT, lut);
  }
}

/** The pixel size of an upload source. */
function sourceSize(el: TexImageSource): { w: number; h: number } {
  const v = el as HTMLVideoElement;
  if (typeof v.videoWidth === "number" && v.videoWidth > 0) return { w: v.videoWidth, h: v.videoHeight };
  const i = el as HTMLImageElement;
  if (typeof i.naturalWidth === "number" && i.naturalWidth > 0) return { w: i.naturalWidth, h: i.naturalHeight };
  const vf = el as VideoFrame;
  if (typeof vf.displayWidth === "number") return { w: vf.displayWidth, h: vf.displayHeight };
  const c = el as { width: number; height: number };
  return { w: c.width, h: c.height };
}
