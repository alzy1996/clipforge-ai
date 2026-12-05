/**
 * Project v3 operations (docs/05 §9.1): transforms, keyframes (setPropAt, K, the zoom punch), speed
 * ramps, freeze frames (stills), stickers, effects, crop, colour, 9:16 fit and the facecam PiP preset,
 * and `settleItem`, the per-item part of transitions.ts `settle`. Pure functions; each operation
 * returns the SAME project when it cannot apply (no undo step).
 */
import {
  PIP,
  RAMP_PRESETS,
  STICKERS,
  ZOOM_PUNCH,
  effectDefaults,
  effectDefaultFrames,
  effectKind,
  freezeFrames,
  isLook,
  stickerDef,
  stickerDefaultFrames,
  zoomPunchFrames,
} from "./catalogT4";
import { settleAudio } from "./audio";
import { baseProp, dropKey, evalKeys, evalProp, keyPropsOf, keysOf, propLimits, putKey, settleKf } from "./keys";
import {
  addTrack,
  canPlace,
  clampSpeed,
  compareTracks,
  itemById,
  itemEnd,
  mainTrack,
  mediaDur,
  normCounts,
  repackMain,
  retime,
  roundSec,
  sourceOf,
  splitItems,
  trackById,
  withField,
  withKf,
} from "./ops";
import { srcRate } from "./time";
import { hasRamp, srcTimeAt } from "./timeMap";
import {
  COLOR_LIMITS,
  CROP_MAX,
  IDENTITY_TF,
  MIN_ITEM_FRAMES,
  NEUTRAL_COLOR,
  RAMP_MAX_POINTS,
  RAMP_MIN_POINTS,
  RAMP_SPAN_MAX_S,
  SPEED_MAX,
  SPEED_MIN,
  TF_LIMITS,
  type ColorAdjust,
  type CropRect,
  type Ctx,
  type Ease,
  type EffectItem,
  type Fit916,
  type Item,
  type KeyProp,
  type Keyframes,
  type MediaItem,
  type Project,
  type RampPoint,
  type StickerCount,
  type StickerItem,
  type StickerShape,
  type StillItem,
  type Transform,
} from "./types";

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const HEX_COLOR = /^#[0-9A-F]{6}$/i;
/** Rounded-corner limit (share of the shorter side). */
export const RADIUS_MAX = 0.5;

/** Items that carry a transform (`tf`). */
export type TfItem = MediaItem | StillItem | StickerItem;
const hasTf = (it: Item): it is TfItem => it.kind === "media" || it.kind === "still" || it.kind === "sticker";

// ---------------------------------------------------------------------------
// Normalisers (validate on load and settle use the same ones)
// ---------------------------------------------------------------------------

/** A transform from disk, clamped (missing fields from IDENTITY_TF), or undefined. The same object when legal. */
export function normTf(raw: unknown): Transform | undefined {
  if (!isRecord(raw)) return undefined;
  const out = { ...IDENTITY_TF } as Transform;
  for (const k of Object.keys(TF_LIMITS) as (keyof Transform)[]) {
    if (isNum(raw[k])) out[k] = clamp(raw[k] as number, ...TF_LIMITS[k]);
  }
  const same = Object.keys(raw).length === 5 && (Object.keys(out) as (keyof Transform)[]).every((k) => raw[k] === out[k]);
  return same ? (raw as unknown as Transform) : out;
}

/** A crop from disk: each side ≥ 0, l + r and t + b ≤ CROP_MAX (scaled down together); none = undefined. */
export function normCrop(raw: unknown): CropRect | undefined {
  if (!isRecord(raw)) return undefined;
  const side = (k: string) => (isNum(raw[k]) ? clamp(raw[k] as number, 0, CROP_MAX) : 0);
  let { l, t, r, b } = { l: side("l"), t: side("t"), r: side("r"), b: side("b") };
  // A pair already within float error of the limit is left alone, so the result is stable.
  if (l + r > CROP_MAX + 1e-9) {
    const f = CROP_MAX / (l + r);
    l *= f;
    r *= f;
  }
  if (t + b > CROP_MAX + 1e-9) {
    const f = CROP_MAX / (t + b);
    t *= f;
    b *= f;
  }
  if (l === 0 && t === 0 && r === 0 && b === 0) return undefined;
  const same = Object.keys(raw).length === 4 && raw.l === l && raw.t === t && raw.r === r && raw.b === b;
  return same ? (raw as unknown as CropRect) : { l, t, r, b };
}

