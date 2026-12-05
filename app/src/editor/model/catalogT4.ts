/**
 * The T4 parts of the catalog (docs/05 §9.1): effects, looks, stickers, the zoom punch, speed-ramp
 * presets, freeze frame and the facecam PiP preset. Same file as catalog.ts (engine/clipforge_engine/
 * data/catalog.json, imported through vite); seconds there, frames here at the exact source rate.
 */
import { CATALOG, secFrames } from "./catalog";
import type { Ease, StickerShape } from "./types";

export interface ParamDef {
  default: number;
  min: number;
  max: number;
}

/** An effect kind (catalog effects.kinds). */
export interface EffectKindDef {
  /** "shake", "blur", "glow", "rgbSplit" (strings: editor.fx.<id>). */
  id: string;
  default_amount: number;
  params: Record<string, ParamDef>;
}

export interface LookDef {
  /** "warm", … "helldiver" (data/looks/<id>.cube; strings: editor.look.<id>). */
  id: string;
}

export interface StickerDef {
  id: StickerShape;
  /** Default colour "#RRGGBB". */
  color: string;
}

export interface RampPresetDef {
  /** "slowmoHit", "speedUp", "rampIn". */
  id: string;
  /** [share of the item's source length 0 … 1, speed]. */
  points: [number, number][];
}

export interface CatalogT4 {
  effects: { default_s: number; kinds: EffectKindDef[]; tiles: string[] };
  looks: { size: number; kinds: LookDef[]; default_strength: number };
  stickers: { default_s: number; size: number; kinds: StickerDef[]; counts_max: number };
  keyframes: {
    max_per_prop: number;
    zoom_punch: { peak: number; rise_s: number; end_s: number; ease_rise: Ease; ease_fall: Ease };
  };
  speed: { min: number; max: number; ramp_points_max: number; ramp_presets: RampPresetDef[] };
  freeze: { default_s: number };
  pip: { x: number; y: number; scale: number; radius: number };
}

export const CATALOG_T4 = CATALOG as unknown as CatalogT4;

/** The 4 effect kinds. */
export const EFFECT_KINDS: readonly EffectKindDef[] = CATALOG_T4.effects.kinds;
/** The Effects pane's tiles: the kinds, then "facecam" (the PiP preset op, not an effect item). */
export const EFFECT_TILES: readonly string[] = CATALOG_T4.effects.tiles;
/** The 10 looks (the Looks pane adds "None" first). */
export const LOOKS: readonly LookDef[] = CATALOG_T4.looks.kinds;
/** The 5 sticker shapes. */
export const STICKERS: readonly StickerDef[] = CATALOG_T4.stickers.kinds;
/** A sticker's height at scale 1, as a share of the frame's shorter side. */
export const STICKER_SIZE = CATALOG_T4.stickers.size;
export const ZOOM_PUNCH = CATALOG_T4.keyframes.zoom_punch;
export const RAMP_PRESETS: readonly RampPresetDef[] = CATALOG_T4.speed.ramp_presets;
export const PIP = CATALOG_T4.pip;

const effectById = new Map(EFFECT_KINDS.map((k) => [k.id, k]));
const lookIds = new Set(LOOKS.map((k) => k.id));
const stickerById = new Map(STICKERS.map((k) => [k.id as string, k]));

/** An effect kind by id (own entries only). */
export function effectKind(id: unknown): EffectKindDef | undefined {
  return typeof id === "string" ? effectById.get(id) : undefined;
}

/** Whether `id` is a look. */
export function isLook(id: unknown): id is string {
  return typeof id === "string" && lookIds.has(id);
}

/** A sticker shape by id. */
export function stickerDef(id: unknown): StickerDef | undefined {
  return typeof id === "string" ? stickerById.get(id) : undefined;
}

/** An effect's default params. */
export function effectDefaults(id: string): Record<string, number> {
  const k = effectKind(id);
  const out: Record<string, number> = {};
  for (const [name, def] of Object.entries(k?.params ?? {})) out[name] = def.default;
  return out;
}

/** New effect / sticker / freeze-frame lengths in frames at `rate`. */
export const effectDefaultFrames = (rate: number) => secFrames(CATALOG_T4.effects.default_s, rate);
export const stickerDefaultFrames = (rate: number) => secFrames(CATALOG_T4.stickers.default_s, rate);
export const freezeFrames = (rate: number) => secFrames(CATALOG_T4.freeze.default_s, rate);
/** The zoom punch's key offsets in frames at `rate` (4 and 12 at 30 fps). */
export function zoomPunchFrames(rate: number): { rise: number; end: number } {
  const rise = Math.max(1, secFrames(ZOOM_PUNCH.rise_s, rate));
  return { rise, end: Math.max(rise + 1, secFrames(ZOOM_PUNCH.end_s, rate)) };
}
