/**
 * T5 (docs/05 §9.2): where the parts of an audio block are drawn and which one a press hits.
 *
 * An audio block shows its volume line (points joined by straight lines, dB drawn on a square-root
 * gain scale so 0 dB sits a third of the way down and the bottom is −60 dB), its fades as shaded
 * corners, and a fade handle (a 10 px square) at each top corner, which slides in with its fade.
 *
 * Hit priority on an audio block (the UI contract): volume point (8 px radius) > fade handle (10 px
 * square) > trim zone (8 px edges) > volume line (±4 px) > move. Pure: px in, a target out, so the
 * order is unit-tested (audioHit.test.ts) and Timeline.tsx only reads the result.
 */
import { volDbAt } from "../model/audio";
import { VOL_DB_MAX, VOL_DB_MIN, type AudioItem } from "../model/types";
import { LANE_H, TRIM_PX, blockBox, trimStartInset } from "./geometry";

/** A volume point is hit within this radius (px). */
export const VOL_POINT_HIT_PX = 8;
/** A fade handle is this square (px), flush with the block's top. */
export const FADE_HANDLE_PX = 10;
/** The volume line is hit this far above or below it (px). */
export const VOL_LINE_HIT_PX = 4;
/** The line is drawn between these insets from the block's top and bottom (px). */
export const VOL_PAD_PX = 4;
/** Narrower blocks have no fade handles or line points to hit (only trim and move). */
export const AUDIO_PARTS_MIN_PX = 28;

const GAIN_MAX = Math.pow(10, VOL_DB_MAX / 20);

/** The block as drawn: its width and height (px), px per frame, and px from item start to the drawn left. */
export interface AudioGeom {
  w: number;
  h: number;
  /** Px per timeline frame (zoom / fps). */
  ppf: number;
  /** The drawn block starts this many px after the item's true start (BLOCK_INSET_PX, or 0). */
  inset: number;
  /** The start trim zone begins this far in (trimStartInset), 0 for most blocks. */
  startInset?: number;
}

/** The geometry of an audio item's block as Block.tsx draws it (the same blockBox and start inset). */
export function audioGeom(it: Pick<AudioItem, "start" | "dur">, fps: number, zoom: number, room?: number, prevEnd?: number): AudioGeom {
  const startPx = (it.start / fps) * zoom;
  const { left, width } = blockBox(startPx, (it.dur / fps) * zoom, room);
  return { w: width, h: LANE_H, ppf: zoom / fps, inset: left - startPx, startInset: trimStartInset(left, width, prevEnd) };
}

