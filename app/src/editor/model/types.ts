/**
 * The editor's project model (docs/05 §7.2, project v2: §8.2). Pure data: no React, no engine calls.
 *
 * Time on the timeline is whole FRAMES; one timeline frame is one source frame at speed 1, so frames
 * convert to seconds at the recording's exact rate `srcRate(p) = rate.num / rate.den` (time.ts).
 * `Project.fps` is that rate rounded, for labels and the ruler only. Source time (`srcIn`) is VOD SECONDS.
 * Project v3 (T4, docs/05 §9.1): transforms, keyframes, speed ramps, stills, stickers, effects, crop, colour.
 * Every operation in ops.ts is a pure function (project, ctx, …) → project that returns the same
 * object when it cannot apply, so the caller adds no undo step for it.
 */

export const PROJECT_VERSION = 3 as const;

/** Shortest item, in frames (0.2 s at 30 fps). Split needs this much on both sides. */
export const MIN_ITEM_FRAMES = 6;

/** Constant clip speed limits (speed ramps are T4). */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;

/** Clip / sound volume limits (1 = as recorded). */
export const VOLUME_MAX = 2;

/** The engine's preview pad: a clip's proxy holds [final_in − PAD, final_out + PAD] (stages/preview.py). */
export const SOURCE_PAD_S = 10;

export type TrackKind = "media" | "audio" | "text" | "fx";
export type Aspect = "16x9" | "9x16";

/** What a track is for besides its kind (the screen names it from strings.json, never from the model). */
export type TrackRole = "captions";

export interface Track {
  /** "t<n>" from Project.nextId. */
  id: string;
  kind: TrackKind;
  /** The number in the track name: MEDIA 1, MEDIA 2, AUDIO 1 … (unique per kind). */
  n: number;
  /** Magnetic main track (MEDIA 1): items packed from frame 0, no gaps, ripple on trim / delete. */
  main: boolean;
  /** Not drawn in the preview (audio: not heard). */
  hidden: boolean;
  /** Nothing on it moves, trims, splits or is deleted; nothing can be dropped on it. */
  locked: boolean;
  /** "captions": the TEXT track word-by-word captions go to (shown as "Captions"); absent = a plain track. */
  role?: TrackRole;
}

interface ItemBase {
  /** "i<n>" from Project.nextId. */
  id: string;
  trackId: string;
  /** First frame on the timeline (≥ 0). */
  start: number;
  /** Length in frames (≥ MIN_ITEM_FRAMES). */
  dur: number;
}

/** A piece of a scanned clip's video (its sound plays too unless muted or speed ≠ 1). */
export interface MediaItem extends ItemBase {
  kind: "media";
  /** clips.list id; the picture and sound come from that clip's 540p proxy. */
  clipId: string;
  /** VOD seconds shown at `start`. Source span = dur / fps × speed. */
  srcIn: number;
  /**
   * VOD seconds the item is meant to play (its source length, docs/05 §7.2): dur = round(srcLen × fps
   * / speed), at least MIN_ITEM_FRAMES and inside the source window. A speed change keeps it, so 1× →
   * 3× → 1× gives back the same dur; a trim, split or paste sets it from what the item then shows.
   */
  srcLen: number;
  speed: number;
  /** 0 … VOLUME_MAX. */
  volume: number;
  /** "Detach sound" or the user muted it. */
  muted: boolean;
  /** Place, size, turn and opacity in the frame; absent = IDENTITY_TF (fills the frame as in T3). */
  tf?: Transform;
  /** Keyframes of tf props (model/keys.ts); absent = none. */
  kf?: Keyframes;
  /**
   * Speed ramp (docs/05 §9.1): 2 … RAMP_MAX_POINTS points over SOURCE time (VOD seconds), sorted,
   * unique src, speed SPEED_MIN … SPEED_MAX; monotone cubic between them, constant outside. When set,
   * `speed` is ignored for timing (it keeps the last constant speed) and dur follows timeMap.ts.
   */
  ramp?: RampPoint[];
  crop?: CropRect;
  color?: ColorAdjust;
  /** Rounded corners (PiP), a share of the layer's shorter side, 0 … 0.5; absent = square. */
  radius?: number;
}

