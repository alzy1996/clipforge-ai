import { describe, expect, it } from "vitest";
import { resolveFrame } from "./frame";
import {
  PLAN_OUT,
  colorCurve,
  colorPixel,
  colorPlan,
  layerBase,
  lrint,
  lut3dPixel,
  mixTables,
  needsCompositor,
  parseCube,
  planAt,
  renderPlan,
  shakeNoise,
  srcFrameOf,
  type ClipSpan,
  type Cube,
  type Layer,
  type RenderPlan,
  type TransSpan,
} from "./plan";
import { media, proj, stdTracks, testCtx, track, trans } from "./testkit";
import { durOf, srcFrames, srcTimeAt } from "./timeMap";
import type { Ctx, EffectItem, Item, MediaItem, Project, RampPoint, StillItem } from "./types";

const ctx: Ctx = testCtx();
const plan16 = (p: Project) => renderPlan(p, ctx, PLAN_OUT["16x9"]);
const R = 30;

/** A ramped media item: srcIn 100, 4 s of source with a 0.25× middle. */
function ramped(id: string, trackId: string, start: number, more: Partial<MediaItem> = {}): MediaItem {
  const ramp: RampPoint[] = [
    { src: 100, speed: 1 },
    { src: 101, speed: 0.25 },
    { src: 102, speed: 0.25 },
    { src: 104, speed: 1 },
  ];
  const dur = durOf({ speed: 1, ramp }, 100, 4, R);
  return media(id, trackId, start, dur, "a", 100, { ramp, srcLen: 4, ...more });
}

const still = (id: string, trackId: string, start: number, dur: number, srcAt = 150): StillItem => ({ id, kind: "still", trackId, start, dur, clipId: "a", srcAt });

const effect = (id: string, trackId: string, start: number, dur: number, fx: string, amount: number, more: Partial<EffectItem> = {}): EffectItem => ({
  id,
  kind: "effect",
  trackId,
  start,
  dur,
  fx,
  amount,
  params: fx === "shake" ? { freq: 8, seed: 1 } : fx === "glow" ? { threshold: 0.7 } : {},
  ...more,
});

const withFx = () => [...stdTracks(), track("t7", "fx", 1)];

function spanAt(plan: RenderPlan, f: number) {
  return plan.video.find((s) => s.f0 <= f && f < s.f1)!;
}

