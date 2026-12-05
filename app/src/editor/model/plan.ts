/**
 * The render plan (docs/05 §8.3, T4: §9.1 "Plan"): ONE pure function turns the project into the
 * description both renderers read and nothing else. The live preview (preview/gl.ts, WebGL) draws it
 * frame by frame; the montage export (engine timeline.py, FFmpeg) builds its graph from the same
 * JSON. Every rule that decides what a frame shows lives here, so the two can only differ by maths,
 * which the parity tests measure (docs/05 §8.9).
 *
 * - **Picture (v2, T4):** every visible picture item (media or still) at a frame is a layer, bottom
 *   (MEDIA 1) to top. A layer that fills the frame opaquely (no transform, keys, crop or corners)
 *   hides everything under it, so those are left out (a T3 project gives T3's one layer). `clip`
 *   spans hold `layers[]`. Inside a MEDIA 1 transition window the span is `trans` with `a` / `b` (the
 *   MEDIA 1 items) and `over[]` (the layers above MEDIA 1). The renderers composite `a` and `b` each
 *   over black, run the transition, then draw `over` on top; for an **edge fade** (`params.edge`,
 *   a / b "black") `over` is composited into the faded side first, so the whole picture fades
 *   (§9.1). `k = f − w0` always counts from the window start.
 * - **Layer pipeline:** crop → colour → transform → composite. `crop` is the SOURCE rectangle shown
 *   (whole source px): the format crop, or the item's own crop of the whole source. `tf` (when the
 *   layer does not just fill the frame) places it in OUTPUT px, quantised to the export's integers:
 *   x / y = top-left of the unrotated w × h box, rot = degrees clockwise about the box centre,
 *   op = opacity. Each of x, y, w, h, rot, op is a number, or a per-frame array (index f − f0) when it
 *   moves inside the span. At scale 1 a layer without its own crop fills the frame (T3); a cropped
 *   one is fitted inside the frame keeping its aspect ({@link layerBase}).
 * - **Colour** ({@link colorPlan}): `expr` = the lutrgb expression of exposure + contrast (the value
 *   truncated like lutrgb's `(int)`), `mix` = colorchannelmixer saturation rows (BT.709 weights), then
 *   `look` (data/looks/<id>.cube, lut3d trilinear) blended at `strength` (blend normal, top = the
 *   look branch, truncated).
 * - **Ramps:** a ramped layer carries `ramp` (its points) and `srcFrames`: the source frame index of
 *   every span frame (timeMap.srcFrames), the frame-pick list both renderers use. A still carries
 *   `still: true`; it shows source frame srcFrameOf(srcIn) for its whole length.
 * - **Effects:** `fx[]` per span, applied in order to the composited picture (never to graphics):
 *   shake (scale to sw × sh, crop W × H at x, y), blur (avgblur r twice), glow (highlights over t,
 *   avgblur r twice, luma add at amount), rgbSplit (red right / blue left by d px). Numbers in output
 *   px; per-frame arrays where keyed (see {@link FxSpan}).
 * - **Progress, matching xfade:** {@link xfadeP} = fround(1 − fround(k / n)), k = 0 … n − 1.
 * - **Source time and frame:** srcTime = timeMap.srcTimeAt (constant speed: srcIn + (f − f0) × speed
 *   × den / num); srcFrame = floor(srcTime × num / den + 1e−6), or srcFrames[f − f0] on a ramp. The
 *   paused preview seeks to (srcFrame + 0.5) frames; the export picks the same frame.
 * - **Overlay:** one span per visible text or sticker, `z` = track order then start, with that
 *   format's placement (16:9: x, y, size; 9:16: at916 or the derived one).
 * - **Audio (one sound rule, §9):** a media item's mixed sound (`src: "mix"`, voice-bearing) plays only
 *   when its speed is 1 everywhere (timeMap.isVarispeed false), unmuted, volume > 0, on a visible
 *   track. A varispeed item instead gets a `src: "game"` span: the game-only track played varispeed
 *   (pitch follows speed) when the recording has one; silence otherwise. Under a transition a's sound
 *   runs into its tail and b's starts early, equal power over the window (ffmpeg `qsin`).
 * - **Audio v4 (T5, §9.2):** an audio item's span carries its own fades (`fadeIn` / `fadeOut`, qsin)
 *   and `env`: its volume line + duck as dB breakpoints (audio.gainEnvelope, linear in dB between
 *   them, held past the ends), so gain × env × fades = audio.gainAt. An imported file or SFX carries
 *   `origin` ("file" / "sfx") and `clip` = the asset id; `srcIn` is seconds into that file. Missing
 *   files are left out (silent). An imported video's sound off speed 1 is muted (no game track).
 *
 * JSON-serialisable: numbers, strings, plain objects and arrays only.
 */
import { duckEnvelope, envDbAt, gainEnvelope, isMissing, type DbPoint } from "./audio";
import { placementFor } from "./captions";
import { CATALOG, transitionKind } from "./catalog";
import { evalProp, evalTransform } from "./keys";
import { compareTracks, itemEnd, mainTrack, projectFrames } from "./ops";
import { hasRamp, isVarispeed, speedAt, srcFrames as rampFrames, srcTimeAt } from "./timeMap";
import { edgeWindows, mainOrder, transitionWindow } from "./transitions";
import type { Aspect, AudioItem, ColorAdjust, Ctx, EffectItem, MediaItem, PictureItem, Project, RampPoint, Rate, StickerItem, TextItem, Track } from "./types";

/** v2 = T4 (layers[], over, tf, colour, ramps, stills, fx, game sounds). */
export const PLAN_VERSION = 2 as const;

/** A rectangle in whole SOURCE pixels. */
export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A plan number: one value for the whole span, or one per span frame (index f − f0). */
export type Num = number | number[];

/** A layer's place in OUTPUT px (see the file comment). */
export interface LayerTf {
  x: Num;
  y: Num;
  w: Num;
  h: Num;
  /** Degrees, clockwise, about the box centre. */
  rot: Num;
  /** 0 … 1; the renderers use trunc(255 × op) as alpha (lutyuv a = val × op). */
  op: Num;
}

/** A layer's colour, ready for the filters (see {@link colorPlan}). */
export interface PlanColor {
  /** lutrgb r = g = b = expr (exposure + contrast), or null. */
  expr: string | null;
  /** colorchannelmixer rr rg rb gr gg gb br bg bb (saturation), or null. */
  mix: number[] | null;
  /** Look id (data/looks/<id>.cube), or null. */
  look: string | null;
  /** Look strength 0 … 1 (blend all_opacity, top = the look branch). */
  strength: number;
}

