/**
 * Where the preview's WebGL picture is drawn and how a plan crop maps onto a proxy texture
 * (docs/05 §8.4). Pure: LivePicture, the tiles and the tests call these.
 *
 * - The canvas backing store is the preview box in device pixels, capped at the export size (the
 *   plan's out size: 1920 × 1080 / 1080 × 1920) and, on a software renderer (SwiftShader, llvmpipe,
 *   WARP), at 960 × 540 (540 × 960 for 9:16): the transition shaders then stay inside a frame's time.
 * - The plan's crop is in source pixels (render.py's integers); the proxy is a scaled copy of the
 *   same picture, so the crop scales by texture / source size on each axis.
 */
import { cropFor, type Crop, type PlanOut } from "../model/plan";
import type { Aspect } from "../model/types";

export { cropFor };

/** The software-renderer cap, long side × short side. */
export const SOFT_CAP = Object.freeze({ long: 960, short: 540 });

/**
 * The canvas backing size for a preview box of `boxW × boxH` CSS px at `dpr`, keeping the out
 * aspect: the largest even size that fits the box in device px, the out size and, on a software
 * renderer, SOFT_CAP. Never below 2 × 2.
 */
export function backingSize(out: Pick<PlanOut, "w" | "h">, boxW: number, boxH: number, dpr: number, software: boolean): { w: number; h: number } {
  const ar = out.w / out.h;
  let maxW = out.w;
  let maxH = out.h;
  if (software) {
    const capW = ar >= 1 ? SOFT_CAP.long : SOFT_CAP.short;
    const capH = ar >= 1 ? SOFT_CAP.short : SOFT_CAP.long;
    maxW = Math.min(maxW, capW);
    maxH = Math.min(maxH, capH);
  }
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const bw = Math.max(1, boxW * d);
  const bh = Math.max(1, boxH * d);
  // The fitting width: limited by the box, the cap, and the height limits through the aspect.
  const w = Math.min(bw, bh * ar, maxW, maxH * ar);
  const even = (x: number) => Math.max(2, 2 * Math.floor(x / 2));
  const W = even(w);
  return { w: W, h: even(W / ar) };
}

/** A plan crop (source px) on a texture of `texW × texH` (texture px, possibly fractional). */
export function cropOnTexture(crop: Crop, src: { w: number; h: number }, texW: number, texH: number): { x: number; y: number; w: number; h: number } {
  const sx = texW / src.w;
  const sy = texH / src.h;
  return { x: crop.x * sx, y: crop.y * sy, w: crop.w * sx, h: crop.h * sy };
}

/** The crop of a format on a texture, for a source of `src` size (the plan's default when unknown). */
export function formatCrop(aspect: Aspect, src: { w: number; h: number }, texW: number, texH: number, cropX = 0.5): { x: number; y: number; w: number; h: number } {
  return cropOnTexture(cropFor(aspect, src.w, src.h, cropX), src, texW, texH);
}
