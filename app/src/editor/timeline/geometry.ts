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