/** One picture layer (see the file comment). */
export interface Layer {
  item: string;
  clip: string;
  /** VOD seconds shown at the span's f0 (a still: the second it holds). */
  srcIn: number;
  /** Constant speed (a ramp's last constant speed; 1 for a still). */
  speed: number;
  /** The source rectangle shown. */
  crop: Crop;
  still?: true;
  ramp?: RampPoint[];
  /** Ramp only: the source frame of each span frame. */
  srcFrames?: number[];
  /** Absent: the crop fills the frame, opaque (T3). */
  tf?: LayerTf;
  /** Rounded corners, a share of the box's shorter side (0 … 0.5). */
  radius?: number;
  color?: PlanColor;
  /**
   * v4 (T5): an imported video or image (`clip` = the asset id, `srcIn` seconds into that file). The
   * crop stays in recording px: both renderers stretch the file to the recording's size first.
   */
  origin?: "file";
}

/** An effect for a span (numbers in output px; see the file comment). */
export type FxSpan =
  | { fx: "shake"; item: string; sw: number; sh: number; x: Num; y: Num }
  | { fx: "blur"; item: string; r: Num }
  | { fx: "glow"; item: string; r: number; t: number; amount: Num }
  | { fx: "rgbSplit"; item: string; d: Num };

/** Black frames (a gap, or nothing visible). */
export interface BlackSpan {
  t: "black";
  f0: number;
  f1: number;
  fx?: FxSpan[];
}
/** Layers shown as they are, bottom to top. */
export interface ClipSpan {
  t: "clip";
  f0: number;
  f1: number;
  layers: Layer[];
  fx?: FxSpan[];
}
/** A part of a transition window [w0, w0 + n): frame f is window frame k = f − w0. */
export interface TransSpan {
  t: "trans";
  f0: number;
  f1: number;
  w0: number;
  n: number;
  /** A catalog transition kind id ("fade" for the edge fades). */
  kind: string;
  a: Layer | "black";
  b: Layer | "black";
  /** Layers above MEDIA 1, bottom to top (drawn over the result; edge fades: into the faded side). */
  over: Layer[];
  /** Kind-specific numbers: flash {pre, post}; whip {frac}; edge fades {edge: 1 in / 2 out}. */
  params: Record<string, number>;
  fx?: FxSpan[];
}
export type VSpan = BlackSpan | ClipSpan | TransSpan;

/** A text or sticker drawn by the app over the video, with this format's placement. */
export interface OSpan {
  item: string;
  kind: "text" | "sticker";
  f0: number;
  f1: number;
  z: number;
  x: number;
  y: number;
  /** Text: TextStyle.size units; sticker: its scale. */
  size: number;
}

/**
 * A sound: an item's clip from `srcIn` (VOD s at f0), at `gain`, faded in over the first `fadeIn`
 * frames and out over the last `fadeOut` along `curve`. `src` "mix" = the recording's mixed sound
 * (speed 1); "game" = the game-only track at `speed` / along `ramp` (pitch follows speed).
 */
export interface ASpan {
  item: string;
  clip: string;
  f0: number;
  f1: number;
  srcIn: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  curve: "qsin" | "cut";
  src: "mix" | "game";
  speed: number;
  ramp?: RampPoint[];
  /** v4: an imported file or SFX (`clip` is then the asset id, `srcIn` seconds into the file). */
  origin?: "file" | "sfx";
  /** v4: volume line + duck, dB breakpoints in timeline frames, linear in dB between (held past the ends). */
  env?: DbPoint[];
}

export interface PlanOut {
  aspect: Aspect;
  w: number;
  h: number;
}

export interface RenderPlan {
  v: typeof PLAN_VERSION;
  jobId: string;
  vodId: string;
  /** Recorded only, never checked (an export renders the snapshot it was given). */
  rev: number | null;
  /** = the project's exact rate: output rate = source rate. */
  rate: Rate;
  /** projectFrames. */
  frames: number;
  out: PlanOut;
  src: { w: number; h: number; isVfr: boolean };
  /** 9:16 fill: "crop" (layout A) or "blurFit" (layout C: layers fit the width; the renderers add the blurred fill). */
  fit: "crop" | "blurFit";
  /** Sorted, gap-free cover of [0, frames). */
  video: VSpan[];
  overlay: OSpan[];
  audio: ASpan[];
}

/** Options besides the project, ctx and output. */
export interface PlanOptions {
  rev?: number | null;
  /** 9:16 layout A crop centre (profile vertical.crop_x; 0.5 in both shipped profiles). */
  cropX?: number;
}

/** The recording size assumed when ctx has no vod row yet (only the crop depends on it). */
export const DEFAULT_SRC = Object.freeze({ w: 1920, h: 1080, isVfr: false });
/** 9:16 layout A crops the source to this aspect (render.py: h × out_w / out_h). */
const V916 = { w: 1080, h: 1920 };

/**
 * Effect scales (shared with the export, docs/05 §9.1): amount 1 means these shares of the output.
 * Shake: max offset = shake × W (and × H); blur: avgblur radius = blur × H; glow: radius glow × H;
 * RGB split: shift = rgbSplit × W.
 */
export const FX_SCALE = Object.freeze({ shake: 0.03, blur: 0.02, glow: 0.008, rgbSplit: 0.012 });
/** The shake's sine multiples of `freq` (x; y uses 1.07 × these). */
const SHAKE_MULT = [1, 1.93, 3.17] as const;

// --------------------------------------------------------------------------------------- numbers

/** xfade's progress for window frame k of n (vf_xfade.c: 1.f − (float)k / n), float32, clipped to [0, 1]. */
export function xfadeP(k: number, n: number): number {
  if (!(n > 0)) return 0;
  const p = Math.fround(1 - Math.fround(k / n));
  return p < 0 ? 0 : p > 1 ? 1 : p;
}

/** Python's round(): half to even (render.py's crop maths uses it). */
export function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r;
}

/** render.py `even()`: the nearest even number (half to even), at least 2. */
export function evenPy(x: number): number {
  return Math.max(2, roundHalfEven(x / 2) * 2);
}

const evenDown = (x: number) => Math.max(2, Math.floor(x / 2) * 2);

/**
 * The source crop for a format (whole, even source pixels):
 * - 9:16 = layout A of stages/render.py `video_chain`: cw = min(even(h × 1080 / 1920), even(w)),
 *   x = min(max(0, round((cropX × w − cw / 2) / 2) × 2), even(w) − cw), full height.
 * - 16:9 = the full source; a non-16:9 source is centre-cropped to 16:9.
 */