describe("plan v2 layers (docs/05 §9.1 Plan)", () => {
  it("a T3 project keeps one plain layer per clip span (no tf, no colour)", () => {
    const plan = plan16(proj([media("i1", "t1", 0, 90), media("i2", "t1", 90, 60, "b", 200)]));
    expect(plan.v).toBe(2);
    for (const s of plan.video) {
      expect(s.t).toBe("clip");
      const c = s as ClipSpan;
      expect(c.layers).toHaveLength(1);
      expect(c.layers[0].tf).toBeUndefined();
      expect(c.layers[0].color).toBeUndefined();
    }
  });

  it("a filling MEDIA 2 clip hides MEDIA 1; a PiP draws over it with integer geometry", () => {
    const cover = plan16(proj([media("i1", "t1", 0, 90), media("i2", "t2", 30, 30, "b", 200)]));
    expect((spanAt(cover, 40) as ClipSpan).layers.map((l) => l.item)).toEqual(["i2"]);
    const pip = media("i2", "t2", 30, 30, "b", 200, { tf: { x: 0.25, y: 0.25, scale: 0.5, rotation: 0, opacity: 1 } });
    const plan = plan16(proj([media("i1", "t1", 0, 90), pip]));
    const s = spanAt(plan, 40) as ClipSpan;
    expect(s.layers.map((l) => l.item)).toEqual(["i1", "i2"]);
    // Geometry on the export's integer grid, exactly: a quarter of 1920 × 1080 at the top-left.
    expect(s.layers[1].tf).toEqual({ x: 0, y: 0, w: 960, h: 540, rot: 0, op: 1 });
    expect([s.f0, s.f1]).toEqual([30, 60]);
  });

  it("per-frame arrays only where a value moves (keyed rotation), scalars elsewhere", () => {
    const it0 = media("i1", "t1", 0, 30, "a", 100, {
      tf: { x: 0.5, y: 0.5, scale: 0.5, rotation: 0, opacity: 0.5 },
      kf: { rotation: [{ at: 0, v: 0, ease: "linear" }, { at: 10, v: 90, ease: "linear" }] },
    });
    const l = (plan16(proj([it0])).video[0] as ClipSpan).layers[0];
    const tf = l.tf!;
    expect(tf.w).toBe(960);
    expect(tf.op).toBe(0.5);
    expect(Array.isArray(tf.rot)).toBe(true);
    expect((tf.rot as number[]).slice(0, 11)).toEqual([0, 9, 18, 27, 36, 45, 54, 63, 72, 81, 90]);
    expect((tf.rot as number[])[29]).toBe(90);
  });

  it("an item's own crop is a share of the whole source, fitted inside the frame", () => {
    const base = layerBase({ crop: { l: 0.5, t: 0, r: 0, b: 0.5 } }, "crop", { x: 0, y: 0, w: 1920, h: 1080 }, { w: 1920, h: 1080 }, PLAN_OUT["16x9"]);
    expect(base.crop).toEqual({ x: 960, y: 0, w: 960, h: 540 });
    expect([base.w, base.h]).toEqual([1920, 1080]);
    const tall = layerBase({ crop: { l: 0.4, t: 0, r: 0.4, b: 0 } }, "crop", { x: 0, y: 0, w: 1920, h: 1080 }, { w: 1920, h: 1080 }, PLAN_OUT["16x9"]);
    expect(tall.h).toBe(1080);
    expect(tall.w).toBeCloseTo(384, 6);
    // blurFit 9:16: the whole source fitted to the width.
    const fit = layerBase({}, "blurFit", { x: 656, y: 0, w: 608, h: 1080 }, { w: 1920, h: 1080 }, PLAN_OUT["9x16"]);
    expect([fit.crop.w, fit.w, fit.h]).toEqual([1920, 1080, 607.5]);
  });

  it("keeps the 9:16 format crop for plain layers", () => {
    const p = proj([media("i1", "t1", 0, 30)]);
    const plan = renderPlan(p, ctx, PLAN_OUT["9x16"]);
    expect(plan.fit).toBe("crop");
    expect((plan.video[0] as ClipSpan).layers[0].tf).toBeUndefined();
    const fit = renderPlan({ ...p, fit9x16: "blurFit" }, ctx, PLAN_OUT["9x16"]);
    expect(fit.fit).toBe("blurFit");
    const l = (fit.video[0] as ClipSpan).layers[0];
    expect(l.tf).toEqual({ x: 0, y: 656, w: 1080, h: 608, rot: 0, op: 1 });
  });
});

