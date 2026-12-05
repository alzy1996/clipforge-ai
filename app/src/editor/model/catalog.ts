/**
 * The catalog (docs/05 §8.2): transition and text-animation kinds, defaults and limits. One data file,
 * engine/clipforge_engine/data/catalog.json, read by the engine with importlib.resources and imported
 * here through vite (no fetch). Seconds in the file; frames here, at the project's exact source rate.
 */
import catalogJson from "../../../../engine/clipforge_engine/data/catalog.json";

/** A transition kind (catalog transitions.kinds). */
export interface TransitionKindDef {
  /** "fade", "wipeL", … (strings.json editor.trans.kind.<id>). */
  id: string;
  /** The tile it belongs to (editor.trans.tile.<family>). */
  family: string;
  /** Its direction inside the family (editor.trans.dir.<dir>); null = none. */
  dir: "left" | "right" | "up" | "down" | "in" | "out" | "open" | "close" | null;
  default_s: number;
  /** Longest length (3 s; Zoom out 1 s: its export buffers the chunk). */
  max_s: number;
  /** How the export makes it ("xfade:<name>", "flash", "zoomout", "whip:<slide>"). */
  export: string;
  /** PSNR parity group (docs/05 §8.9). */
  psnr: "G1" | "G2" | "G3";
  /** False: needs no hidden footage on either side (Flash). */
  handles: boolean;
}

/** A Transitions-pane tile (17): a family with its kinds (the first is its default), or an edge fade. */
export interface TransitionTileDef {
  family: string;
  group: "soft" | "fast" | "moves" | "shapes";
  kinds: string[];
  /** Fade in from black / Fade out to black: not kinds, the project's start / end setting. */
  edge?: "in" | "out";
}

/** A text animation kind (catalog text_anims.kinds). */
export interface TextAnimKindDef {
  id: string;
  family: string;
  dir: "up" | "down" | "left" | "right" | null;
  /** May be an In / an Out animation. */
  in: boolean;
  out: boolean;
  /** Default length; null = the whole item (word by word). */
  default_s: number | null;
}

export interface TextAnimTileDef {
  family: string;
  kinds: string[];
}

/** The catalog file's shape (the parts the app reads; the engine reads the filter lists too). */
export interface Catalog {
  schema: string;
  transitions: {
    min_s: number;
    min_frames: number;
    max_s: number;
    groups: TransitionTileDef["group"][];
    kinds: TransitionKindDef[];
    edge: { in: { default_s: number; export: string }; out: { default_s: number; export: string } };
    tiles: TransitionTileDef[];
    default_kind: string;
    whip_blur_frac: number;
    flash_color: string;
  };
  text_anims: { min_frames: number; pop_s: number; kinetic_read_s: number; kinds: TextAnimKindDef[]; tiles: TextAnimTileDef[] };
  text: { k916: number; edge_frac: number };
  captions: { track_role: "captions"; y_169: number; y_916: number; font: Record<"en" | "ar", { font: "Inter" | "Cairo" | "Nunito"; weight: 400 | 600 | 700 | 800 | 900 }> };
  filters: Record<string, string[] | string>;
  limits: { timeline_max_inputs: number };
}

export const CATALOG = catalogJson as unknown as Catalog;

/** The 27 transition kinds, in catalog order. */
export const TRANSITION_KINDS: readonly TransitionKindDef[] = CATALOG.transitions.kinds;
/** The 17 Transitions-pane tiles, most used first. */
export const TRANSITION_TILES: readonly TransitionTileDef[] = CATALOG.transitions.tiles;
/** The 12 text animation kinds. */
export const TEXT_ANIM_KINDS: readonly TextAnimKindDef[] = CATALOG.text_anims.kinds;
/** The 9 Text-pane animation tiles. */
export const TEXT_ANIM_TILES: readonly TextAnimTileDef[] = CATALOG.text_anims.tiles;
/** The kind X adds before any other was used: Crossfade. */
export const DEFAULT_TRANSITION_KIND = CATALOG.transitions.default_kind;
/** 9:16 size of a text with no 9:16 placement of its own = its 16:9 size × K916. */
export const K916 = CATALOG.text.k916;
/** A text's box stays this share of min(frame w, h) inside the frame (preview and export). */
export const TEXT_EDGE_FRAC = CATALOG.text.edge_frac;
/** Word by word: each word pops in over this long (s). */
export const KINETIC_POP_S = CATALOG.text_anims.pop_s;
/** Shortest text animation, frames. */
export const ANIM_MIN_FRAMES = CATALOG.text_anims.min_frames;

const transitionById = new Map(TRANSITION_KINDS.map((k) => [k.id, k]));
const animById = new Map(TEXT_ANIM_KINDS.map((k) => [k.id, k]));

/** A transition kind by id (own entries only). */
export function transitionKind(id: unknown): TransitionKindDef | undefined {
  return typeof id === "string" ? transitionById.get(id) : undefined;
}

/** A text animation kind by id (own entries only). */
export function textAnimKind(id: unknown): TextAnimKindDef | undefined {
  return typeof id === "string" ? animById.get(id) : undefined;
}

/** Seconds → whole frames at `rate` (frames per second). */
export function secFrames(s: number, rate: number): number {
  return Math.round(s * rate);
}

/** Shortest transition or edge fade: max(min_frames, round(0.1 s × rate)) = 3 at 30 fps. */
export function transMinFrames(rate: number): number {
  return Math.max(CATALOG.transitions.min_frames, secFrames(CATALOG.transitions.min_s, rate));
}

/** Longest transition of a kind (90 frames at 30 fps; Zoom out 30); unknown kind: the general max. */
export function transMaxFrames(kind: string, rate: number): number {
  return secFrames(transitionKind(kind)?.max_s ?? CATALOG.transitions.max_s, rate);
}

/** A kind's default length (0.5 s soft, 0.4 s moves, 0.3 s flash / whip) in frames. */
export function transDefaultFrames(kind: string, rate: number): number {
  return secFrames(transitionKind(kind)?.default_s ?? CATALOG.transitions.edge.in.default_s, rate);
}

/** Longest edge fade (the same 3 s bound as transitions). */
export function edgeMaxFrames(rate: number): number {
  return secFrames(CATALOG.transitions.max_s, rate);
}

/** Default edge fade: in 0.5 s, out 1.0 s. */
export function edgeDefaultFrames(side: "in" | "out", rate: number): number {
  return secFrames(CATALOG.transitions.edge[side].default_s, rate);
}

/** A text animation's default length in frames; null = the whole item (word by word). */
export function animDefaultFrames(kind: string, rate: number): number | null {
  const d = textAnimKind(kind)?.default_s;
  return d === null || d === undefined ? null : secFrames(d, rate);
}

/** Whether `kind` may be the In / Out animation. */
export function animAllowed(kind: unknown, side: "in" | "out"): boolean {
  const k = textAnimKind(kind);
  return k !== undefined && (side === "in" ? k.in : k.out);
}