export function cropFor(aspect: Aspect, w: number, h: number, cropX = 0.5): Crop {
  const W = evenDown(w);
  const H = evenDown(h);
  if (aspect === "9x16") {
    const cw = Math.min(evenPy((h * V916.w) / V916.h), evenPy(w));
    const x = Math.min(Math.max(0, roundHalfEven((cropX * w - cw / 2) / 2) * 2), evenPy(w) - cw);
    return { x, y: 0, w: cw, h: H };
  }
  if (W * 9 === H * 16) return { x: 0, y: 0, w: W, h: H };
  if (W * 9 > H * 16) {
    const cw = Math.min(evenPy((H * 16) / 9), W);
    return { x: Math.max(0, roundHalfEven((W - cw) / 4) * 2), y: 0, w: cw, h: H };
  }
  const ch = Math.min(evenPy((W * 9) / 16), H);
  return { x: 0, y: Math.max(0, roundHalfEven((H - ch) / 4) * 2), w: W, h: ch };
}

/** The plan's rate: the project's exact one (a project without it: {fps, 1}). */
export function rateOfProject(p: Project): Rate {
  const r = p.rate;
  return r && r.num > 0 && r.den > 0 ? { num: r.num, den: r.den } : { num: p.fps, den: 1 };
}

const rateNum = (rate: Rate) => rate.num / rate.den;

/** VOD seconds an item shows at timeline frame f (also outside it: its handles; ramps through the time map). */
function srcAt(it: MediaItem | AudioItem, f: number, rate: Rate): number {
  if (it.kind === "media" && hasRamp(it)) return srcTimeAt(it, f - it.start, rateNum(rate));
  return it.srcIn + ((f - it.start) * it.speed * rate.den) / rate.num;
}

/** VOD seconds a layer shows at frame f of a span starting at f0 (f may be fractional while playing). */
export function layerTime(layer: Pick<Layer, "srcIn" | "speed"> & { ramp?: RampPoint[]; still?: true }, f0: number, f: number, rate: Rate): number {
  if (layer.still) return layer.srcIn;
  if (layer.ramp) return srcTimeAt({ srcIn: layer.srcIn, speed: layer.speed, ramp: layer.ramp }, f - f0, rateNum(rate));
  return layer.srcIn + ((f - f0) * layer.speed * rate.den) / rate.num;
}

/** The source frame a VOD second falls in: floor(t × num / den + 1e−6). */
export function srcFrameOf(t: number, rate: Rate): number {
  return Math.floor((t * rate.num) / rate.den + 1e-6);
}

/** Where the paused preview seeks for a source frame: half a frame in (VOD seconds). */
export function seekTimeOf(srcFrame: number, rate: Rate): number {
  return ((srcFrame + 0.5) * rate.den) / rate.num;
}

/** A plan number at span frame i (arrays: clamped to their ends). */
export function numAt(v: Num, i: number): number {
  if (typeof v === "number") return v;
  return v[Math.min(v.length - 1, Math.max(0, Math.floor(i)))] ?? 0;
}

/** A per-frame list as a plan number: one value when it never changes. */
function packNum(xs: number[]): Num {
  for (let i = 1; i < xs.length; i++) if (xs[i] !== xs[0]) return xs;
  return xs.length ? xs[0] : 0;
}

// --------------------------------------------------------------------------------------- colour

/** Shortest decimal that parses back to the same double (what ffmpeg's strtod then reads). */
const num = (x: number) => {
  const s = String(x);
  return s.includes("e") ? x.toFixed(12) : s;
};

/** BT.709 luma weights (the saturation mixer). */
export const LUMA709 = Object.freeze([0.2126, 0.7152, 0.0722] as const);

/**
 * A colour adjust as the filters take it (undefined when it changes nothing):
 * - expr: `clip((val*E-127.5)*C+127.5,0,255)`, E = 2^exposure, C = contrast (lutrgb, truncated);
 * - mix: rows of out = Y + s(c − Y), Y = BT.709 luma (colorchannelmixer, each term lrint'ed);
 * - look: the look id when strength > 0.
 */
export function colorPlan(c: ColorAdjust | undefined): PlanColor | undefined {
  if (!c) return undefined;
  const exposure = Number.isFinite(c.exposure) ? c.exposure : 0;
  const contrast = Number.isFinite(c.contrast) ? c.contrast : 1;
  const sat = Number.isFinite(c.saturation) ? c.saturation : 1;
  const strength = Math.min(1, Math.max(0, Number.isFinite(c.strength) ? c.strength : 1));
  const expr = exposure !== 0 || contrast !== 1 ? `clip((val*${num(2 ** exposure)}-127.5)*${num(contrast)}+127.5,0,255)` : null;
  let mix: number[] | null = null;
  if (sat !== 1) {
    const q = (x: number) => Math.round(x * 1e9) / 1e9;
    const row = (own: number) => LUMA709.map((k, i) => q(k * (1 - sat) + (i === own ? sat : 0)));
    mix = [...row(0), ...row(1), ...row(2)];
  }
  const look = c.look && strength > 0 ? c.look : null;
  if (!expr && !mix && !look) return undefined;
  return { expr, mix, look, strength: look ? strength : 1 };
}

/** The lutrgb expression's numbers back (E, C), or null. */
function exprNums(expr: string): [number, number] | null {
  const m = /^clip\(\(val\*([-0-9.e+]+)-127\.5\)\*([-0-9.e+]+)\+127\.5,0,255\)$/.exec(expr);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The 256-entry lutrgb table of a plan colour's expr: (int) of the double result, clipped to 0 … 255. */
export function colorCurve(expr: string | null): Uint8Array {
  const out = new Uint8Array(256);
  const n = expr ? exprNums(expr) : null;
  for (let v = 0; v < 256; v++) {
    if (!n) {
      out[v] = v;
      continue;
    }
    const r = Math.min(255, Math.max(0, (v * n[0] - 127.5) * n[1] + 127.5));
    out[v] = Math.trunc(r);
  }
  return out;
}

/** lrint (round half to even), as colorchannelmixer's 8-bit tables. */
export function lrint(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * colorchannelmixer's 8-bit tables of a plan colour's mix: 9 rows × 256, row 3o + i = lrint(v × m[3o + i]),
 * so out_o = clip(Σ_i table[3o + i][in_i], 0, 255). Null mix = identity rows.
 */
export function mixTables(mix: number[] | null): Int32Array {
  const m = mix ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const out = new Int32Array(9 * 256);
  for (let r = 0; r < 9; r++) for (let v = 0; v < 256; v++) out[r * 256 + v] = lrint(v * m[r]);
  return out;
}

/** A parsed .cube: size S and S³ RGB triples, red fastest (the file order). */
export interface Cube {
  size: number;
  data: Float32Array;
}

/** Parses a 3D .cube (LUT_3D_SIZE, DOMAIN 0 … 1 only); null when it is not one. */
export function parseCube(text: string): Cube | null {
  let size = 0;
  const vals: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^LUT_3D_SIZE\s/.test(line)) {
      size = Number(line.split(/\s+/)[1]);
      continue;
    }
    if (/^[A-Za-z_]/.test(line)) continue;
    const p = line.split(/\s+/).map(Number);
    if (p.length !== 3 || p.some((x) => !Number.isFinite(x))) return null;
    vals.push(p[0], p[1], p[2]);
  }
  if (!(size >= 2 && size <= 128) || vals.length !== size * size * size * 3) return null;
  return { size, data: Float32Array.from(vals) };
}