/** A frozen frame of a clip (freeze frame): one source picture held for the item's length, silent. */
export interface StillItem extends ItemBase {
  kind: "still";
  clipId: string;
  /** VOD second of the picture it holds. */
  srcAt: number;
  tf?: Transform;
  kf?: Keyframes;
  crop?: CropRect;
  color?: ColorAdjust;
  radius?: number;
}

export type StickerShape = "arrow" | "circle" | "ring" | "box" | "killBadge";

/** A kill badge's counter step: from local frame `at` (from the item's start) it shows `n`. */
export interface StickerCount {
  at: number;
  n: number;
}

/** A shape drawn by the app over the picture (TEXT tracks), like a text. */
export interface StickerItem extends ItemBase {
  kind: "sticker";
  shape: StickerShape;
  /** "#RRGGBB". */
  color: string;
  /** Kill badge only: ≤ COUNTS_MAX steps, sorted, unique `at`, whole n ≥ 0. */
  counts?: StickerCount[];
  tf?: Transform;
  kf?: Keyframes;
}

/** An effect on the FX track: applied to the picture under it (never to graphics) for its span. */
export interface EffectItem extends ItemBase {
  kind: "effect";
  /** catalog.json effects.kinds id. */
  fx: string;
  /** 0 … 1 (the effect's strength). */
  amount: number;
  /** The kind's own numeric params (catalog defaults; unknown keys dropped). */
  params: Record<string, number>;
  /** Keyframes of "amount" only. */
  kf?: Keyframes;
}

/** A clip's game sound on an audio track (from the Sound tab or "Detach sound"). Music files come in T5. */
export interface AudioItem extends ItemBase {
  kind: "audio";
  clipId: string;
  srcIn: number;
  /** Always 1 in T2 (Sam's voice is never sped up). */
  speed: number;
  volume: number;
  muted: boolean;
}

export type TextAlign = "left" | "center" | "right" | "justify";
export type TextFont = "Nunito" | "Cairo" | "Inter";

/** The T1 "Text Setting" card, live. Sizes are pixels at 1080 px frame height. */
export interface TextStyle {
  font: TextFont;
  size: number;
  /** 400 Regular · 600 Semi-bold · 700 Bold · 800 Extra-bold · 900 Black. */
  weight: 400 | 600 | 700 | 800 | 900;
  /** null = auto (1.2). */
  lineHeight: number | null;
  /** Percent of the font size; ignored for Arabic text (no letter-spacing on Arabic, Sam's rule). */
  letterSpacing: number;
  align: TextAlign;
  italic: boolean;
  underline: boolean;
  /** "#RRGGBB". */
  color: string;
  /** 0 … 1. */
  colorOpacity: number;
  border: string;
  borderOpacity: number;
}

/** A text animation (catalog.json text_anims): `kind` is a catalog id, `dur` frames (≥ 2). */
export interface TextAnim {
  kind: string;
  dur: number;
}

/** A text's own place and size in 9:16 (docs/05 §8.2); `size` in the same unit as TextStyle.size. */
export interface Placement {
  x: number;
  y: number;
  size: number;
}

export interface TextItem extends ItemBase {
  kind: "text";
  /** Typed by the user (never AI-written); may be Arabic. */
  text: string;
  style: TextStyle;
  /** Centre of the text box as a fraction of the frame (0 … 1, left → right / top → bottom); 16:9. */
  x: number;
  y: number;
  /** In animation; "kinetic" (word by word) spans the item up to its Out. Null = none. */
  animIn: TextAnim | null;
  /** Out animation ("kinetic" is never an Out). Null = none. */
  animOut: TextAnim | null;
  /**
   * Word by word: the frame (from the item's start) each space-separated word appears at: one per
   * word, non-decreasing whole numbers in [0, dur − 1]. Null = even spacing.
   */
  wordAt: number[] | null;
  /** The 9:16 placement; null = derived: same x, y and style.size × K916 (catalog text.k916). */
  at916: Placement | null;
  /** v3: size factor (absent = 1), turn in degrees (absent = 0), opacity 0 … 1 (absent = 1). */
  scale?: number;
  rotation?: number;
  opacity?: number;
  /** v3: keyframes of x, y, scale, rotation, opacity (x / y in the 16:9 frame). */
  kf?: Keyframes;
}