/** Colour from disk: clamped, an unknown look → none; neutral (no look, all 1 / 0) = undefined. */
export function normColor(raw: unknown): ColorAdjust | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (k: keyof typeof COLOR_LIMITS) => {
    const [lo, hi] = COLOR_LIMITS[k];
    return isNum(raw[k]) ? clamp(raw[k] as number, lo, hi) : NEUTRAL_COLOR[k];
  };
  const out: ColorAdjust = {
    look: isLook(raw.look) ? raw.look : null,
    strength: num("strength"),
    exposure: num("exposure"),
    contrast: num("contrast"),
    saturation: num("saturation"),
  };
  if (out.look === null && out.exposure === 0 && out.contrast === 1 && out.saturation === 1) return undefined;
  const same = Object.keys(raw).length === 5 && (Object.keys(out) as (keyof ColorAdjust)[]).every((k) => raw[k] === out[k]);
  return same ? (raw as unknown as ColorAdjust) : out;
}

/**
 * A speed ramp made legal: finite points, src µs-rounded, speed clamped to SPEED_MIN … SPEED_MAX
 * (3 decimals), sorted, one per src (the last wins); undefined when fewer than RAMP_MIN_POINTS or more
 * than RAMP_MAX_POINTS are left, or they span more than RAMP_SPAN_MAX_S. The same array when legal.
 */
export function normRamp(raw: unknown): RampPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const bySrc = new Map<number, number>();
  for (const q of raw) {
    if (!isRecord(q) || !isNum(q.src) || !isNum(q.speed)) continue;
    bySrc.set(roundSec(q.src), Math.round(clamp(q.speed, SPEED_MIN, SPEED_MAX) * 1000) / 1000);
  }
  const out = [...bySrc].sort((a, b) => a[0] - b[0]).map(([src, speed]) => ({ src, speed }));
  if (out.length < RAMP_MIN_POINTS || out.length > RAMP_MAX_POINTS) return undefined;
  if (out[out.length - 1].src - out[0].src > RAMP_SPAN_MAX_S) return undefined;
  const same = out.length === raw.length && out.every((q, i) => isRecord(raw[i]) && raw[i].src === q.src && raw[i].speed === q.speed && Object.keys(raw[i]).length === 2);
  return same ? (raw as RampPoint[]) : out;
}

/** An effect's params made legal for its kind: only the kind's names, clamped; missing → default. */
export function normParams(fx: string, raw: unknown): Record<string, number> {
  const defs = effectKind(fx)?.params ?? {};
  const src = isRecord(raw) ? raw : {};
  const out: Record<string, number> = {};
  for (const [name, def] of Object.entries(defs)) out[name] = isNum(src[name]) ? clamp(src[name] as number, def.min, def.max) : def.default;
  const same = isRecord(raw) && Object.keys(raw).length === Object.keys(out).length && Object.keys(out).every((k) => raw[k] === out[k]);
  return same ? (raw as Record<string, number>) : out;
}

/**
 * The v3 fields of one item made legal (docs/05 §9.1; the per-item part of `settle`): keys (props of
 * its kind, sorted, unique, ≤ 64, clamped), transform, crop, colour, corner radius, text scale /
 * rotation / opacity, sticker colour and counts, effect amount and params. Timing (ramps) is not
 * touched here: ops keep it legal and validate checks it on load. The same object when nothing changes.
 */