export type AudioHit =
  | { kind: "point"; at: number }
  | { kind: "fade"; side: "in" | "out" }
  | { kind: "trim"; edge: "start" | "end" }
  | { kind: "line"; at: number; gainDb: number }
  | { kind: "move" };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** The y (px from the block's top) of a dB value on a block `h` px high. */
export function yOfDb(db: number, h: number): number {
  const g = Math.pow(10, clamp(db, VOL_DB_MIN, VOL_DB_MAX) / 20);
  const frac = 1 - Math.sqrt(g / GAIN_MAX);
  return VOL_PAD_PX + frac * Math.max(0, h - 2 * VOL_PAD_PX);
}

/** The dB at a y on a block `h` px high (the inverse of {@link yOfDb}, clamped −60 … +6). */
export function dbOfY(y: number, h: number): number {
  const span = Math.max(1, h - 2 * VOL_PAD_PX);
  const frac = clamp((y - VOL_PAD_PX) / span, 0, 1);
  if (frac <= 0) return VOL_DB_MAX;
  const g = GAIN_MAX * (1 - frac) * (1 - frac);
  if (g <= 0) return VOL_DB_MIN;
  return clamp(20 * Math.log10(g), VOL_DB_MIN, VOL_DB_MAX);
}

/** Block x (px from the drawn left) of a local frame. */
export function xOfLocal(local: number, g: AudioGeom): number {
  return local * g.ppf - g.inset;
}

/** The local frame (fractional) under a block x. */
export function localOfX(x: number, g: AudioGeom): number {
  return g.ppf > 0 ? (x + g.inset) / g.ppf : 0;
}

/** The fade handles' left edges (px): each sits at its fade's end, kept inside the block. */
export function fadeHandles(it: Pick<AudioItem, "fadeIn" | "fadeOut" | "dur">, g: AudioGeom): { in: number; out: number } {
  const hi = Math.max(0, g.w - FADE_HANDLE_PX);
  const fin = xOfLocal(it.fadeIn ?? 0, g);
  const fout = xOfLocal(it.dur - (it.fadeOut ?? 0), g);
  return {
    in: clamp(fin - FADE_HANDLE_PX / 2, 0, hi),
    out: clamp(fout - FADE_HANDLE_PX / 2, 0, hi),
  };
}

/** The volume line's points in block px (a line with one point is flat across the block). */
export function volPolyline(it: Pick<AudioItem, "vol" | "dur">, g: AudioGeom): { x: number; y: number }[] {
  const vol = it.vol;
  if (!vol || !vol.length) return [];
  const pts = vol.map((v) => ({ x: xOfLocal(v.at, g), y: yOfDb(v.gainDb, g.h) }));
  const out = [{ x: Math.min(0, pts[0].x), y: pts[0].y }, ...pts, { x: Math.max(g.w, pts[pts.length - 1].x), y: pts[pts.length - 1].y }];
  return out;
}

/**
 * What a press at (x, y) block px hits (see the file comment for the order). `it` is the audio
 * item; a locked track should not ask (it only selects).
 */
export function hitAudio(it: Pick<AudioItem, "fadeIn" | "fadeOut" | "dur" | "vol">, g: AudioGeom, x: number, y: number): AudioHit {
  const parts = g.w >= AUDIO_PARTS_MIN_PX;
  // 1. A volume point (the nearest within the radius).
  if (parts && it.vol?.length) {
    let best: { at: number; d: number } | null = null;
    for (const v of it.vol) {
      const d = Math.hypot(x - xOfLocal(v.at, g), y - yOfDb(v.gainDb, g.h));
      if (d <= VOL_POINT_HIT_PX && (!best || d < best.d)) best = { at: v.at, d };
    }
    if (best) return { kind: "point", at: best.at };
  }
  // 2. A fade handle (10 px square at the top; the out handle wins where both overlap at the end).
  if (parts && y >= 0 && y <= FADE_HANDLE_PX) {
    const h = fadeHandles(it, g);
    const inOut = x >= h.out && x <= h.out + FADE_HANDLE_PX;
    const inIn = x >= h.in && x <= h.in + FADE_HANDLE_PX;
    if (inIn && inOut) return { kind: "fade", side: x < g.w / 2 ? "in" : "out" };
    if (inIn) return { kind: "fade", side: "in" };
    if (inOut) return { kind: "fade", side: "out" };
  }
  // 3. The trim zones at both ends.
  const s0 = g.startInset ?? 0;
  if (x >= s0 && x < s0 + TRIM_PX) return { kind: "trim", edge: "start" };
  if (x > g.w - TRIM_PX && x <= g.w) return { kind: "trim", edge: "end" };
  // 4. The volume line.
  if (parts && it.vol?.length) {
    const local = clamp(localOfX(x, g), 0, it.dur);
    const db = volDbAt(it.vol, local);
    if (Math.abs(y - yOfDb(db, g.h)) <= VOL_LINE_HIT_PX) return { kind: "line", at: Math.round(local), gainDb: db };
  }
  return { kind: "move" };
}

/** A fade length (frames) for a fade handle dragged to block x: in from the start, out from the end. */
export function fadeAtX(side: "in" | "out", x: number, it: Pick<AudioItem, "dur">, g: AudioGeom): number {
  const local = localOfX(x, g);
  return Math.round(clamp(side === "in" ? local : it.dur - local, 0, it.dur));
}
