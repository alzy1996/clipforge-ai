/**
 * The render plan (docs/05 §8.3): ONE pure function turns the project into the description both
 * renderers read and nothing else. The live preview (preview/gl.ts, WebGL) draws it frame by frame;
 * the montage export (engine timeline.py, FFmpeg) builds its graph from the same JSON. Every rule
 * that decides what a frame shows lives here, so the two can only differ by maths, which the parity
 * tests measure (docs/05 §8.9).
 *
 * - **Picture:** the top visible media track's item (T2). On MEDIA 1 inside a transition window the
 *   span is `trans`; an item on a higher track covers it and splits the span; `k = f − w0` always
 *   counts from the window start. Edge fades are `trans` spans with `a: "black"` / `b: "black"`, kind
 *   `fade` (xfade `fade` against limited black, Y 16).
 * - **Progress, matching xfade:** {@link xfadeP} = fround(1 − fround(k / n)), k = 0 … n − 1, then
 *   pure B. Float32 matters (float64 put pixelize one step wrong at k = 9); JS gives the same bits.
 * - **Source time and frame:** srcTime(layer, f) = layer.srcIn + (f − f0) × speed × den / num;
 *   srcFrame = floor(srcTime × num / den + 1e−6). The paused preview seeks to (srcFrame + 0.5)
 *   frames; the export picks the same frame.
 * - **Crop:** whole, even SOURCE pixels, computed once (9:16 layout A exactly as stages/render.py
 *   `video_chain`, Python's round-half-even included). The preview divides by the source size for
 *   texture coordinates (the proxy is a scaled copy); the export uses the integers.
 * - **Overlay:** one span per visible text, `z` = track order then start, with that format's
 *   placement (16:9: x, y, size; 9:16: at916 or the derived one).
 * - **Audio:** media sound plays only at speed 1, unmuted, volume > 0, on a visible track (T2).
 *   Under a transition a's sound runs `post` frames into its tail and b's starts `pre` frames early,
 *   equal power over the window (gOut = cos(q·π/2), gIn = sin(q·π/2), q = (f − w0) / n: ffmpeg
 *   `qsin`). Edge fades fade the one sound; Flash cuts it at the cut.
 *
 * JSON-serialisable: numbers, strings, plain objects and arrays only.
 */
import { placementFor } from "./captions";
import { CATALOG, transitionKind } from "./catalog";
import { compareTracks, itemEnd, mainTrack, projectFrames } from "./ops";
import { edgeWindows, mainOrder, transitionWindow } from "./transitions";
import type { Aspect, AudioItem, Ctx, MediaItem, Project, Rate, TextItem, Track } from "./types";

export const PLAN_VERSION = 1 as const;

/** A crop rectangle in whole, even SOURCE pixels. */
export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One picture layer: a media item's clip, the VOD second at the span's first frame, its speed and crop. */
export interface Layer {
  item: string;
  clip: string;
  /** VOD seconds shown at the span's f0. */
  srcIn: number;
  speed: number;
  crop: Crop;
}

/** Black frames (a gap, or nothing visible). */
export interface BlackSpan {
  t: "black";
  f0: number;
  f1: number;
}
/** One layer shown as it is. */
export interface ClipSpan {
  t: "clip";
  f0: number;
  f1: number;
  layer: Layer;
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
  /** Kind-specific numbers: flash {pre, post}; whip {frac}; edge fades {edge: 1 in / 2 out}. */
  params: Record<string, number>;
}
export type VSpan = BlackSpan | ClipSpan | TransSpan;

/** A text drawn by the app over the video, with this format's placement (`size` in TextStyle.size units). */
export interface OSpan {
  item: string;
  f0: number;
  f1: number;
  z: number;
  x: number;
  y: number;
  size: number;
}

/**
 * A sound: an item's clip from `srcIn` (VOD s at f0), at `gain` (the item volume), faded in over the
 * first `fadeIn` frames and out over the last `fadeOut` frames along `curve` ("qsin" = equal power;
 * "cut" = no fades at all).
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

/** VOD seconds an item shows at timeline frame f (also outside it: its handles). */
function srcAt(it: MediaItem | AudioItem, f: number, rate: Rate): number {
  return it.srcIn + ((f - it.start) * it.speed * rate.den) / rate.num;
}