/**
 * ffmpeg lut3d trilinear on one 8-bit RGB pixel (vf_lut3d.c, float32): s = v × (1/255) × (S − 1),
 * prev = (int)s, next = min(prev + 1, S − 1), lerps along r, then g, then b, out = (int)(c × 255)
 * clipped. The shader (glsl.ts) does the same with 8 texelFetch.
 */
export function lut3dPixel(cube: Cube, r: number, g: number, b: number): [number, number, number] {
  const f = Math.fround;
  const S = cube.size;
  const max = f(S - 1);
  const k = f(1 / 255);
  const sc = (v: number) => Math.min(max, Math.max(0, f(f(v * k) * max)));
  const s = [sc(r), sc(g), sc(b)];
  const prev = s.map((x) => Math.trunc(x));
  const next = prev.map((x) => Math.min(x + 1, S - 1));
  const d = s.map((x, i) => f(x - prev[i]));
  const at = (ri: number, gi: number, bi: number) => {
    const o = (bi * S * S + gi * S + ri) * 3;
    return [cube.data[o], cube.data[o + 1], cube.data[o + 2]];
  };
  const lerp = (a: number[], c: number[], t: number) => a.map((x, i) => f(x + f(f(c[i] - x) * t)));
  const c00 = lerp(at(prev[0], prev[1], prev[2]), at(next[0], prev[1], prev[2]), d[0]);
  const c10 = lerp(at(prev[0], next[1], prev[2]), at(next[0], next[1], prev[2]), d[0]);
  const c01 = lerp(at(prev[0], prev[1], next[2]), at(next[0], prev[1], next[2]), d[0]);
  const c11 = lerp(at(prev[0], next[1], next[2]), at(next[0], next[1], next[2]), d[0]);
  const c0 = lerp(c00, c10, d[1]);
  const c1 = lerp(c01, c11, d[1]);
  const c = lerp(c0, c1, d[2]);
  const o = c.map((x) => Math.min(255, Math.max(0, Math.trunc(f(x * 255)))));
  return [o[0], o[1], o[2]];
}

/** The whole colour step on one 8-bit pixel (the CPU reference of the shader's colour step). */
export function colorPixel(c: PlanColor, rgb: [number, number, number], cube: Cube | null): [number, number, number] {
  const curve = colorCurve(c.expr);
  let v = rgb.map((x) => curve[x]) as [number, number, number];
  if (c.mix) {
    const t = mixTables(c.mix);
    v = [0, 1, 2].map((o) => Math.min(255, Math.max(0, t[3 * o * 256 + v[0]] + t[(3 * o + 1) * 256 + v[1]] + t[(3 * o + 2) * 256 + v[2]]))) as [number, number, number];
  }
  if (c.look && cube) {
    const l = lut3dPixel(cube, v[0], v[1], v[2]);
    const s = c.strength;
    v = [0, 1, 2].map((i) => Math.trunc(l[i] * s + v[i] * (1 - s))) as [number, number, number];
  }
  return v;
}

// ------------------------------------------------------------------------------------ geometry

/** Whether a picture item draws as T3 did: no transform, keys, crop or corners (fills the frame, opaque). */
function fillsFrame(it: PictureItem, fit: RenderPlan["fit"]): boolean {
  if (fit === "blurFit") return false;
  if (it.crop || (it.radius ?? 0) > 0) return false;
  if (it.kf && Object.values(it.kf).some((k) => k && k.length)) return false;
  const t = it.tf;
  return !t || (t.x === 0.5 && t.y === 0.5 && t.scale === 1 && t.rotation === 0 && t.opacity === 1);
}

/**
 * The source rect a picture item shows and its size at scale 1 in output px:
 * - no own crop: the format crop filling the frame (layout A as T3); blurFit: the whole source
 *   fitted inside the frame (to its width in 9:16);
 * - own crop: that share of the whole source (whole px), fitted inside the frame keeping its aspect.
 */
export function layerBase(it: Pick<PictureItem, "crop">, fit: RenderPlan["fit"], fmtCrop: Crop, src: { w: number; h: number }, out: PlanOut): { crop: Crop; w: number; h: number } {
  const c = it.crop;
  if (!c && fit !== "blurFit") return { crop: { ...fmtCrop }, w: out.w, h: out.h };
  const W = evenDown(src.w);
  const H = evenDown(src.h);
  let rect: Crop = { x: 0, y: 0, w: W, h: H };
  if (c) {
    const x = Math.round(c.l * W);
    const y = Math.round(c.t * H);
    rect = { x, y, w: Math.min(W - x, Math.max(2, Math.round((1 - c.r) * W) - x)), h: Math.min(H - y, Math.max(2, Math.round((1 - c.b) * H) - y)) };
  }
  const k = Math.min(out.w / rect.w, out.h / rect.h);
  return { crop: rect, w: rect.w * k, h: rect.h * k };
}