describe("ramps, stills, transitions next to stills", () => {
  it("a ramped layer carries the time map's frame-pick list, and planAt / resolveFrame use it", () => {
    const it0 = ramped("i1", "t1", 0);
    const p = proj([it0]);
    const plan = plan16(p);
    const l = (plan.video[0] as ClipSpan).layers[0];
    expect(l.srcFrames).toEqual(srcFrames(it0, it0.dur, R));
    for (const f of [0, 10, 40, 75, it0.dur - 1]) {
      const at = planAt(plan, f).layers[0];
      expect(at !== "black" && at.srcFrame).toBe(srcFrames(it0, it0.dur, R)[f]);
      expect(at !== "black" && at.srcTime).toBeCloseTo(srcTimeAt(it0, f, R), 9);
      expect(resolveFrame(p, f).picture!.srcTime).toBeCloseTo(srcTimeAt(it0, f, R), 9);
    }
    // The slow middle repeats source frames (0.25×: each about 4 times).
    const mid = l.srcFrames!.filter((x) => x === 3045);
    expect(mid.length).toBeGreaterThanOrEqual(3);
  });

  it("no voice-bearing sound on any ramped frame: only the game-only track, at the ramp's speed", () => {
    const it0 = ramped("i1", "t1", 0);
    const p = proj([it0, media("i2", "t1", it0.dur, 30, "b", 200)]);
    const plan = plan16(p);
    for (let f = 0; f < it0.dur; f++) {
      const s = planAt(plan, f).sounds;
      expect(s.filter((x) => x.src === "mix")).toEqual([]);
      const g = s.find((x) => x.item === "i1");
      expect(g?.src).toBe("game");
      expect(g?.srcTime).toBeCloseTo(srcTimeAt(it0, f, R), 6);
    }
    expect(planAt(plan, 40).sounds[0].speed).toBeLessThan(1);
    // The clip after it (speed 1) carries its mixed sound as before.
    expect(planAt(plan, it0.dur + 5).sounds.map((x) => [x.item, x.src])).toEqual([["i2", "mix"]]);
    // The preview's frame view: no voice sound, the game sound listed apart.
    expect(resolveFrame(p, 40).sounds).toEqual([]);
    expect(resolveFrame(p, 40).game.map((g) => g.item.id)).toEqual(["i1"]);
  });

  it("a still shows one source frame for its whole length and needs the compositor", () => {
    const p = proj([media("i1", "t1", 0, 30), still("i2", "t1", 30, 30, 150), media("i3", "t1", 60, 30, "a", 101)]);
    const plan = plan16(p);
    const s = spanAt(plan, 40) as ClipSpan;
    expect(s.layers[0].still).toBe(true);
    const a = planAt(plan, 31).layers[0];
    const b = planAt(plan, 58).layers[0];
    expect(a !== "black" && b !== "black" && [a.srcFrame, b.srcFrame, a.speed]).toEqual([srcFrameOf(150, plan.rate), srcFrameOf(150, plan.rate), 0]);
    expect(needsCompositor(planAt(plan, 40))).toBe(true);
    expect(needsCompositor(planAt(plan, 10))).toBe(false);
    expect(resolveFrame(p, 40).picture!.item.id).toBe("i2");
  });

  it("draws the transition into and out of a still", () => {
    const p = proj([media("i1", "t1", 0, 60), still("i2", "t1", 60, 30, 150), media("i3", "t1", 90, 60, "a", 101)], undefined, 100, {
      transitions: [trans("x1", "i1", 10), trans("x2", "i2", 10)],
    });
    const ts = plan16(p).video.filter((s): s is TransSpan => s.t === "trans");
    expect(ts.map((t) => [t.w0, (t.a as Layer).item, (t.b as Layer).item])).toEqual([
      [55, "i1", "i2"],
      [85, "i2", "i3"],
    ]);
  });

  it("an edge fade carries the layers over MEDIA 1 (the whole picture fades)", () => {
    const pip = media("i2", "t2", 0, 30, "b", 200, { tf: { x: 0.8, y: 0.2, scale: 0.25, rotation: 0, opacity: 1 } });
    const p = proj([media("i1", "t1", 0, 90), pip], undefined, 100, { fadeIn: 15 });
    const first = plan16(p).video[0] as TransSpan;
    expect([first.t, first.params.edge, first.a, first.over.map((l) => l.item)]).toEqual(["trans", 1, "black", ["i2"]]);
  });
});

describe("effects per span", () => {
  it("cuts spans at effect edges and keys amount per frame", () => {
    const fx = effect("e1", "t7", 30, 30, "blur", 0.5, { kf: { amount: [{ at: 0, v: 0, ease: "linear" }, { at: 10, v: 1, ease: "linear" }] } });
    const plan = plan16(proj([media("i1", "t1", 0, 90), fx], withFx()));
    expect(plan.video.map((s) => [s.f0, s.f1, s.fx?.length ?? 0])).toEqual([
      [0, 30, 0],
      [30, 60, 1],
      [60, 90, 0],
    ]);
    const b = plan.video[1].fx![0];
    expect(b.fx).toBe("blur");
    const r = (b as { r: number[] }).r;
    expect(r[0]).toBe(0);
    expect(r[10]).toBe(Math.round(0.02 * 1080));
    expect(planAt(plan, 40).fx).toEqual([{ fx: "blur", r: Math.round(0.02 * 1080) }]);
  });

  it("shake: fixed scale, seeded offsets inside the margin, the same for the same seed", () => {
    const plan = plan16(proj([media("i1", "t1", 0, 90), effect("e1", "t7", 0, 60, "shake", 1)], withFx()));
    const s = plan.video[0].fx![0] as { sw: number; sh: number; x: number[]; y: number[] };
    const mx = Math.round(1920 * 0.03);
    expect([s.sw, s.sh]).toEqual([1920 + 2 * mx, 1080 + 2 * Math.round(1080 * 0.03)]);
    expect(s.x.every((x) => x >= 0 && x <= 2 * mx)).toBe(true);
    expect(new Set(s.x).size).toBeGreaterThan(5);
    expect(shakeNoise(1, 8, 0.5)).toEqual(shakeNoise(1, 8, 0.5));
    expect(shakeNoise(1, 8, 0.5)).not.toEqual(shakeNoise(2, 8, 0.5));
  });

  it("rgbSplit and glow numbers", () => {
    const items: Item[] = [media("i1", "t1", 0, 90), effect("e1", "t7", 0, 30, "rgbSplit", 0.5), effect("e2", "t7", 30, 30, "glow", 0.3)];
    const plan = plan16(proj(items, withFx()));
    expect(planAt(plan, 5).fx).toEqual([{ fx: "rgbSplit", d: Math.round(0.5 * 0.012 * 1920) }]);
    expect(planAt(plan, 35).fx).toEqual([{ fx: "glow", r: Math.round(0.008 * 1080), t: 0.7, amount: 0.3 }]);
  });
});