export type Item = MediaItem | AudioItem | TextItem | StillItem | StickerItem | EffectItem;
export type ItemKind = Item["kind"];
/** The items that show a clip's picture (MEDIA tracks). */
export type PictureItem = MediaItem | StillItem;
/** The items that can be on MEDIA 1 (and carry transitions). */
export type MainItem = MediaItem | StillItem;

/** Which item kinds each track kind holds (replaces kind === track.kind). */
export const HOSTS: Readonly<Record<TrackKind, readonly ItemKind[]>> = {
  media: ["media", "still"],
  audio: ["audio"],
  text: ["text", "sticker"],
  fx: ["effect"],
};

/** Whether a track of `track` kind can hold an item of `item` kind. */
export function hosts(track: TrackKind, item: ItemKind): boolean {
  return (HOSTS[track] ?? []).includes(item);
}

// ---------------------------------------------------------------------------
// v3 values (docs/05 §9.1)
// ---------------------------------------------------------------------------

/**
 * A layer's place in the frame: centre x / y as a share of the frame (0.5 = middle, may go outside
 * −1 … 2), scale (1 = fills the frame as in T3), rotation in degrees (clockwise), opacity 0 … 1.
 */
export interface Transform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
}

export const IDENTITY_TF: Readonly<Transform> = Object.freeze({ x: 0.5, y: 0.5, scale: 1, rotation: 0, opacity: 1 });

/** Legal ranges of transform values: [min, max]. */
export const TF_LIMITS: Readonly<Record<keyof Transform, readonly [number, number]>> = {
  x: [-1, 2],
  y: [-1, 2],
  scale: [0.05, 10],
  rotation: [-3600, 3600],
  opacity: [0, 1],
};

/** How a key's value runs to the next key (the ease of the key the segment starts at). */
export type Ease = "linear" | "in" | "out" | "inOut" | "bounce" | "hold";
export const EASES: readonly Ease[] = ["linear", "in", "out", "inOut", "bounce", "hold"];

/** One keyframe: `at` frames from the item's start (tied to the content), value, ease to the next key. */
export interface Key {
  at: number;
  v: number;
  ease: Ease;
}

/** The properties keys can drive. Media / still / sticker / text: the transform; effect: amount. */
export type KeyProp = "x" | "y" | "scale" | "rotation" | "opacity" | "amount";
export const TF_PROPS: readonly KeyProp[] = ["x", "y", "scale", "rotation", "opacity"];

/** Keys per property: each list sorted by `at`, unique `at`, at most KEYS_MAX, never empty. */
export type Keyframes = Partial<Record<KeyProp, Key[]>>;
export const KEYS_MAX = 64;

/** A speed-ramp point: at VOD second `src` the clip plays at `speed`. */
export interface RampPoint {
  src: number;
  speed: number;
}
export const RAMP_MIN_POINTS = 2;
export const RAMP_MAX_POINTS = 32;
/** A ramp's points span at most this many source seconds (the time map's table stays small). */
export const RAMP_SPAN_MAX_S = 600;

/** Crop as shares of the source picture taken off each side: l + r ≤ CROP_MAX, t + b ≤ CROP_MAX. */
export interface CropRect {
  l: number;
  t: number;
  r: number;
  b: number;
}
export const CROP_MAX = 0.9;

/** Colour: a look (catalog looks id, null = none) at `strength`, then exposure / contrast / saturation. */
export interface ColorAdjust {
  look: string | null;
  /** 0 … 1. */
  strength: number;
  /** EV, −2 … +2. */
  exposure: number;
  /** 0.5 … 1.5 (1 = as recorded). */
  contrast: number;
  /** 0 … 2 (1 = as recorded). */
  saturation: number;
}
export const NEUTRAL_COLOR: Readonly<ColorAdjust> = Object.freeze({ look: null, strength: 1, exposure: 0, contrast: 1, saturation: 1 });
export const COLOR_LIMITS = {
  strength: [0, 1],
  exposure: [-2, 2],
  contrast: [0.5, 1.5],
  saturation: [0, 2],
} as const;

/** Kill-badge counter steps per sticker. */
export const COUNTS_MAX = 32;

/** How a 16:9 recording fills a 9:16 frame: "crop" (T3's centre crop) or "blurFit" (layout C). */
export type Fit916 = "crop" | "blurFit";

/** An exact frame rate (30/1, 30000/1001). */
export interface Rate {
  num: number;
  den: number;
}

