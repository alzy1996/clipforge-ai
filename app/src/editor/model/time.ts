/**
 * Frames, seconds and zoom for the timeline (docs/05 §7.2). Timeline time is whole frames at
 * `Project.fps`; zoom is pixels per second. Pure functions, no DOM.
 */

/** Frame rate used when the recording does not say (VOD #1 is 30). */
export const DEFAULT_FPS = 30;
const FPS_MIN = 1;
const FPS_MAX = 240;

/** Zoom limits, pixels per second of timeline. */
export const ZOOM_MIN = 2;
export const ZOOM_MAX = 400;
/** Zoom for an empty project (nothing to fit). */
export const ZOOM_DEFAULT = 10;
/** Fit leaves this share of the viewport free on the right. */
export const FIT_MARGIN = 0.05;

/** Ruler label steps, seconds; the first one that puts labels this far apart wins. */
export const RULER_STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600] as const;
export const RULER_LABEL_MIN_PX = 64;
/** Minor ticks: candidate steps (seconds) and how close they may get. */
const RULER_MINOR_S = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300] as const;
const RULER_MINOR_MIN_PX = 8;

const pad2 = (n: number) => String(n).padStart(2, "0");

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * The timeline rate for a recording: fps_num / fps_den rounded (30000/1001 → 30), 30 when the
 * numbers are missing or broken, kept within 1 … 240.
 */
export function fpsOf(fpsNum: number | null | undefined, fpsDen: number | null | undefined): number {
  if (typeof fpsNum !== "number" || !Number.isFinite(fpsNum) || fpsNum <= 0) return DEFAULT_FPS;
  const den = typeof fpsDen === "number" && Number.isFinite(fpsDen) && fpsDen > 0 ? fpsDen : 1;
  return clamp(Math.round(fpsNum / den), FPS_MIN, FPS_MAX);
}

/** The parts of a project the source rate is read from (a project from before T3 may lack `rate`). */
export interface RateLike {
  fps: number;
  rate?: { num: number; den: number } | null;
}

/**
 * The project's exact source rate in frames per second, num / den (docs/05 §8.2): every conversion
 * between timeline frames and source seconds uses it (one timeline frame = one source frame at speed
 * 1). `p.fps` (rounded) is for labels only. Without a usable `rate`, `p.fps`.
 */
export function srcRate(p: RateLike): number {
  const r = p.rate;
  if (r && typeof r.num === "number" && typeof r.den === "number" && r.num > 0 && r.den > 0 && Number.isFinite(r.num / r.den)) return r.num / r.den;
  return p.fps;
}

/**
 * The exact rate of a recording for a project at `fps` (= fpsOf of it): num / den when they are
 * whole positive numbers that round to `fps`; {fps, 1} otherwise, and for a variable-rate recording
 * (docs/02: "VFR → CFR at the rounded average").
 */
export function rateOf(fpsNum: number | null | undefined, fpsDen: number | null | undefined, isVfr: boolean, fps = fpsOf(fpsNum, fpsDen)): { num: number; den: number } {
  const whole = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
  if (isVfr || !whole(fpsNum) || !whole(fpsDen) || Math.round(fpsNum / fpsDen) !== fps) return { num: fps, den: 1 };
  return { num: fpsNum, den: fpsDen };
}

/** Seconds → the nearest whole frame. */
export function secToFrames(s: number, fps: number): number {
  return Math.round(s * fps);
}

/** Frames → seconds. */
export function framesToSec(f: number, fps: number): number {
  return f / fps;
}

/** Whole seconds and the frame within the second, for the clock formatters (negative → 0). */
function split(frames: number, fps: number): { h: number; m: number; s: number; ff: number } {
  const f = Math.max(0, Math.floor(frames));
  const total = Math.floor(f / fps);
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60, ff: f % fps };
}

/** Frames → "mm:ss", or "h:mm:ss" from one hour up (the play pill). */
export function fmtClock(frames: number, fps: number): string {
  const { h, m, s } = split(frames, fps);
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

/** Frames → "mm:ss:ff" (ff = frame within the second), "h:mm:ss:ff" from one hour up. */
export function fmtTimecode(frames: number, fps: number): string {
  const { h, m, s, ff } = split(frames, fps);
  const base = `${pad2(m)}:${pad2(s)}:${pad2(ff)}`;
  return h > 0 ? `${h}:${base}` : base;
}

/** Keeps a zoom (px per second) within ZOOM_MIN … ZOOM_MAX; a broken number becomes ZOOM_DEFAULT. */
export function clampZoom(pxPerSec: number): number {
  return Number.isFinite(pxPerSec) ? clamp(pxPerSec, ZOOM_MIN, ZOOM_MAX) : ZOOM_DEFAULT;
}

/** The zoom that shows the whole project in `viewportPx` with FIT_MARGIN free on the right. */
export function fitZoom(totalFrames: number, fps: number, viewportPx: number): number {
  if (!(totalFrames > 0) || !(fps > 0) || !(viewportPx > 0)) return ZOOM_DEFAULT;
  return clampZoom((viewportPx * (1 - FIT_MARGIN)) / (totalFrames / fps));
}

/**
 * The scroll position after a zoom change that keeps the time under `anchorPx` (pixels from the
 * lanes' visible left edge, e.g. the mouse) in place. Never below 0.
 */
export function zoomAround(oldZoom: number, newZoom: number, anchorPx: number, scrollX: number): number {
  const t = (scrollX + anchorPx) / oldZoom;
  return Math.max(0, t * newZoom - anchorPx);
}

/**
 * Ruler spacing for a zoom: `labelSec` is the first step in RULER_STEPS_S whose labels are at
 * least RULER_LABEL_MIN_PX apart (the largest step when none is); `minorPerLabel` is how many minor
 * intervals one label step holds (the finest nice division at least 8 px wide, 1 = none).
 */
export function rulerStep(pxPerSec: number): { labelSec: number; minorPerLabel: number } {
  const z = clampZoom(pxPerSec);
  const labelSec = RULER_STEPS_S.find((s) => s * z >= RULER_LABEL_MIN_PX) ?? RULER_STEPS_S[RULER_STEPS_S.length - 1];
  const minor = RULER_MINOR_S.find((m) => {
    const parts = labelSec / m;
    return m < labelSec && Math.abs(parts - Math.round(parts)) < 1e-9 && m * z >= RULER_MINOR_MIN_PX;
  });
  return { labelSec, minorPerLabel: minor === undefined ? 1 : Math.round(labelSec / minor) };
}