describe("colour maths (lutrgb, colorchannelmixer, lut3d trilinear)", () => {
  it("is absent when neutral, and the lutrgb expression parses back to the same table", () => {
    expect(colorPlan({ look: null, strength: 1, exposure: 0, contrast: 1, saturation: 1 })).toBeUndefined();
    const c = colorPlan({ look: null, strength: 1, exposure: 1, contrast: 1.2, saturation: 1 })!;
    expect(c.expr).toBe("clip((val*2-127.5)*1.2+127.5,0,255)");
    const t = colorCurve(c.expr);
    expect([t[0], t[64], t[100], t[200]]).toEqual([0, Math.trunc((64 * 2 - 127.5) * 1.2 + 127.5), Math.trunc((200 - 127.5) * 1.2 + 127.5), 255]);
    // Exposure −1: E = 0.5, truncation (not rounding).
    const d = colorCurve(colorPlan({ look: null, strength: 1, exposure: -1, contrast: 1, saturation: 1 })!.expr);
    expect(d[3]).toBe(Math.trunc(3 * 0.5));
  });

  it("saturation rows are BT.709 and each mixer term is lrint'ed", () => {
    const c = colorPlan({ look: null, strength: 1, exposure: 0, contrast: 1, saturation: 0 })!;
    expect(c.mix).toEqual([0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722]);
    expect([lrint(0.5), lrint(1.5), lrint(2.5), lrint(-0.5), lrint(2.4)]).toEqual([0, 2, 2, 0, 2]);
    const t = mixTables(c.mix);
    expect(t[1 * 256 + 255]).toBe(lrint(255 * 0.7152));
    // Grey stays grey, and saturation 0 gives the summed luma.
    expect(colorPixel(c, [255, 0, 0], null)).toEqual([54, 54, 54]);
  });

  it("lut3d trilinear on an identity cube truncates like ffmpeg (128 → 127), and parses .cube text", () => {
    const S = 33;
    const lines = ["TITLE \"id\"", `LUT_3D_SIZE ${S}`];
    for (let b = 0; b < S; b++) for (let g = 0; g < S; g++) for (let r = 0; r < S; r++) lines.push(`${r / (S - 1)} ${g / (S - 1)} ${b / (S - 1)}`);
    const cube = parseCube(lines.join("\n")) as Cube;
    expect(cube.size).toBe(S);
    expect(lut3dPixel(cube, 0, 0, 0)).toEqual([0, 0, 0]);
    expect(lut3dPixel(cube, 255, 255, 255)).toEqual([255, 255, 255]);
    const mid = lut3dPixel(cube, 128, 64, 200);
    for (const [i, v] of [128, 64, 200].entries()) expect(Math.abs(mid[i] - v)).toBeLessThanOrEqual(1);
    // Strength 0.5 halfway between the look and the original, truncated.
    const half = colorPixel({ expr: null, mix: null, look: "x", strength: 0.5 }, [128, 64, 200], cube);
    expect(half).toEqual([0, 1, 2].map((i) => Math.trunc(mid[i] * 0.5 + [128, 64, 200][i] * 0.5)));
    expect(parseCube("LUT_3D_SIZE 2\n0 0 0")).toBeNull();
  });
});