/**
 * A transition on MEDIA 1 (docs/05 §8.2). It belongs to its outgoing clip `a` and sits on a's end
 * cut, whatever clip comes next; centred on the cut: pre = floor(dur / 2) frames before it, post =
 * dur − pre after it.
 */
export interface Transition {
  /** "x<n>" from Project.nextId. */
  id: string;
  /** The media item on MEDIA 1 whose end cut this is (never the last one). */
  a: string;
  /** catalog.json transitions.kinds id. */
  kind: string;
  /** Frames. */
  dur: number;
  /** Set when the length was set by hand (stretch, field, [ ]): a kind swap then keeps it. */
  manual?: true;
}

export interface Project {
  v: typeof PROJECT_VERSION;
  jobId: string;
  vodId: string;
  /** The recording's rate rounded (30 for VOD #1): labels, the ruler, the bitrate table. */
  fps: number;
  /** The recording's exact rate; one timeline frame = one source frame at speed 1 (VFR: {round(avg), 1}). */
  rate: Rate;
  aspect: Aspect;
  /** Display order, top → bottom: media tracks (n ascending), then audio, then text, then fx (last). */
  tracks: Track[];
  /** Flat list; each item names its track. Order carries no meaning (sort by start when needed). */
  items: Item[];
  /** Transitions on MEDIA 1 cuts, at most one per cut, kept in cut order. */
  transitions: Transition[];
  /** Fade in from black over the first MEDIA 1 item, frames (null = none). Positional: always the first. */
  fadeIn: number | null;
  /** Fade out to black over the last MEDIA 1 item, frames (null = none). Positional: always the last. */
  fadeOut: number | null;
  /** Next number for "i<n>" / "t<n>" / "x<n>" ids. */
  nextId: number;
  /** v3: how 9:16 is filled; absent = "crop". */
  fit9x16?: Fit916;
}

/** What the model knows about each scanned clip (built from clips.list + the VOD row). */
export interface SourceInfo {
  clipId: string;
  /** "Funny_01" = kind + rank, like the reference's file names. */
  name: string;
  kind: "skill" | "funny" | "mark";
  rank: number | null;
  /** The clip's final span (user trims first), VOD seconds. */
  inS: number;
  outS: number;
  /** What the proxy holds: [max(0, inS − PAD), min(vodDuration, outS + PAD)]. */
  min: number;
  max: number;
}

/** The recording behind the scan (vod.list): picture size, exact rate, length. */
export interface VodInfo {
  w: number;
  h: number;
  rateNum: number;
  rateDen: number;
  duration: number;
  isVfr: boolean;
}

/** One caption word of a clip (clip.words): VOD seconds, the user's text when they edited it. */
export interface Word {
  i: number;
  t0_s: number;
  t1_s: number;
  text: string;
}

/** The job profile's caption preset (clip.words `captions`): what word-by-word captions copy. */
export interface CaptionPreset {
  /** [min, max] words on one caption. */
  words_per_line: [number, number];
  /** A new caption starts after a pause this long (s). */
  gap_new_line_s: number;
  /** A caption stays this long after its last word (s). */
  hold_after_s: number;
  /** A caption lasts at least this long (s). */
  min_line_s: number;
  uppercase_en: boolean;
  /** Characters taken off words. */
  strip_chars: string;
  colors: { text: string; current: string; outline: string };
  /** Size as a percent of the output frame height, per format and language. */
  size_pct: { "916": { en: number; ar: number }; "169": { en: number; ar: number } };
  /** Where captions sit (centre y, 0 … 1) per layout: "169", "916_A", … */
  caption_y: Record<string, number>;
}

/** Context the operations need besides the project. */
export interface Ctx {
  sources: Record<string, SourceInfo>;
  /** The recording (absent in old tests and before vod.list answers). */
  vod?: VodInfo;
  /** Caption words per clip id, loaded on demand (clip.words). */
  words?: Record<string, Word[]>;
  /** The job profile's caption preset (from the first clip.words reply). */
  captionPreset?: CaptionPreset;
}

export const DEFAULT_TEXT_STYLE: TextStyle = {
  font: "Nunito",
  size: 72,
  weight: 900,
  lineHeight: null,
  letterSpacing: 1.5,
  align: "center",
  italic: false,
  underline: false,
  color: "#5BFF93",
  colorOpacity: 1,
  border: "#000000",
  borderOpacity: 0,
};
