/**
 * Timeline layout numbers (the T1 sizes in editor.css) and the pixel ↔ frame maths the timeline's
 * pointer code uses. Pure: no DOM except `cssScale`.
 */

/** Track head column, lanes' left edge (px). */
export const HEAD_W = 208;
/** Right column of every row: the vertical scrollbar's gutter (px). */
export const GUTTER_W = 13;
/** One track row and the lane inside it (px). */
export const ROW_H = 75;
export const LANE_H = 62;
/** Space above the first track (px). */
export const TRACKS_PAD = 10;
/** A pointer must move this far before a drag starts (px). */
export const DRAG_PX = 3;

/** Frames → px from time 0 at a zoom (px per second). */
export function framesToPx(frames: number, fps: number, zoom: number): number {
  return (frames / fps) * zoom;
}

/** Smallest drawn width of a block (px), so a very short item can still be seen and grabbed. */
export const MIN_BLOCK_PX = 4;
/** Blocks are drawn this far in from each end (px): two blocks that touch show a 2 px gap. */
export const BLOCK_INSET_PX = 1;

/**
 * Where a block is drawn on its lane (px): its true span, at least MIN_BLOCK_PX wide but never into
 * the next block (`room`: px from its start to the next block's start on the track), and inset by
 * BLOCK_INSET_PX at each end once it is wide enough to spare it.
 */
export function blockBox(startPx: number, widthPx: number, room = Number.POSITIVE_INFINITY): { left: number; width: number } {
  const width = Math.max(widthPx, Math.min(MIN_BLOCK_PX, room));
  const inset = width >= MIN_BLOCK_PX + 4 * BLOCK_INSET_PX ? BLOCK_INSET_PX : 0;
  return { left: startPx + inset, width: width - 2 * inset };
}

/** How far a block's end tab reaches past its end (px; editor.css `.ed-edge`). */
export const EDGE_TAB_PX = 7;
/** The width of a block's trim zones (px; timeline.css `.tl-trim`). */
export const TRIM_PX = 8;

/**
 * How far in from a block's drawn start its start trim zone begins (px), so the end tab of the block
 * before it, drawn EDGE_TAB_PX past that block's end, stays that block's end (V2-R1). `prevEnd` is
 * where the block before it on the track is drawn to (none: 0). The zone never leaves the block.
 */
export function trimStartInset(left: number, width: number, prevEnd?: number): number {
  if (prevEnd === undefined) return 0;
  return Math.max(0, Math.min(prevEnd + EDGE_TAB_PX - left, width - TRIM_PX));
}

/** A lane x (px from the lanes' visible left edge) → the frame under it, not rounded. */
export function frameAtX(x: number, scrollX: number, fps: number, zoom: number): number {
  return zoom > 0 ? ((x + scrollX) / zoom) * fps : 0;
}

/** The track row at a y in the tracks' scrolled content (px), clamped to 0 … rows − 1. */
export function rowAtY(y: number, rows: number): number {
  return Math.min(Math.max(0, rows - 1), Math.max(0, Math.floor((y - TRACKS_PAD) / ROW_H)));
}

/** Rows whose lane overlaps the content band [y0, y1] (px). */
export function rowsInBand(y0: number, y1: number, rows: number): number[] {
  const out: number[] = [];
  const [a, b] = y0 <= y1 ? [y0, y1] : [y1, y0];
  for (let r = 0; r < rows; r++) {
    const top = TRACKS_PAD + r * ROW_H;
    if (top < b && top + LANE_H > a) out.push(r);
  }
  return out;
}

/**
 * The 13-dot group between two ruler labels (the T1 look): it fills the middle 60 % of the step,
 * with fewer dots (an odd number, so one sits in the middle) when the step is too short for 13.
 */
export function rulerDots(stepPx: number): number {
  const fit = Math.floor((stepPx * 0.6) / 3.7) + 1;
  const n = Math.min(13, Math.max(0, fit));
  return n % 2 === 0 ? n - 1 : n;
}

/** "mm : ss" (the T1 ruler label) from "mm:ss" / "h:mm:ss". */
export function rulerLabel(clock: string): string {
  return clock.split(":").join(" : ");
}