/** A picture item's layer for span [f0, f1). */
function layerOf(it: PictureItem, f0: number, f1: number, g: Geo): Layer {
  const { rate, out } = g;
  const base = layerBase(it, g.fit, g.fmtCrop, g.src, out);
  let layer: Layer;
  if (it.kind === "still") {
    layer = { item: it.id, clip: it.clipId, srcIn: it.srcAt, speed: 1, crop: base.crop, still: true };
  } else {
    layer = { item: it.id, clip: it.clipId, srcIn: srcAt(it, f0, rate), speed: it.speed, crop: base.crop };
    if (hasRamp(it)) {
      layer.ramp = it.ramp.map((q) => ({ src: q.src, speed: q.speed }));
      // timeMap.srcFrames from the item's start (a transition's handles lie before or after it).
      const r = rateNum(rate);
      layer.srcFrames = f0 >= it.start ? rampFrames(it, f1 - it.start, r).slice(f0 - it.start) : [];
      for (let f = f0; f < f1 && layer.srcFrames.length < f1 - f0; f++) layer.srcFrames.push(Math.floor(srcTimeAt(it, f - it.start, r) * r + 1e-6));
    }
  }
  if (!fillsFrame(it, g.fit)) {
    const cols = { x: [] as number[], y: [] as number[], w: [] as number[], h: [] as number[], rot: [] as number[], op: [] as number[] };
    for (let f = f0; f < f1; f++) {
      const t = evalTransform(it, f - it.start);
      // Even sizes (the engine's scale of a yuv420 picture; timeline.check_tf refuses odd ones).
      const w = Math.max(2, Math.round((base.w * t.scale) / 2) * 2);
      const h = Math.max(2, Math.round((base.h * t.scale) / 2) * 2);
      cols.w.push(w);
      cols.h.push(h);
      cols.x.push(Math.round(t.x * out.w - w / 2));
      cols.y.push(Math.round(t.y * out.h - h / 2));
      cols.rot.push(Math.round(t.rotation * 1e6) / 1e6);
      cols.op.push(Math.min(1, Math.max(0, t.opacity)));
    }
    layer.tf = { x: packNum(cols.x), y: packNum(cols.y), w: packNum(cols.w), h: packNum(cols.h), rot: packNum(cols.rot), op: packNum(cols.op) };
    if ((it.radius ?? 0) > 0) layer.radius = it.radius;
  }
  const color = colorPlan(it.color);
  if (color) layer.color = color;
  if (it.origin === "file") layer.origin = "file";
  return layer;
}

// --------------------------------------------------------------------------------------- effects

