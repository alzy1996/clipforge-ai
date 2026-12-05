/**
 * What the preview shows and plays at a frame (docs/05 §7.2 "Layers in the preview"; T3: §8.3).
 * Pure: the player asks these and drives its video / audio elements from the answer.
 *
 * A thin layer over the render plan (plan.ts): `layers`, `trans` and the sounds' fades come from the
 * project's plan (memoised per project object, no ctx: crops are not needed here). `picture` stays
 * T2's "top visible media item at the frame", so inside a transition window it is a before the cut
 * and b from the cut on, and the T2 player rules keep their meaning.
 */
import { compareTracks, itemEnd } from "./ops";
import { PLAN_OUT, renderPlan, soundAt, spanIndexAt, spanLayers, transAt, type RenderPlan, type TransAt, type VSpan } from "./plan";
import { srcRate } from "./time";
import { speedAt, srcTimeAt as mapTime } from "./timeMap";
import type { AudioItem, MediaItem, PictureItem, Project, TextItem, Track } from "./types";

/** The video frame to show: a picture item (media or still) and the VOD second inside its clip. */
export interface Picture {
  item: PictureItem;
  srcTime: number;
}

/**
 * A sound to play: a clip's sound (media at speed 1, or an audio item) and its VOD second; `fade` is
 * the plan's fade multiplier at the frame (0 … 1: transitions and edge fades; the item volume is not
 * in it).
 */
export interface Sound {
  item: MediaItem | AudioItem;
  srcTime: number;
  fade: number;
  /** Playback speed at the frame (1 for the mixed sound; the item's speed or ramp speed for "game"). */
  speed: number;
}

/** A picture layer at the frame: a picture item and the VOD second / source frame it shows. */
export interface LayerView {
  item: PictureItem;
  srcTime: number;
  srcFrame: number;
  /** Playback speed at the frame (a ramp's speed there; 0 for a still). */
  speed: number;
}

/** Everything the preview needs at one frame. */
export interface FrameView {
  /** The highest-numbered visible media track's item at the frame, or null (black). */
  picture: Picture | null;
  /** Text items at the frame, TEXT 1 first, so later ones draw on top. */
  texts: TextItem[];
  /**
   * Audible items at the frame: not muted, volume > 0, track not hidden, media only at speed 1; under
   * a transition also a's tail and b's head (plan.ts audio).
   */
  sounds: Sound[];
  /**
   * T4 (one sound rule): varispeed media items' game-only sound (plan `src: "game"`), to play from the
   * game-only proxy with the pitch following the speed; silent when the recording has none.
   */
  game: Sound[];
  /** The media layers drawn (plan.ts): one, or a and b inside a transition window (black ones left out). */
  layers: LayerView[];
  /** The transition at the frame, or null. */
  trans: TransAt | null;
}

const covers = (it: { start: number; dur: number }, frame: number) => it.start <= frame && frame < itemEnd(it);

/** VOD second shown at `frame` by a picture or sound item (ramps through the time map; a still: its second). */
export function itemTimeAt(p: Project, it: PictureItem | AudioItem, frame: number): number {
  if (it.kind === "still") return it.srcAt;
  if (it.kind === "media" && it.ramp) return mapTime(it, frame - it.start, srcRate(p));
  return it.srcIn + ((frame - it.start) / srcRate(p)) * it.speed;
}

/** Playback speed of a picture item at `frame` (a ramp's speed there; 0 for a still). */
export function itemSpeedAt(p: Project, it: PictureItem, frame: number): number {
  if (it.kind === "still") return 0;
  return it.ramp ? speedAt(it, frame - it.start, srcRate(p)) : it.speed;
}

const srcTimeAt = itemTimeAt;

/** Visible tracks of a kind, in display order. */
function visible(p: Project, kind: Track["kind"]): Track[] {
  return p.tracks.filter((t) => t.kind === kind && !t.hidden).sort(compareTracks);
}

type Items = Map<string, PictureItem | AudioItem>;
const plans = new WeakMap<Project, { plan: RenderPlan; items: Items }>();

/** The project's render plan for the preview's own needs (no ctx: default crops), memoised per project. */
export function previewPlan(p: Project): RenderPlan {
  return planEntry(p).plan;
}

function planEntry(p: Project): { plan: RenderPlan; items: Items } {
  let e = plans.get(p);
  if (!e) {
    const items: Items = new Map();
    for (const it of p.items) if (it.kind === "media" || it.kind === "audio" || it.kind === "still") items.set(it.id, it);
    e = { plan: renderPlan(p, { sources: {} }, PLAN_OUT[p.aspect] ?? PLAN_OUT["16x9"]), items };
    plans.set(p, e);
  }
  return e;
}