/** A speed as the timeline writes it: "1.5", "0.25" (one decimal unless the second one counts). */
export function speedNumber(speed: number): string {
  return Number.isInteger(Math.round(speed * 100) / 10) ? speed.toFixed(1) : speed.toFixed(2);
}

/** Screen px per CSS px of an element (the demo scales the window down with CSS zoom; 1 in the app). */
export function cssScale(el: HTMLElement): number {
  const w = el.offsetWidth;
  const r = el.getBoundingClientRect().width;
  return w > 0 && r > 0 ? r / w : 1;
}

// --- transition chips (docs/05 §8.7) -------------------------------------------------------------

/** The chip band at the bottom of the MEDIA 1 lane (px): chips sit in it, clip end tabs stay above it. */
export const CHIP_BAND_H = 22;
/** Where the band starts in the lane (px from the lane's top): the end tabs are drawn only above it. */
export const CHIP_TOP = LANE_H - CHIP_BAND_H;
/** Narrowest drawn chip (px): a short transition at fit zoom is a few px of real window. */
export const CHIP_MIN_PX = 24;
/** Narrowest drawn edge half-chip (px). */
export const EDGE_CHIP_MIN_PX = 14;
/** Narrowest press area of a chip over the full band (px). */
export const CHIP_HIT_PX = 32;
/** A selected chip's stretch handle (px). */
export const HANDLE_PX = 10;
/** A stretch never moves faster than this many px per frame (at fit zoom 1 px was 15 frames). */
export const STRETCH_MIN_PX_PER_FRAME = 4;

/** A chip's drawn box and its press area (px on the lane's content). */
export interface ChipBox {
  left: number;
  width: number;
  hitLeft: number;
  hitWidth: number;
}

/**
 * A transition chip centred on its window [x0, x1) (px): drawn at least CHIP_MIN_PX wide, pressed over
 * at least CHIP_HIT_PX, both centred on the window.
 */
export function chipBox(x0: number, x1: number): ChipBox {
  const mid = (x0 + x1) / 2;
  const width = Math.max(x1 - x0, CHIP_MIN_PX);
  const hitWidth = Math.max(width, CHIP_HIT_PX);
  return { left: mid - width / 2, width, hitLeft: mid - hitWidth / 2, hitWidth };
}

/**
 * An edge fade's half-chip: from the timeline's start (`in`) or to MEDIA 1's end (`out`), its fade's
 * px long (at least EDGE_CHIP_MIN_PX); the press area grows inward to CHIP_HIT_PX.
 */
export function edgeChipBox(side: "in" | "out", edgePx: number, lengthPx: number): ChipBox {
  const width = Math.max(lengthPx, EDGE_CHIP_MIN_PX);
  const hitWidth = Math.max(width, CHIP_HIT_PX);
  if (side === "in") return { left: edgePx, width, hitLeft: edgePx, hitWidth };
  return { left: edgePx - width, width, hitLeft: edgePx - hitWidth, hitWidth };
}

/**
 * A stretch in progress (docs/05 §8.7): `grow` px the pointer moved since the press, already signed so
 * positive lengthens (right for an end handle, left for a start handle). `sides` = 2 for a transition
 * (both halves of its window move), 1 for an edge fade. Length = dur0 + sides·grow / s with
 * s = max(pxPerFrame, 4), snapped to `step` frames (0.1 s; 1 with Shift), clamped to the limits. `grow`
 * comes back clamped where the limits stop it, so the drawn handle stays under the pointer up to there.
 */
export function stretchDur(
  dur0: number,
  grow: number,
  pxPerFrame: number,
  step: number,
  lim: { min: number; max: number },
  sides: 1 | 2 = 2,
): { dur: number; grow: number } {
  const s = Math.max(pxPerFrame, STRETCH_MIN_PX_PER_FRAME);
  const st = Math.max(1, Math.round(step));
  const lo = Math.min(lim.min, lim.max);
  const hi = Math.max(lim.min, lim.max);
  const raw = dur0 + (sides * grow) / s;
  const snapped = Math.round(raw / st) * st;
  const dur = Math.min(hi, Math.max(lo, snapped));
  const gMin = ((lo - dur0) * s) / sides;
  const gMax = ((hi - dur0) * s) / sides;
  return { dur, grow: Math.min(gMax, Math.max(gMin, grow)) };
}