/** VOD seconds a layer shows at frame f of a span starting at f0 (f may be fractional while playing). */
export function layerTime(layer: Pick<Layer, "srcIn" | "speed">, f0: number, f: number, rate: Rate): number {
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

// ----------------------------------------------------------------------------------------- spans

/** A window the picture runs a transition in: a cut's transition or an edge fade. */
interface Win {
  key: string;
  w0: number;
  w1: number;
  n: number;
  kind: string;
  a: MediaItem | "black";
  b: MediaItem | "black";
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
    if (!w || i === undefined || w.w1 <= w.w0) continue;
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

/** The plan's picture spans (no crop decided yet: `crop` is filled by the caller). */
function videoSpans(p: Project, frames: number, rate: Rate, crop: Crop): VSpan[] {
  if (frames <= 0) return [];
  const tracks = visibleTracks(p, "media").reverse(); // top first
  const main = mainTrack(p);
  const mainShown = !!main && !main.hidden;
  const byTrack = new Map<string, MediaItem[]>();
  for (const t of tracks) byTrack.set(t.id, []);
  for (const it of p.items) if (it.kind === "media" && byTrack.has(it.trackId)) byTrack.get(it.trackId)!.push(it);
  for (const list of byTrack.values()) list.sort((x, y) => x.start - y.start);
  const wins = mainShown ? windowsOf(p, frames) : [];

  const cutsAt = new Set<number>([0, frames]);
  for (const list of byTrack.values()) for (const it of list) cutsAt.add(it.start).add(itemEnd(it));
  for (const w of wins) cutsAt.add(w.w0).add(w.w1);
  const bounds = [...cutsAt].filter((f) => f >= 0 && f <= frames).sort((x, y) => x - y);

  const topAt = (f: number): MediaItem | null => {
    for (const t of tracks) {
      for (const it of byTrack.get(t.id)!) {
        if (it.start > f) break;
        if (f < itemEnd(it)) return it;
      }
    }
    return null;
  };
  const layer = (it: MediaItem, f0: number): Layer => ({ item: it.id, clip: it.clipId, srcIn: srcAt(it, f0, rate), speed: it.speed, crop: { ...crop } });

  const spans: VSpan[] = [];
  /** Identity of the last span, for merging: "b", "c:<item>", "w:<key>". */
  let lastKey = "";
  let wi = 0;
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s = bounds[i];
    const e = bounds[i + 1];
    if (e <= s) continue;
    const top = topAt(s);
    while (wi < wins.length && wins[wi].w1 <= s) wi++;
    const win = wins[wi] && wins[wi].w0 <= s && s < wins[wi].w1 ? wins[wi] : null;
    let key: string;
    let span: VSpan;
    if (!top) {
      key = "b";
      span = { t: "black", f0: s, f1: e };
    } else if (win && main && top.trackId === main.id) {
      key = `w:${win.key}`;
      span = {
        t: "trans",
        f0: s,
        f1: e,
        w0: win.w0,
        n: win.n,
        kind: win.kind,
        a: win.a === "black" ? "black" : layer(win.a, s),
        b: win.b === "black" ? "black" : layer(win.b, s),
        params: { ...win.params },
      };
    } else {
      key = `c:${top.id}`;
      span = { t: "clip", f0: s, f1: e, layer: layer(top, s) };
    }
    const prev = spans[spans.length - 1];
    if (prev && key === lastKey && prev.f1 === s) prev.f1 = e;
    else spans.push(span);
    lastKey = key;
  }
  return spans;
}

/** Texts over the video: one span per visible text, z = track order (TEXT 1 lowest) then start. */
function overlaySpans(p: Project, frames: number, aspect: Aspect): OSpan[] {
  const out: OSpan[] = [];
  let z = 0;
  for (const t of visibleTracks(p, "text")) {
    const list = p.items.filter((it): it is TextItem => it.kind === "text" && it.trackId === t.id).sort((x, y) => x.start - y.start || (x.id < y.id ? -1 : 1));
    for (const it of list) {
      const f1 = Math.min(itemEnd(it), frames);
      if (f1 <= it.start) continue;
      const pl = placementFor(it, aspect);
      out.push({ item: it.id, f0: it.start, f1, z: z++, x: pl.x, y: pl.y, size: pl.size });
    }
  }
  return out;
}

/** Sounds, in T2's order (visible media tracks, then audio tracks; items in project order). */
function audioSpans(p: Project, rate: Rate): ASpan[] {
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
  for (const t of [...visibleTracks(p, "media"), ...visibleTracks(p, "audio")]) {
    for (const it of p.items) {
      if (it.kind === "text" || it.trackId !== t.id) continue;
      if (it.muted || !(it.volume > 0) || it.speed !== 1) continue;
      const x = ext.get(it.id);
      const f0 = x?.f0 ?? it.start;
      const f1 = x?.f1 ?? itemEnd(it);
      if (f1 <= f0) continue;
      const fadeIn = Math.min(x?.fadeIn ?? 0, f1 - f0);
      const fadeOut = Math.min(x?.fadeOut ?? 0, f1 - f0);
      out.push({ item: it.id, clip: it.clipId, f0, f1, srcIn: srcAt(it, f0, rate), gain: it.volume, fadeIn, fadeOut, curve: fadeIn > 0 || fadeOut > 0 ? "qsin" : "cut" });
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
  const crop = cropFor(out.aspect, src.w, src.h, opts.cropX ?? 0.5);
  return {
    v: PLAN_VERSION,
    jobId: p.jobId,
    vodId: p.vodId,
    rev: opts.rev ?? null,
    rate,
    frames,
    out: { aspect: out.aspect, w: out.w, h: out.h },
    src,
    video: videoSpans(p, frames, rate, crop),
    overlay: overlaySpans(p, frames, out.aspect),
    audio: audioSpans(p, rate),
  };
}

// ------------------------------------------------------------------------------------- per frame

/** A layer at one frame: its clip, VOD second, source frame and crop. */
export interface LayerAt {
  item: string;
  clip: string;
  srcTime: number;
  srcFrame: number;
  speed: number;
  crop: Crop;
}

/** The transition at one frame: window frame k of n, float32 progress p (xfadeP), the kind's params. */
export interface TransAt {
  kind: string;
  k: number;
  n: number;
  p: number;
  params: Record<string, number>;
}

/** A sound at one frame: VOD second and gain (item volume × its fades). */
export interface SoundAt {
  item: string;
  clip: string;
  srcTime: number;
  gain: number;
}

/** What the preview draws and plays at one frame. */
export interface PlanFrame {
  span: VSpan | null;
  /** clip: [layer]; trans: [a, b] (either may be "black"); black: []. */
  layers: (LayerAt | "black")[];
  trans: TransAt | null;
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
  return { item: layer.item, clip: layer.clip, srcTime, srcFrame: srcFrameOf(srcTime, rate), speed: layer.speed, crop: layer.crop };
}

/** The layers of a span at frame f. */
export function spanLayers(span: VSpan, f: number, rate: Rate): (LayerAt | "black")[] {
  if (span.t === "clip") return [layerAt(span.layer, span.f0, f, rate)];
  if (span.t === "trans") return [span.a === "black" ? "black" : layerAt(span.a, span.f0, f, rate), span.b === "black" ? "black" : layerAt(span.b, span.f0, f, rate)];
  return [];
}

/** The transition of a span at frame f (k from the window start). */
export function transAt(span: VSpan, f: number): TransAt | null {
  if (span.t !== "trans") return null;
  const k = Math.min(span.n - 1, Math.max(0, Math.floor(f) - span.w0));
  return { kind: span.kind, k, n: span.n, p: xfadeP(k, span.n), params: span.params };
}

/** A sound span's gain at frame f: gain × sin(q·π/2) over its fade in × cos(q·π/2) over its fade out. */
export function soundGain(a: ASpan, f: number): number {
  let g = a.gain;
  if (a.fadeIn > 0 && f < a.f0 + a.fadeIn) g *= Math.sin((Math.min(1, Math.max(0, (f - a.f0) / a.fadeIn)) * Math.PI) / 2);
  if (a.fadeOut > 0 && f >= a.f1 - a.fadeOut) g *= Math.cos((Math.min(1, Math.max(0, (f - (a.f1 - a.fadeOut)) / a.fadeOut)) * Math.PI) / 2);
  return g;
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
    overlay: plan.overlay.filter((o) => o.f0 <= at && at < o.f1).sort((x, y) => x.z - y.z),
    sounds: plan.audio
      .filter((a) => a.f0 <= at && at < a.f1)
      .map((a) => ({ item: a.item, clip: a.clip, srcTime: layerTime({ srcIn: a.srcIn, speed: 1 }, a.f0, f, plan.rate), gain: soundGain(a, f) })),
  };
}

/** Whether a project's picture ever runs a transition (cut transitions or edge fades on a visible MEDIA 1). */
export function hasTransitions(plan: Pick<RenderPlan, "video">): boolean {
  return plan.video.some((s) => s.t === "trans");
}

/** The default output size per format (the montage export's: 1920 × 1080 / 1080 × 1920). */
export const PLAN_OUT: Readonly<Record<Aspect, PlanOut>> = Object.freeze({
  "16x9": Object.freeze({ aspect: "16x9" as const, w: 1920, h: 1080 }),
  "9x16": Object.freeze({ aspect: "9x16" as const, w: 1080, h: 1920 }),
});