/** A span's media layers as views (black ones left out). */
function layerViews(span: VSpan | null, f: number, plan: RenderPlan, items: Items): LayerView[] {
  if (!span) return [];
  const out: LayerView[] = [];
  for (const l of spanLayers(span, f, plan.rate)) {
    if (l === "black") continue;
    const item = items.get(l.item);
    if (item && (item.kind === "media" || item.kind === "still")) out.push({ item, srcTime: l.srcTime, srcFrame: l.srcFrame, speed: l.speed });
  }
  return out;
}

/** The picture, texts, sounds and layers at `frame`. */
export function resolveFrame(p: Project, frame: number): FrameView {
  let picture: Picture | null = null;
  for (const t of visible(p, "media").reverse()) {
    const it = p.items.find((x): x is PictureItem => (x.kind === "media" || x.kind === "still") && x.trackId === t.id && covers(x, frame));
    if (it) {
      picture = { item: it, srcTime: srcTimeAt(p, it, frame) };
      break;
    }
  }
  const texts: TextItem[] = [];
  for (const t of visible(p, "text")) {
    for (const it of p.items) if (it.kind === "text" && it.trackId === t.id && covers(it, frame)) texts.push(it);
  }
  const { plan, items } = planEntry(p);
  const at = Math.floor(frame);
  const sounds: Sound[] = [];
  const game: Sound[] = [];
  for (const a of plan.audio) {
    if (at < a.f0 || at >= a.f1) continue;
    const item = items.get(a.item);
    if (!item || item.kind === "still") continue;
    const s = soundAt(a, frame, plan.rate);
    const fade = a.gain > 0 ? s.gain / a.gain : 0;
    if (a.src === "game") game.push({ item, srcTime: s.srcTime, fade, speed: s.speed });
    else sounds.push({ item, srcTime: srcTimeAt(p, item, frame), fade, speed: 1 });
  }
  const i = spanIndexAt(plan, frame);
  const span = i < 0 ? null : plan.video[i];
  return { picture, texts, sounds, game, layers: layerViews(span, frame, plan, items), trans: span ? transAt(span, frame) : null };
}

/** The next change of layers: the frame, all layers drawn from there, and those not drawn at `frame`. */
export interface NextLayers {
  frame: number;
  layers: LayerView[];
  fresh: LayerView[];
}

/**
 * The first span after the one at `frame` that draws a media layer not drawn at `frame` (the ones to
 * preload; plan.ts spans): a transition window's incoming clip, the clip after a cut, an overlay, or
 * the clip under an overlay coming back mid-clip. Black spans are skipped. Null when none.
 */
export function nextLayersAt(p: Project, frame: number): NextLayers | null {
  const { plan, items } = planEntry(p);
  const i = spanIndexAt(plan, frame);
  const start = i < 0 ? plan.video.findIndex((s) => s.f0 > frame) : i + 1;
  if (start < 0) return null;
  const now = new Set(i < 0 ? [] : layerViews(plan.video[i], frame, plan, items).map((l) => l.item.id));
  for (let j = start; j < plan.video.length; j++) {
    const s = plan.video[j];
    const layers = layerViews(s, s.f0, plan, items);
    const fresh = layers.filter((l) => !now.has(l.item.id));
    if (fresh.length) return { frame: s.f0, layers, fresh };
  }
  return null;
}



/** The next change of picture: the item that becomes the picture, at which frame, showing which VOD second. */
export interface NextPicture {
  item: PictureItem;
  frame: number;
  srcTime: number;
}

/**
 * The first picture after `frame` that differs from the one shown at `frame` (the one to preload).
 * The picture can only change where a visible media item starts or where the current picture item
 * ends, so those frames are tried in order: a MEDIA 2 overlay that starts during the current clip
 * is next, and so is the clip under it again once the overlay ends (`srcTime` says where it then
 * resumes). Null when the picture never changes again (black frames are skipped over).
 */
export function nextPictureAt(p: Project, frame: number): NextPicture | null {
  const current = resolveFrame(p, frame).picture?.item ?? null;
  const shown = new Set(visible(p, "media").map((t) => t.id));
  const candidates = new Set<number>();
  for (const x of p.items) if ((x.kind === "media" || x.kind === "still") && shown.has(x.trackId) && x.start > frame) candidates.add(x.start);
  if (current) candidates.add(itemEnd(current));
  for (const at of [...candidates].sort((a, b) => a - b)) {
    const pic = resolveFrame(p, at).picture;
    if (pic && pic.item.id !== current?.id) return { item: pic.item, frame: at, srcTime: pic.srcTime };
  }
  return null;
}

/** The next picture item to preload (nextPictureAt's item), or null. */
export function nextPicture(p: Project, frame: number): PictureItem | null {
  return nextPictureAt(p, frame)?.item ?? null;
}