/** mulberry32: a small seeded PRNG (the shake's phases). */
function prng(seed: number): () => number {
  let a = ((Math.floor(seed) >>> 0) + 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The shake's noise `sec` seconds from the effect's start: [nx, ny] in [−1, 1] (seeded sum of sines). */
export function shakeNoise(seed: number, freq: number, sec: number): [number, number] {
  const r = prng(seed);
  const ph = SHAKE_MULT.map(() => [r() * 2 * Math.PI, r() * 2 * Math.PI]);
  let x = 0;
  let y = 0;
  SHAKE_MULT.forEach((m, i) => {
    x += Math.sin(2 * Math.PI * freq * m * sec + ph[i][0]);
    y += Math.sin(2 * Math.PI * freq * m * 1.07 * sec + ph[i][1]);
  });
  return [x / SHAKE_MULT.length, y / SHAKE_MULT.length];
}

/** An effect item's numbers for span [f0, f1) at output size W × H (null: an unknown kind). */
export function fxOf(it: EffectItem, f0: number, f1: number, rate: Rate, W: number, H: number): FxSpan | null {
  const amounts: number[] = [];
  for (let f = f0; f < f1; f++) amounts.push(Math.min(1, Math.max(0, evalProp(it, "amount", f - it.start))));
  const param = (k: string, d: number) => (Number.isFinite(it.params?.[k]) ? it.params[k] : d);
  switch (it.fx) {
    case "shake": {
      // One scale for the whole item (the most it ever shakes); the crop offset moves per frame.
      let peak = 0;
      for (let i = 0; i < it.dur; i++) peak = Math.max(peak, Math.min(1, Math.max(0, evalProp(it, "amount", i))));
      const mx = Math.round(W * FX_SCALE.shake * peak);
      const my = Math.round(H * FX_SCALE.shake * peak);
      const xs: number[] = [];
      const ys: number[] = [];
      amounts.forEach((a, i) => {
        const [nx, ny] = shakeNoise(param("seed", 1), param("freq", 8), (f0 + i - it.start) / rateNum(rate));
        const share = peak > 0 ? a / peak : 0;
        xs.push(Math.min(2 * mx, Math.max(0, mx + Math.round(mx * share * nx))));
        ys.push(Math.min(2 * my, Math.max(0, my + Math.round(my * share * ny))));
      });
      return { fx: "shake", item: it.id, sw: W + 2 * mx, sh: H + 2 * my, x: packNum(xs), y: packNum(ys) };
    }
    case "blur":
      return { fx: "blur", item: it.id, r: packNum(amounts.map((a) => Math.min(Math.floor(H / 2), Math.round(a * FX_SCALE.blur * H)))) };
    case "glow":
      return { fx: "glow", item: it.id, r: Math.max(1, Math.round(FX_SCALE.glow * H)), t: param("threshold", 0.7), amount: packNum(amounts) };
    case "rgbSplit":
      return { fx: "rgbSplit", item: it.id, d: packNum(amounts.map((a) => Math.round(a * FX_SCALE.rgbSplit * W))) };
    default:
      return null;
  }
}

// ----------------------------------------------------------------------------------------- spans

/** A window the picture runs a transition in: a cut's transition or an edge fade. */
interface Win {
  key: string;
  w0: number;
  w1: number;
  n: number;
  kind: string;
  a: PictureItem | "black";
  b: PictureItem | "black";
  params: Record<string, number>;
}

/** The kind's numbers the renderers need besides k and n. */
function paramsOf(kind: string, n: number): Record<string, number> {
  const exp = transitionKind(kind)?.export ?? "";
  if (exp === "flash") return { pre: Math.floor(n / 2), post: n - Math.floor(n / 2) };
  if (exp.startsWith("whip:")) return { frac: CATALOG.transitions.whip_blur_frac };
  return {};
}

/** Transition and edge-fade windows on MEDIA 1, sorted, never overlapping (a broken project keeps the earlier). */
function windowsOf(p: Project, frames: number): Win[] {
  const order = mainOrder(p);
  const byId = new Map(order.map((it, i) => [it.id, i]));
  const wins: Win[] = [];
  for (const t of p.transitions) {
    if (!transitionKind(t.kind)) continue;
    const w = transitionWindow(p, t);
    const i = byId.get(t.a);
    if (!w || i === undefined || w.w1 <= w.w0 || i + 1 >= order.length) continue;
    wins.push({ key: t.id, w0: w.w0, w1: w.w1, n: t.dur, kind: t.kind, a: order[i], b: order[i + 1], params: paramsOf(t.kind, t.dur) });
  }
  const e = edgeWindows(p);
  if (e.in && order.length) wins.push({ key: "edge:in", w0: e.in.f0, w1: e.in.f1, n: e.in.f1 - e.in.f0, kind: "fade", a: "black", b: order[0], params: { edge: 1 } });
  if (e.out && order.length) {
    const last = order[order.length - 1];
    wins.push({ key: "edge:out", w0: e.out.f0, w1: e.out.f1, n: e.out.f1 - e.out.f0, kind: "fade", a: last, b: "black", params: { edge: 2 } });
  }
  wins.sort((x, y) => x.w0 - y.w0);
  const out: Win[] = [];
  for (const w of wins) {
    if (w.w0 < 0 || w.w1 > frames) continue;
    const prev = out[out.length - 1];
    if (prev && w.w0 < prev.w1) continue;
    out.push(w);
  }
  return out;
}

const visibleTracks = (p: Project, kind: Track["kind"]) => p.tracks.filter((t) => t.kind === kind && !t.hidden).sort(compareTracks);

const isPicture = (it: { kind: string }): it is PictureItem => it.kind === "media" || it.kind === "still";

interface Geo {
  rate: Rate;
  fit: RenderPlan["fit"];
  fmtCrop: Crop;
  src: { w: number; h: number };
  out: PlanOut;
}

/** The plan's picture spans. */
function videoSpans(p: Project, frames: number, g: Geo): VSpan[] {
  if (frames <= 0) return [];
  const tracks = visibleTracks(p, "media"); // bottom (MEDIA 1) first
  const main = mainTrack(p);
  const mainShown = !!main && !main.hidden;
  const byTrack = new Map<string, PictureItem[]>();
  for (const t of tracks) byTrack.set(t.id, []);
  for (const it of p.items) if (isPicture(it) && byTrack.has(it.trackId)) byTrack.get(it.trackId)!.push(it);
  for (const list of byTrack.values()) list.sort((x, y) => x.start - y.start);
  const fxItems: EffectItem[] = [];
  for (const t of visibleTracks(p, "fx")) {
    fxItems.push(...p.items.filter((x): x is EffectItem => x.kind === "effect" && x.trackId === t.id).sort((x, y) => x.start - y.start));
  }
  const wins = mainShown ? windowsOf(p, frames) : [];

  const cutsAt = new Set<number>([0, frames]);
  for (const list of byTrack.values()) for (const it of list) cutsAt.add(it.start).add(itemEnd(it));
  for (const w of wins) cutsAt.add(w.w0).add(w.w1);
  for (const it of fxItems) cutsAt.add(it.start).add(itemEnd(it));
  const bounds = [...cutsAt].filter((f) => f >= 0 && f <= frames).sort((x, y) => x - y);

  /** Picture items at f, bottom first, from the highest one that fills the frame up. */
  const stackAt = (f: number): PictureItem[] => {
    const out: PictureItem[] = [];
    for (const t of tracks) {
      for (const it of byTrack.get(t.id)!) {
        if (it.start > f) break;
        if (f < itemEnd(it)) {
          out.push(it);
          break;
        }
      }
    }
    for (let i = out.length - 1; i > 0; i--) if (fillsFrame(out[i], g.fit)) return out.slice(i);
    return out;
  };

  interface Seg {
    s: number;
    e: number;
    key: string;
    stack: PictureItem[];
    win: Win | null;
    fx: EffectItem[];
  }
  const segs: Seg[] = [];
  let wi = 0;
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s = bounds[i];
    const e = bounds[i + 1];
    if (e <= s) continue;
    const stack = stackAt(s);
    while (wi < wins.length && wins[wi].w1 <= s) wi++;
    const w = wins[wi] && wins[wi].w0 <= s && s < wins[wi].w1 ? wins[wi] : null;
    // A transition draws while MEDIA 1 is the bottom of what shows (no filling layer above covers it).
    const win = w && main && stack.length > 0 && stack[0].trackId === main.id ? w : null;
    const fx = fxItems.filter((it) => it.start <= s && s < itemEnd(it));
    // Inside a window the MEDIA 1 item changes at the cut and the span does not.
    const shown = win ? stack.slice(1) : stack;
    const key = `${win ? `w:${win.key}` : ""}|${shown.map((x) => x.id).join(",")}|${fx.map((x) => x.id).join(",")}`;
    const prev = segs[segs.length - 1];
    if (prev && prev.key === key && prev.e === s) prev.e = e;
    else segs.push({ s, e, key, stack, win, fx });
  }

  return segs.map(({ s, e, stack, win, fx }): VSpan => {
    const fxs = fx.map((it) => fxOf(it, s, e, g.rate, g.out.w, g.out.h)).filter((x): x is FxSpan => x !== null);
    const more = fxs.length ? { fx: fxs } : {};
    if (win) {
      return {
        t: "trans",
        f0: s,
        f1: e,
        w0: win.w0,
        n: win.n,
        kind: win.kind,
        a: win.a === "black" ? "black" : layerOf(win.a, s, e, g),
        b: win.b === "black" ? "black" : layerOf(win.b, s, e, g),
        over: stack.slice(1).map((it) => layerOf(it, s, e, g)),
        params: { ...win.params },
        ...more,
      };
    }
    if (!stack.length) return { t: "black", f0: s, f1: e, ...more };
    return { t: "clip", f0: s, f1: e, layers: stack.map((it) => layerOf(it, s, e, g)), ...more };
  });
}

/** Texts and stickers over the video: one span each, z = track order (TEXT 1 lowest) then start. */
function overlaySpans(p: Project, frames: number, aspect: Aspect): OSpan[] {
  const out: OSpan[] = [];
  let z = 0;
  for (const t of visibleTracks(p, "text")) {
    const list = p.items
      .filter((it): it is TextItem | StickerItem => (it.kind === "text" || it.kind === "sticker") && it.trackId === t.id)
      .sort((x, y) => x.start - y.start || (x.id < y.id ? -1 : 1));
    for (const it of list) {
      const f1 = Math.min(itemEnd(it), frames);
      if (f1 <= it.start) continue;
      if (it.kind === "text") {
        const pl = placementFor(it, aspect);
        out.push({ item: it.id, kind: "text", f0: it.start, f1, z: z++, x: pl.x, y: pl.y, size: pl.size });
      } else {
        const tf = it.tf ?? { x: 0.5, y: 0.5, scale: 1 };
        out.push({ item: it.id, kind: "sticker", f0: it.start, f1, z: z++, x: tf.x, y: tf.y, size: tf.scale });
      }
    }
  }
  return out;
}

/** Sounds, in T2's order (visible media tracks, then audio tracks; items in project order). */
function audioSpans(p: Project, ctx: Ctx, rate: Rate): ASpan[] {
  // Extensions and fades of MEDIA 1 items under transitions and edge fades.
  const ext = new Map<string, { f0?: number; f1?: number; fadeIn: number; fadeOut: number }>();
  const extOf = (id: string) => {
    let x = ext.get(id);
    if (!x) ext.set(id, (x = { fadeIn: 0, fadeOut: 0 }));
    return x;
  };
  const frames = projectFrames(p);
  const main = mainTrack(p);
  if (main && !main.hidden) {
    for (const w of windowsOf(p, frames)) {
      if (w.key === "edge:in" && w.b !== "black") extOf(w.b.id).fadeIn = Math.max(extOf(w.b.id).fadeIn, w.n);
      else if (w.key === "edge:out" && w.a !== "black") extOf(w.a.id).fadeOut = Math.max(extOf(w.a.id).fadeOut, w.n);
      else if (transitionKind(w.kind)?.export !== "flash" && w.a !== "black" && w.b !== "black") {
        const xa = extOf(w.a.id);
        xa.f1 = w.w1;
        xa.fadeOut = w.n;
        const xb = extOf(w.b.id);
        xb.f0 = w.w0;
        xb.fadeIn = w.n;
      }
    }
  }
  const out: ASpan[] = [];
  let duck: DbPoint[] | undefined;
  for (const t of [...visibleTracks(p, "media"), ...visibleTracks(p, "audio")]) {
    for (const it of p.items) {
      if ((it.kind !== "media" && it.kind !== "audio") || it.trackId !== t.id) continue;
      if (it.muted || !(it.volume > 0) || isMissing(ctx, it)) continue;
      const vari = it.kind === "media" ? isVarispeed(it) : it.speed !== 1;
      // Audio items are the mixed sound at speed 1 (T2); a sped one stays silent, and so does an
      // imported file off speed 1 (it has no game-only track).
      if (vari && (it.kind !== "media" || it.origin)) continue;
      const x = ext.get(it.id);
      const f0 = x?.f0 ?? it.start;
      const f1 = x?.f1 ?? itemEnd(it);
      if (f1 <= f0) continue;
      // An audio item's own fades (v4, settled to fit); MEDIA 1's come from its windows.
      const own = it.kind === "audio";
      const fadeIn = Math.min(own ? (it.fadeIn ?? 0) : (x?.fadeIn ?? 0), f1 - f0);
      const fadeOut = Math.min(own ? (it.fadeOut ?? 0) : (x?.fadeOut ?? 0), f1 - f0);
      const span: ASpan = {
        item: it.id,
        clip: it.clipId,
        f0,
        f1,
        srcIn: srcAt(it, f0, rate),
        gain: it.volume,
        fadeIn,
        fadeOut,
        curve: fadeIn > 0 || fadeOut > 0 ? "qsin" : "cut",
        src: vari ? "game" : "mix",
        speed: vari ? it.speed : 1,
      };
      if (vari && it.kind === "media" && hasRamp(it)) span.ramp = it.ramp.map((q) => ({ src: q.src, speed: q.speed }));
      if (it.origin) span.origin = it.origin;
      if (own && (it.vol?.length || it.duck)) {
        if (it.duck && !duck) duck = duckEnvelope(p, ctx);
        const env = gainEnvelope(p, ctx, it, duck);
        if (env.length) span.env = env;
      }
      out.push(span);
    }
  }
  return out;
}

/**
 * The render plan of a project for one output format (see the file comment). Pure; equal inputs give
 * equal JSON.
 */
export function renderPlan(p: Project, ctx: Ctx, out: PlanOut, opts: PlanOptions = {}): RenderPlan {
  const rate = rateOfProject(p);
  const frames = projectFrames(p);
  const src = ctx.vod ? { w: ctx.vod.w, h: ctx.vod.h, isVfr: ctx.vod.isVfr } : { ...DEFAULT_SRC };
  const fit: RenderPlan["fit"] = out.aspect === "9x16" && p.fit9x16 === "blurFit" ? "blurFit" : "crop";
  const fmtCrop = cropFor(out.aspect, src.w, src.h, opts.cropX ?? 0.5);
  const o: PlanOut = { aspect: out.aspect, w: out.w, h: out.h };
  return {
    v: PLAN_VERSION,
    jobId: p.jobId,
    vodId: p.vodId,
    rev: opts.rev ?? null,
    rate,
    frames,
    out: o,
    src,
    fit,
    video: videoSpans(p, frames, { rate, fit, fmtCrop, src, out: o }),
    overlay: overlaySpans(p, frames, out.aspect),
    audio: audioSpans(p, ctx, rate),
  };
}

// ------------------------------------------------------------------------------------- per frame

/** A layer's place at one frame (output px; see LayerTf). */
export interface TfAt {
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  op: number;
}

/** A layer at one frame: its clip, VOD second, source frame, crop and, in T4, place, corners and colour. */
export interface LayerAt {
  item: string;
  clip: string;
  srcTime: number;
  srcFrame: number;
  /** Playback speed at the frame (a ramp's speed there; 0 for a still). */
  speed: number;
  crop: Crop;
  still?: true;
  tf?: TfAt;
  radius?: number;
  color?: PlanColor;
}

/** The transition at one frame: window frame k of n, float32 progress p (xfadeP), the kind's params. */
export interface TransAt {
  kind: string;
  k: number;
  n: number;
  p: number;
  params: Record<string, number>;
}

/** An effect at one frame (output px). */
export type FxAt =
  | { fx: "shake"; sw: number; sh: number; x: number; y: number }
  | { fx: "blur"; r: number }
  | { fx: "glow"; r: number; t: number; amount: number }
  | { fx: "rgbSplit"; d: number };

/** A sound at one frame: VOD second, gain (item volume × its fades), which track, its playback speed. */
export interface SoundAt {
  item: string;
  clip: string;
  srcTime: number;
  gain: number;
  src: "mix" | "game";
  speed: number;
  /** v4: an imported file or SFX (`clip` = asset id). */
  origin?: "file" | "sfx";
}

/** What the preview draws and plays at one frame. */
export interface PlanFrame {
  span: VSpan | null;
  /** clip: its layers bottom to top; trans: [a, b, ...over] (a / b may be "black"); black: []. */
  layers: (LayerAt | "black")[];
  trans: TransAt | null;
  fx: FxAt[];
  overlay: OSpan[];
  sounds: SoundAt[];
}

/** Index of the video span holding frame f (−1 outside [0, frames)). */
export function spanIndexAt(plan: Pick<RenderPlan, "video">, f: number): number {
  const v = plan.video;
  let lo = 0;
  let hi = v.length - 1;
  const at = Math.floor(f);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (at < v[mid].f0) hi = mid - 1;
    else if (at >= v[mid].f1) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** A layer at frame f of a span starting at f0. */
export function layerAt(layer: Layer, f0: number, f: number, rate: Rate): LayerAt {
  const srcTime = layerTime(layer, f0, f, rate);
  const i = Math.floor(f) - f0;
  const srcFrame = layer.srcFrames && layer.srcFrames.length ? numAt(layer.srcFrames, i) : srcFrameOf(srcTime, rate);
  const speed = layer.still ? 0 : layer.ramp ? speedAt({ srcIn: layer.srcIn, speed: layer.speed, ramp: layer.ramp }, f - f0, rateNum(rate)) : layer.speed;
  const out: LayerAt = { item: layer.item, clip: layer.clip, srcTime, srcFrame, speed, crop: layer.crop };
  if (layer.still) out.still = true;
  if (layer.tf) {
    const t = layer.tf;
    out.tf = { x: numAt(t.x, i), y: numAt(t.y, i), w: numAt(t.w, i), h: numAt(t.h, i), rot: numAt(t.rot, i), op: numAt(t.op, i) };
  }
  if (layer.radius) out.radius = layer.radius;
  if (layer.color) out.color = layer.color;
  return out;
}

/** The layers of a span at frame f (trans: a, b, then over). */
export function spanLayers(span: VSpan, f: number, rate: Rate): (LayerAt | "black")[] {
  if (span.t === "clip") return span.layers.map((l) => layerAt(l, span.f0, f, rate));
  if (span.t === "trans")
    return [
      span.a === "black" ? "black" : layerAt(span.a, span.f0, f, rate),
      span.b === "black" ? "black" : layerAt(span.b, span.f0, f, rate),
      ...span.over.map((l) => layerAt(l, span.f0, f, rate)),
    ];
  return [];
}

/** The effects of a span at frame f. */
export function spanFx(span: VSpan, f: number): FxAt[] {
  const i = Math.floor(f) - span.f0;
  return (span.fx ?? []).map((x): FxAt => {
    switch (x.fx) {
      case "shake":
        return { fx: "shake", sw: x.sw, sh: x.sh, x: numAt(x.x, i), y: numAt(x.y, i) };
      case "blur":
        return { fx: "blur", r: numAt(x.r, i) };
      case "glow":
        return { fx: "glow", r: x.r, t: x.t, amount: numAt(x.amount, i) };
      case "rgbSplit":
        return { fx: "rgbSplit", d: numAt(x.d, i) };
    }
  });
}

/** The transition of a span at frame f (k from the window start). */
export function transAt(span: VSpan, f: number): TransAt | null {
  if (span.t !== "trans") return null;
  const k = Math.min(span.n - 1, Math.max(0, Math.floor(f) - span.w0));
  return { kind: span.kind, k, n: span.n, p: xfadeP(k, span.n), params: span.params };
}

/**
 * A sound span's gain at frame f: gain × sin(q·π/2) over its fade in × cos(q·π/2) over its fade out
 * × 10^(env dB / 20) (v4 volume line + duck). For an audio item this equals audio.gainAt.
 */
export function soundGain(a: ASpan, f: number): number {
  let g = a.env?.length ? a.gain * Math.pow(10, envDbAt(a.env, f) / 20) : a.gain;
  if (a.fadeIn > 0 && f < a.f0 + a.fadeIn) g *= Math.sin((Math.min(1, Math.max(0, (f - a.f0) / a.fadeIn)) * Math.PI) / 2);
  if (a.fadeOut > 0 && f >= a.f1 - a.fadeOut) g *= Math.cos((Math.min(1, Math.max(0, (f - (a.f1 - a.fadeOut)) / a.fadeOut)) * Math.PI) / 2);
  return g;
}

/** A sound span at frame f. */
export function soundAt(a: ASpan, f: number, rate: Rate): SoundAt {
  const timed = { srcIn: a.srcIn, speed: a.speed, ramp: a.ramp };
  const out: SoundAt = {
    item: a.item,
    clip: a.clip,
    srcTime: a.ramp ? srcTimeAt(timed, f - a.f0, rateNum(rate)) : layerTime(timed, a.f0, f, rate),
    gain: soundGain(a, f),
    src: a.src,
    speed: a.ramp ? speedAt(timed, f - a.f0, rateNum(rate)) : a.speed,
  };
  if (a.origin) out.origin = a.origin;
  return out;
}

/** Everything the preview needs at frame f (fractional while playing). */
export function planAt(plan: RenderPlan, f: number): PlanFrame {
  const i = spanIndexAt(plan, f);
  const span = i < 0 ? null : plan.video[i];
  const at = Math.floor(f);
  return {
    span,
    layers: span ? spanLayers(span, f, plan.rate) : [],
    trans: span ? transAt(span, f) : null,
    fx: span ? spanFx(span, f) : [],
    overlay: plan.overlay.filter((o) => o.f0 <= at && at < o.f1).sort((x, y) => x.z - y.z),
    sounds: plan.audio.filter((a) => a.f0 <= at && at < a.f1).map((a) => soundAt(a, f, plan.rate)),
  };
}

/** Whether a frame needs the compositor (anything but one plain layer shown as it is). */
export function needsCompositor(fr: Pick<PlanFrame, "layers" | "trans" | "fx">): boolean {
  if (fr.trans || fr.fx.length || fr.layers.length > 1) return true;
  const l = fr.layers[0];
  return !!l && l !== "black" && !!(l.tf || l.color || l.radius || l.still);
}

/** Whether a project's picture ever needs the compositor (transitions, edge fades, T4 layers or effects). */
export function hasTransitions(plan: Pick<RenderPlan, "video">): boolean {
  return plan.video.some((s) => s.t === "trans" || (s.fx?.length ?? 0) > 0 || (s.t === "clip" && (s.layers.length > 1 || s.layers.some((l) => l.tf || l.color || l.still))));
}

/** The default output size per format (the montage export's: 1920 × 1080 / 1080 × 1920). */
export const PLAN_OUT: Readonly<Record<Aspect, PlanOut>> = Object.freeze({
  "16x9": Object.freeze({ aspect: "16x9" as const, w: 1920, h: 1080 }),
  "9x16": Object.freeze({ aspect: "9x16" as const, w: 1080, h: 1920 }),
});
