/**
 * The render plan as the engine reads it (engine/clipforge_engine/timeline.py "plan v2"). The app's
 * plan (model/plan.ts) is what the preview draws; packages B and D wrote the two halves of v2 apart,
 * and the T4 join gate found them naming the same things differently. This maps one onto the other at
 * the export boundary, so neither renderer changes:
 *
 * - Layer `tf.op` → `tf.opacity`; `color {expr, mix, look, strength}` → `{look, strength, exposure,
 *   contrast, saturation}` (read back from the lutrgb expression and the mixer's first row);
 *   `radius` → `mask`: a staged grey PNG (white = shown) at the layer's constant w × h; in 9:16
 *   blur-fit (`plan.fit`) the bottom layer of each span gets `bg` (layout C: the layout-A crop, blurred
 *   and darkened, render profile c_blur_radius at c_blur_h scaled to the output height).
 * - TransSpan `over` → `layers`.
 * - Fx: shake `sw, sh` → `w, h`; glow `{r, t, amount}` → `{thr, r, o}`; `item` dropped.
 * - ASpan: `src: "mix"` → no src (speed 1); `src: "game"` → `speed`, and on a ramp `src` = the VOD
 *   second at every frame edge (f1 − f0 + 1 of them, the time map's). v4 (T5) `origin` ("file" /
 *   "sfx", `clip` = the asset id) and `env` ({f, db} breakpoints: volume line + duck) pass through as
 *   they are: timeline.check_plan and mixer.py read the same names.
 */
import { cropFor, LUMA709, type ASpan, type FxSpan, type Layer, type PlanColor, type RenderPlan, type VSpan } from "../model/plan";
import { srcTimeAt } from "../model/timeMap";

/** 9:16 blur-fit background (stages/render.py layout C; profiles/generic.json render.vertical). */
export const BLUR_FIT = Object.freeze({ blurH: 480, radius: 12, darken: 0.12 });

/** A mask the export must stage: name, size and corner radius in px. */
export interface MaskSpec {
  name: string;
  w: number;
  h: number;
  r: number;
}

type Obj = Record<string, unknown>;

/** The plan colour as the engine's {look, strength, exposure, contrast, saturation}. */
export function wireColor(c: PlanColor): Obj {
  let exposure = 0;
  let contrast = 1;
  const m = c.expr ? /^clip\(\(val\*([-0-9.e+]+)-127\.5\)\*([-0-9.e+]+)\+127\.5,0,255\)$/.exec(c.expr) : null;
  if (m) {
    exposure = Math.log2(Number(m[1]));
    contrast = Number(m[2]);
  }
  // Mixer row 0: rr = k0·(1 − s) + s.
  const saturation = c.mix ? (c.mix[0] - LUMA709[0]) / (1 - LUMA709[0]) : 1;
  const r9 = (x: number) => Math.round(x * 1e9) / 1e9;
  return { look: c.look, strength: c.strength, exposure: r9(exposure), contrast: r9(contrast), saturation: r9(saturation) };
}

const first = (v: number | number[]) => (Array.isArray(v) ? v[0] : v);
const isConst = (v: number | number[]) => !Array.isArray(v) || v.every((x) => x === v[0]);

function wireLayer(l: Layer, masks: Map<string, MaskSpec>): Obj {
  const { tf, color, radius, ...rest } = l;
  const out: Obj = { ...rest };
  if (tf) {
    const { op, ...pos } = tf;
    out.tf = { ...pos, opacity: op };
    if ((radius ?? 0) > 0 && isConst(tf.w) && isConst(tf.h)) {
      const w = first(tf.w);
      const h = first(tf.h);
      const r = Math.round((radius as number) * Math.min(w, h));
      if (r > 0) {
        const name = `mask_${w}x${h}_${r}.png`;
        masks.set(name, { name, w, h, r });
        out.mask = name;
      }
    }
  }
  if (color) out.color = wireColor(color);
  return out;
}

function wireFx(e: FxSpan): Obj {
  switch (e.fx) {
    case "shake":
      return { fx: "shake", w: e.sw, h: e.sh, x: e.x, y: e.y };
    case "blur":
      return { fx: "blur", r: e.r };
    case "glow":
      return { fx: "glow", thr: Math.min(254, Math.max(0, Math.round(255 * e.t))), r: e.r, o: e.amount };
    case "rgbSplit":
      return { fx: "rgbSplit", d: e.d };
  }
}

function wireAudio(a: ASpan, rate: number): Obj {
  const { src, ramp, ...rest } = a;
  const out: Obj = { ...rest };
  if (src === "mix") {
    out.speed = 1;
    return out;
  }
  if (ramp && ramp.length) {
    const timed = { srcIn: a.srcIn, speed: a.speed, ramp };
    const edges: number[] = [];
    for (let k = 0; k <= a.f1 - a.f0; k++) edges.push(Math.max(0, srcTimeAt(timed, k, rate)));
    edges[0] = a.srcIn;
    for (let i = 1; i < edges.length; i++) if (edges[i] < edges[i - 1]) edges[i] = edges[i - 1];
    out.src = edges;
  }
  return out;
}

/** The engine's plan for `plan`, and the masks it names (to stage next to it). */
export function toEngine(plan: RenderPlan): { plan: Obj; masks: MaskSpec[] } {
  const masks = new Map<string, MaskSpec>();
  const blur = plan.fit === "blurFit";
  const bgOf = () => {
    const crop = cropFor("9x16", plan.src.w, plan.src.h);
    const radius = Math.max(1, Math.round((BLUR_FIT.radius * plan.out.h) / BLUR_FIT.blurH));
    return { crop, r: Math.min(1024, radius), dark: Math.round(255 * BLUR_FIT.darken) };
  };
  const withBg = (o: Obj): Obj => (blur && "tf" in o ? { ...o, bg: bgOf() } : o);
  const rate = plan.rate.num / plan.rate.den;
  const video = plan.video.map((s: VSpan): Obj => {
    const fx = s.fx?.length ? { fx: s.fx.map(wireFx) } : {};
    if (s.t === "black") return { t: "black", f0: s.f0, f1: s.f1 };
    if (s.t === "clip") {
      const layers = s.layers.map((l) => wireLayer(l, masks));
      if (layers.length) layers[0] = withBg(layers[0]);
      return { t: "clip", f0: s.f0, f1: s.f1, layers, ...fx };
    }
    const { over, a, b, fx: _fx, ...rest } = s;
    const out: Obj = {
      ...rest,
      a: a === "black" ? "black" : withBg(wireLayer(a, masks)),
      b: b === "black" ? "black" : withBg(wireLayer(b, masks)),
      ...fx,
    };
    if (over.length) out.layers = over.map((l) => wireLayer(l, masks));
    return out;
  });
  const audio = plan.audio.map((a) => wireAudio(a, rate));
  return { plan: { ...plan, video, audio }, masks: [...masks.values()] };
}

/** A mask PNG: white rounded rectangle on black (grey edges), w × h. Browser only. */
export async function maskPng(m: MaskSpec): Promise<Uint8Array> {
  const c = new OffscreenCanvas(m.w, m.h);
  const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
  g.fillStyle = "#000";
  g.fillRect(0, 0, m.w, m.h);
  g.fillStyle = "#fff";
  g.beginPath();
  g.roundRect(0, 0, m.w, m.h, m.r);
  g.fill();
  const blob = await c.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}
