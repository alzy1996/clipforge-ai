/**
 * The editor's project model (docs/05 §7.2). Pure data: no React, no engine calls.
 *
 * Time on the timeline is whole FRAMES at `Project.fps`; source time (`srcIn`) is VOD SECONDS.
 * Every operation in ops.ts is a pure function (project, ctx, …) → project that returns the same
 * object when it cannot apply, so the caller adds no undo step for it.
 */

export const PROJECT_VERSION = 1 as const;

/** Shortest item, in frames (0.2 s at 30 fps). Split needs this much on both sides. */
export const MIN_ITEM_FRAMES = 6;

/** Constant clip speed limits (speed ramps are T4). */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;

/** Clip / sound volume limits (1 = as recorded). */
export const VOLUME_MAX = 2;

/** The engine's preview pad: a clip's proxy holds [final_in − PAD, final_out + PAD] (stages/preview.py). */
export const SOURCE_PAD_S = 10;

export type TrackKind = "media" | "audio" | "text";
export type Aspect = "16x9" | "9x16";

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

export interface TextItem extends ItemBase {
  kind: "text";
  /** Typed by the user (never AI-written); may be Arabic. */
  text: string;
  style: TextStyle;
  /** Centre of the text box as a fraction of the frame (0 … 1, left → right / top → bottom). */
  x: number;
  y: number;
}

export type Item = MediaItem | AudioItem | TextItem;

export interface Project {
  v: typeof PROJECT_VERSION;
  jobId: string;
  vodId: string;
  /** Timeline frames per second: the recording's rate rounded (30 for VOD #1). */
  fps: number;
  aspect: Aspect;
  /** Display order, top → bottom: media tracks (n ascending), then audio, then text. */
  tracks: Track[];
  /** Flat list; each item names its track. Order carries no meaning (sort by start when needed). */
  items: Item[];
  /** Next number for "i<n>" / "t<n>" ids. */
  nextId: number;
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

/** Context the operations need besides the project. */
export interface Ctx {
  sources: Record<string, SourceInfo>;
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