export function settleItem(it: Item): Item {
  if (it.kind === "audio") return settleAudio(it);
  let next: Item = it;
  const set = (key: string, value: unknown) => {
    next = withField(next, key, value);
  };
  if ("kf" in it) set("kf", settleKf(it.kf, it.kind, it.dur));
  if (hasTf(it) && "tf" in it) set("tf", normTf(it.tf));
  if (it.kind === "media" || it.kind === "still") {
    if ("crop" in it) set("crop", normCrop(it.crop));
    if ("color" in it) set("color", normColor(it.color));
    if ("radius" in it) set("radius", isNum(it.radius) && it.radius > 0 ? clamp(it.radius, 0, RADIUS_MAX) : undefined);
  }
  if (it.kind === "text") {
    if ("scale" in it) set("scale", isNum(it.scale) ? clamp(it.scale, ...TF_LIMITS.scale) : undefined);
    if ("rotation" in it) set("rotation", isNum(it.rotation) ? clamp(it.rotation, ...TF_LIMITS.rotation) : undefined);
    if ("opacity" in it) set("opacity", isNum(it.opacity) ? clamp(it.opacity, ...TF_LIMITS.opacity) : undefined);
  }
  if (it.kind === "sticker") {
    if (!HEX_COLOR.test(it.color)) set("color", stickerDef(it.shape)?.color ?? "#FFFFFF");
    else if (it.color !== it.color.toUpperCase()) set("color", it.color.toUpperCase());
    if ("counts" in it) set("counts", it.shape === "killBadge" ? normCounts(it.counts) : undefined);
  }
  if (it.kind === "effect") {
    if (!isNum(it.amount) || it.amount < 0 || it.amount > 1) set("amount", isNum(it.amount) ? clamp(it.amount, 0, 1) : (effectKind(it.fx)?.default_amount ?? 0.5));
    const params = normParams(it.fx, it.params);
    if (params !== it.params) set("params", params);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The item if it can be edited (exists, its track is not locked). */
function editable(p: Project, id: string): Item | undefined {
  const it = itemById(p, id);
  const track = it && trackById(p, it.trackId);
  return it && track && !track.locked ? it : undefined;
}

/** `p` with item `next` in place of the one of the same id (the same project when it is the same object). */
function put(p: Project, next: Item): Project {
  const cur = itemById(p, next.id);
  return cur === next ? p : { ...p, items: p.items.map((x) => (x.id === next.id ? next : x)) };
}

/** Whether [start, start + dur) is free on a track. */
function isFree(p: Project, trackId: string, start: number, dur: number): boolean {
  return p.items.every((it) => it.trackId !== trackId || itemEnd(it) <= start || it.start >= start + dur);
}

/** The first visible, unlocked track hosting `kind` where [start, start + dur) is free, else a new track of `trackKind`. */
function placeFor(p: Project, kind: Item["kind"], trackKind: "media" | "text" | "fx", start: number, dur: number, skipMain = false): { project: Project; trackId: string } {
  const free = [...p.tracks].sort(compareTracks).find((t) => canPlace(t, kind) && !(skipMain && t.main) && isFree(p, t.id, start, dur));
  if (free) return { project: p, trackId: free.id };
  const r = addTrack(p, trackKind);
  return { project: r.project, trackId: r.id };
}

/** An item's base value of `prop` set to `v` (clamped; text writes its own fields, others tf / amount). */
function withBase(it: Item, prop: KeyProp, v: number): Item {
  if (!isNum(v) || it.kind === "audio") return it;
  const val = clamp(v, ...propLimits(it.kind, prop));
  if (it.kind === "effect") return prop === "amount" && it.amount !== val ? { ...it, amount: val } : it;
  if (prop === "amount") return it;
  if (it.kind === "text") {
    if (prop === "x" || prop === "y") return it[prop] === val ? it : { ...it, [prop]: val };
    const cur = baseProp(it, prop);
    if (cur === val) return it;
    const neutral = prop === "rotation" ? 0 : 1;
    return withField(it, prop, val === neutral ? undefined : val);
  }
  const tf = it.tf ?? IDENTITY_TF;
  if (tf[prop] === val) return it;
  const next: Transform = { ...tf, [prop]: val };
  const identity = (Object.keys(IDENTITY_TF) as (keyof Transform)[]).every((k) => next[k] === IDENTITY_TF[k]);
  return withField(it, "tf", identity ? undefined : next);
}

// ---------------------------------------------------------------------------
// Transforms and keyframes
// ---------------------------------------------------------------------------

/**
 * Sets base values (no keys): media / still / sticker write `tf`, text its x, y, scale, rotation,
 * opacity, effect its amount. Clamped; a transform equal to IDENTITY_TF is removed. Props the kind
 * cannot have are ignored.
 */
export function setTransform(p: Project, id: string, patch: Partial<Transform> & { amount?: number }): Project {
  let it = editable(p, id);
  if (!it || !isRecord(patch)) return p;
  for (const prop of keyPropsOf(it.kind)) {
    const v = (patch as Record<string, unknown>)[prop];
    if (isNum(v)) it = withBase(it, prop, v);
  }
  return put(p, it);
}

/**
 * Sets `prop` at timeline `frame` (docs/05 §9.1): when the property has keys, the key at the playhead
 * is set (made when missing); else the base value. `keyed` says which happened (the screen's first
 * "This moves it only at 0:12" toast). Same project when nothing changes.
 */
export function setPropAt(p: Project, id: string, prop: KeyProp, frame: number, v: number): { project: Project; keyed: boolean } {
  const it = editable(p, id);
  if (!it || !keyPropsOf(it.kind).includes(prop) || !isNum(v) || !isNum(frame)) return { project: p, keyed: false };
  if (keysOf(it, prop).length && it.kind !== "audio") {
    const kf = putKey(it.kf, prop, Math.round(frame) - it.start, v, propLimits(it.kind, prop));
    return { project: put(p, withKf(it, kf)), keyed: true };
  }
  return { project: put(p, withBase(it, prop, v)), keyed: false };
}

/**
 * K (docs/05 §9.1): keys `props` (default: every property of the item's kind) at timeline `frame`
 * with their values there. When every one of them already has a key at that frame, K removes them
 * instead (a toggle). A property already at 64 keys is skipped.
 */
export function toggleKeysAt(p: Project, id: string, frame: number, props?: readonly KeyProp[]): Project {
  const it = editable(p, id);
  if (!it || it.kind === "audio" || !isNum(frame)) return p;
  const local = Math.round(frame) - it.start;
  const list = (props ?? keyPropsOf(it.kind)).filter((q) => keyPropsOf(it.kind).includes(q));
  if (!list.length) return p;
  const all = list.every((q) => keysOf(it, q).some((k) => k.at === local));
  let kf = it.kf;
  for (const q of list) {
    kf = all ? dropKey(kf, q, local) : keysOf(it, q).some((k) => k.at === local) ? kf : putKey(kf, q, local, evalProp(it, q, local), propLimits(it.kind, q));
  }
  return put(p, withKf(it, kf));
}

/** Sets (or adds) the key of `prop` at `at` (local frames) to `v`, with `ease` when given. */
export function setKey(p: Project, id: string, prop: KeyProp, at: number, v: number, ease?: Ease): Project {
  const it = editable(p, id);
  if (!it || it.kind === "audio" || !keyPropsOf(it.kind).includes(prop)) return p;
  return put(p, withKf(it, putKey(it.kf, prop, at, v, propLimits(it.kind, prop), ease)));
}

/** Removes the key of `prop` at `at` (local frames); the last key gone leaves the base value. */
export function removeKey(p: Project, id: string, prop: KeyProp, at: number): Project {
  const it = editable(p, id);
  if (!it || it.kind === "audio") return p;
  return put(p, withKf(it, dropKey(it.kf, prop, at)));
}

/** A key's ease (the Move tab's per-key ease). */
export function setKeyEase(p: Project, id: string, prop: KeyProp, at: number, ease: Ease): Project {
  const it = editable(p, id);
  const k = it && keysOf(it, prop).find((x) => x.at === at);
  if (!it || !k) return p;
  return setKey(p, id, prop, at, k.v, ease);
}

/** Moves a key to another local frame (a key already there is replaced). */
export function moveKey(p: Project, id: string, prop: KeyProp, from: number, to: number): Project {
  const it = editable(p, id);
  const k = it && keysOf(it, prop).find((x) => x.at === from);
  if (!it || it.kind === "audio" || !k || !isNum(to) || Math.round(to) === from) return p;
  const kf = putKey(dropKey(it.kf, prop, from), prop, to, k.v, propLimits(it.kind, prop), k.ease);
  return put(p, withKf(it, kf));
}

/** Removes every key of `prop` (or of every prop): the item keeps the values it had at `frame` (default its start) as base. */
export function clearKeys(p: Project, id: string, prop?: KeyProp, frame?: number): Project {
  let it = editable(p, id);
  if (!it || it.kind === "audio" || !it.kf) return p;
  const local = isNum(frame) ? Math.round(frame) - it.start : 0;
  const props = prop ? [prop] : keyPropsOf(it.kind);
  for (const q of props) {
    if (it.kind === "audio" || !keysOf(it, q).length) continue;
    const v = evalProp(it, q, local);
    it = withBase(withKf(it, dropAll(it.kf, q)), q, v);
  }
  return put(p, it);
}

function dropAll(kf: Keyframes | undefined, prop: KeyProp): Keyframes | undefined {
  if (!kf || !kf[prop]) return kf;
  const out = { ...kf };
  delete out[prop];
  return Object.keys(out).length ? out : undefined;
}

/**
 * Zoom punch (docs/05 §9.1): three scale keys from timeline `frame`: the scale there (ease out) →
 * × peak at +rise (ease inOut) → back to the value the scale had at +end. Keys of scale inside that
 * span are replaced. Refused when the punch does not fit inside the item or would pass 64 keys.
 */
export function zoomPunch(p: Project, id: string, frame: number): Project {
  const it = editable(p, id);
  if (!it || it.kind === "audio" || it.kind === "effect" || !isNum(frame)) return p;
  const rate = srcRate(p);
  const { rise, end } = zoomPunchFrames(rate);
  const local = Math.round(frame) - it.start;
  if (local < 0 || local + end > it.dur - 1) return p;
  const lim = propLimits(it.kind, "scale");
  const keys = keysOf(it, "scale");
  const s0 = evalKeys(keys, local, baseProp(it, "scale"));
  const s1 = evalKeys(keys, local + end, baseProp(it, "scale"));
  let kf = it.kf;
  for (const k of keys) if (k.at >= local && k.at <= local + end) kf = dropKey(kf, "scale", k.at);
  kf = putKey(kf, "scale", local, s0, lim, ZOOM_PUNCH.ease_rise);
  kf = putKey(kf, "scale", local + rise, s0 * ZOOM_PUNCH.peak, lim, ZOOM_PUNCH.ease_fall);
  kf = putKey(kf, "scale", local + end, s1, lim);
  const got = kf?.scale ?? [];
  if (![local, local + rise, local + end].every((a) => got.some((k) => k.at === a))) return p;
  return put(p, withKf(it, kf));
}

// ---------------------------------------------------------------------------
// Speed ramps
// ---------------------------------------------------------------------------

/**
 * A media item's speed ramp (docs/05 §9.1): points normRamp'd; null removes it (back to `speed`).
 * srcIn and srcLen stay; dur = round(rate × ∫ du / v) (inside the source window); keys move with the
 * content; main track ripples, a free track pushes later items. Refused: not media, locked, unknown
 * clip, an unusable ramp, or a dur under MIN_ITEM_FRAMES.
 */
export function setRamp(p: Project, ctx: Ctx, id: string, ramp: readonly RampPoint[] | null): Project {
  const it = editable(p, id);
  if (!it || it.kind !== "media") return p;
  const track = trackById(p, it.trackId);
  const src = sourceOf(ctx, it.clipId);
  if (!track || !src) return p;
  const r = ramp === null ? undefined : normRamp(ramp);
  if (ramp !== null && !r) return p;
  if (r === undefined && !it.ramp) return p;
  if (r && it.ramp && r.length === it.ramp.length && r.every((q, i) => q.src === it.ramp![i].src && q.speed === it.ramp![i].speed)) return p;
  const dur = mediaDur(src, srcRate(p), it.srcIn, it.srcLen, it.speed, r);
  if (dur < MIN_ITEM_FRAMES) return p;
  const next = withField({ ...it, dur }, "ramp", r) as MediaItem;
  return retime(p, it, track, next);
}

/** A preset's ramp points for an item (docs/05 §9.1 Speed tab): shares of its source length → VOD seconds. */
export function rampPreset(it: MediaItem, presetId: string): RampPoint[] | null {
  const pre = RAMP_PRESETS.find((x) => x.id === presetId);
  if (!pre) return null;
  return pre.points.map(([at, speed]) => ({ src: roundSec(it.srcIn + at * it.srcLen), speed: clampSpeed(speed) }));
}

// ---------------------------------------------------------------------------
// Freeze frame (still), stickers, effects
// ---------------------------------------------------------------------------

/**
 * Freeze frame (docs/05 §9.1): a still of the picture the media item shows at timeline `frame`
 * (catalog freeze.default_s long, its transform / crop / colour / corners copied, no keys) put in
 * after that frame: the clip is split there and the still goes between the parts, later items ripple
 * (main track: packed; free track: everything after moves right). Near an edge (less than
 * MIN_ITEM_FRAMES) the still goes before / after the whole item. `id` null = the MEDIA 1 item under
 * the frame. Returns the still's id (null when nothing changed).
 */
export function freezeFrame(p: Project, ctx: Ctx, id: string | null, frame: number): { project: Project; id: string | null } {
  const none = { project: p, id: null };
  if (!isNum(frame)) return none;
  const f = Math.round(frame);
  const main = mainTrack(p);
  const it = id === null ? p.items.find((x) => x.trackId === main?.id && x.start <= f && f < itemEnd(x)) : editable(p, id);
  if (!it || it.kind !== "media" || f < it.start || f >= itemEnd(it)) return none;
  const track = trackById(p, it.trackId);
  const src = sourceOf(ctx, it.clipId);
  if (!track || track.locked || !src) return none;
  const rate = srcRate(p);
  const local = f - it.start;
  const dur = Math.max(MIN_ITEM_FRAMES, freezeFrames(rate));
  const srcAt = roundSec(clamp(srcTimeAt(it, local, rate), src.min, src.max));

  // Where the still goes: between the split parts, or before / after the whole item.
  let q = p;
  let at: number;
  let after: string | null; // the main-track item the still follows (null = before `it`)
  if (local >= MIN_ITEM_FRAMES && it.dur - local >= MIN_ITEM_FRAMES) {
    q = splitItems(p, [it.id], f).project;
    at = f;
    after = it.id;
  } else if (local < MIN_ITEM_FRAMES) {
    at = it.start;
    after = null;
  } else {
    at = itemEnd(it);
    after = it.id;
  }
  const stillId = `i${q.nextId}`;
  const still: StillItem = { id: stillId, kind: "still", trackId: it.trackId, start: at, dur, clipId: it.clipId, srcAt };
  let s: Item = it.origin ? { ...still, origin: it.origin } : still;
  // The picture as it looks at that frame: the transform's values there (keys flattened), crop, colour.
  const tf: Transform = {
    x: evalProp(it, "x", local),
    y: evalProp(it, "y", local),
    scale: evalProp(it, "scale", local),
    rotation: evalProp(it, "rotation", local),
    opacity: evalProp(it, "opacity", local),
  };
  const identity = (Object.keys(IDENTITY_TF) as (keyof Transform)[]).every((k) => tf[k] === IDENTITY_TF[k]);
  if (!identity) s = withField(s, "tf", tf);
  if (it.crop) s = withField(s, "crop", it.crop);
  if (it.color) s = withField(s, "color", it.color);
  if (it.radius) s = withField(s, "radius", it.radius);

  let items: Item[];
  if (track.main) {
    const order = q.items.filter((x) => x.trackId === track.id).sort((a, b) => a.start - b.start).map((x) => x.id);
    order.splice(after === null ? order.indexOf(it.id) : order.indexOf(after) + 1, 0, stillId);
    const durs = new Map<string, number>([...q.items.map((x) => [x.id, x.dur] as [string, number]), [stillId, dur]]);
    let t = 0;
    const starts = new Map<string, number>();
    for (const oid of order) {
      starts.set(oid, t);
      t += durs.get(oid) ?? 0;
    }
    items = [...q.items, s].map((x) => {
      const st = starts.get(x.id);
      return st === undefined || st === x.start ? x : { ...x, start: st };
    });
  } else {
    items = [...q.items.map((x) => (x.trackId === track.id && x.start >= at ? { ...x, start: x.start + dur } : x)), s];
  }
  return { project: repackMain({ ...q, items, nextId: q.nextId + 1 }), id: stillId };
}

/**
 * A sticker at timeline `frame` (catalog stickers.default_s long, the shape's colour, centred) on the
 * first visible, unlocked TEXT track where it fits, else a new TEXT track. A kill badge starts at 1.
 */
export function addSticker(p: Project, shape: StickerShape, frame: number, color?: string): { project: Project; id: string | null } {
  const def = stickerDef(shape);
  if (!def) return { project: p, id: null };
  const start = isNum(frame) ? Math.max(0, Math.round(frame)) : 0;
  const dur = Math.max(MIN_ITEM_FRAMES, stickerDefaultFrames(srcRate(p)));
  const { project: q, trackId } = placeFor(p, "sticker", "text", start, dur);
  const id = `i${q.nextId}`;
  const item: StickerItem = {
    id,
    kind: "sticker",
    trackId,
    start,
    dur,
    shape: def.id,
    color: typeof color === "string" && HEX_COLOR.test(color) ? color.toUpperCase() : def.color,
    ...(def.id === "killBadge" ? { counts: [{ at: 0, n: 1 }] } : {}),
  };
  return { project: { ...q, items: [...q.items, item], nextId: q.nextId + 1 }, id };
}

/** A sticker's shape, colour or kill-badge steps (counts only on a kill badge; normCounts'd; null clears). */
export function setSticker(p: Project, id: string, patch: { shape?: StickerShape; color?: string; counts?: StickerCount[] | null }): Project {
  const it = editable(p, id);
  if (!it || it.kind !== "sticker" || !isRecord(patch)) return p;
  let next: Item = it;
  if (patch.shape !== undefined && stickerDef(patch.shape) && patch.shape !== it.shape) next = { ...(next as StickerItem), shape: patch.shape };
  if (typeof patch.color === "string" && HEX_COLOR.test(patch.color) && patch.color.toUpperCase() !== it.color) next = { ...(next as StickerItem), color: patch.color.toUpperCase() };
  if (patch.counts !== undefined) next = withField(next, "counts", patch.counts === null ? undefined : normCounts(patch.counts));
  if ((next as StickerItem).shape !== "killBadge") next = withField(next, "counts", undefined);
  return put(p, next);
}

/**
 * An effect of kind `fx` at timeline `frame` (catalog effects.default_s long, default amount and
 * params) on the first visible, unlocked FX track where it fits, else a new FX track (always last).
 */
export function addEffect(p: Project, fx: string, frame: number, dur?: number): { project: Project; id: string | null } {
  const def = effectKind(fx);
  if (!def) return { project: p, id: null };
  const start = isNum(frame) ? Math.max(0, Math.round(frame)) : 0;
  const d = Math.max(MIN_ITEM_FRAMES, isNum(dur) ? Math.round(dur) : effectDefaultFrames(srcRate(p)));
  const { project: q, trackId } = placeFor(p, "effect", "fx", start, d);
  const id = `i${q.nextId}`;
  const item: EffectItem = { id, kind: "effect", trackId, start, dur: d, fx: def.id, amount: def.default_amount, params: effectDefaults(def.id) };
  return { project: { ...q, items: [...q.items, item], nextId: q.nextId + 1 }, id };
}

/** An effect's kind (params reset to the new kind's defaults, then `params` merged), amount or params. */
export function setEffect(p: Project, id: string, patch: { fx?: string; amount?: number; params?: Record<string, number> }): Project {
  const it = editable(p, id);
  if (!it || it.kind !== "effect" || !isRecord(patch)) return p;
  let next: EffectItem = it;
  if (patch.fx !== undefined && patch.fx !== it.fx) {
    if (!effectKind(patch.fx)) return p;
    next = { ...next, fx: patch.fx, params: effectDefaults(patch.fx) };
  }
  if (isNum(patch.amount)) {
    const a = clamp(patch.amount, 0, 1);
    if (a !== next.amount) next = { ...next, amount: a };
  }
  if (isRecord(patch.params)) {
    const params = normParams(next.fx, { ...next.params, ...patch.params });
    if (Object.keys(params).some((k) => params[k] !== next.params[k])) next = { ...next, params };
  }
  return put(p, next);
}

// ---------------------------------------------------------------------------
// Crop, colour, corners, 9:16 fit, facecam
// ---------------------------------------------------------------------------

/** A picture item's crop (normCrop'd; null or all zero removes it). */
export function setCrop(p: Project, id: string, crop: Partial<CropRect> | null): Project {
  const it = editable(p, id);
  if (!it || (it.kind !== "media" && it.kind !== "still")) return p;
  const next = crop === null ? undefined : normCrop({ ...(it.crop ?? { l: 0, t: 0, r: 0, b: 0 }), ...crop });
  if (next === it.crop || (next && it.crop && next.l === it.crop.l && next.t === it.crop.t && next.r === it.crop.r && next.b === it.crop.b)) return p;
  return put(p, withField(it, "crop", next));
}

/** A picture item's colour, merged into what it has (null or a neutral result removes it). */
export function setColor(p: Project, id: string, patch: Partial<ColorAdjust> | null): Project {
  const it = editable(p, id);
  if (!it || (it.kind !== "media" && it.kind !== "still")) return p;
  const next = patch === null ? undefined : normColor({ ...(it.color ?? NEUTRAL_COLOR), ...patch });
  const cur = it.color;
  if (next === cur || (next && cur && (Object.keys(next) as (keyof ColorAdjust)[]).every((k) => next[k] === cur[k]))) return p;
  return put(p, withField(it, "color", next));
}

/** Rounded corners of a picture item (share of its shorter side, 0 … RADIUS_MAX; 0 / null removes them). */
export function setRadius(p: Project, id: string, radius: number | null): Project {
  const it = editable(p, id);
  if (!it || (it.kind !== "media" && it.kind !== "still")) return p;
  const r = radius === null || !isNum(radius) || radius <= 0 ? undefined : clamp(radius, 0, RADIUS_MAX);
  return r === it.radius ? p : put(p, withField(it, "radius", r));
}

/** How 9:16 is filled: "crop" (T3) or "blurFit" (layout C). */
export function setFit9x16(p: Project, mode: Fit916): Project {
  if (mode !== "crop" && mode !== "blurFit") return p;
  if ((p.fit9x16 ?? "crop") === mode) return p;
  return { ...p, fit9x16: mode };
}

/**
 * The facecam PiP preset (docs/05 §9.1): a copy of a media item on the first visible, unlocked media
 * track other than MEDIA 1 where its span is free (else a new one), muted (its sound plays once),
 * cropped to `crop` (default: the item's own crop), placed top-right at catalog pip.scale with rounded
 * corners, no keys. Returns the copy's id.
 */
export function facecamPip(p: Project, ctx: Ctx, id: string, crop?: Partial<CropRect>): { project: Project; id: string | null } {
  const it = itemById(p, id);
  if (!it || it.kind !== "media" || !sourceOf(ctx, it.clipId)) return { project: p, id: null };
  const { project: q, trackId } = placeFor(p, "media", "media", it.start, it.dur, true);
  const newId = `i${q.nextId}`;
  let copy: Item = { ...it, id: newId, trackId, muted: true, tf: { x: PIP.x, y: PIP.y, scale: PIP.scale, rotation: 0, opacity: 1 }, radius: PIP.radius };
  copy = withKf(copy, undefined);
  const c = crop === undefined ? it.crop : normCrop({ l: 0, t: 0, r: 0, b: 0, ...crop });
  copy = withField(copy, "crop", c);
  return { project: { ...q, items: [...q.items, copy], nextId: q.nextId + 1 }, id: newId };
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

/** Whether an item's timing is a speed ramp. */
export function isRamped(it: Item): it is MediaItem & { ramp: RampPoint[] } {
  return it.kind === "media" && hasRamp(it);
}

/** The sticker shapes in pane order. */
export const STICKER_SHAPES: readonly StickerShape[] = STICKERS.map((s) => s.id);
