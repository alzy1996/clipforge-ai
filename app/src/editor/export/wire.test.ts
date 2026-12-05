import { describe, expect, it } from "vitest";
import { colorPlan, type RenderPlan } from "../model/plan";
import { srcTimeAt } from "../model/timeMap";
import { toEngine, wireColor } from "./wire";

const crop = { x: 0, y: 0, w: 1280, h: 720 };
const base = (over: Partial<RenderPlan>): RenderPlan =>
  ({
    v: 2,
    jobId: "j",
    vodId: "v",
    rev: 1,
    rate: { num: 30, den: 1 },
    frames: 30,
    out: { aspect: "16x9", w: 1920, h: 1080 },
    src: { w: 1280, h: 720, isVfr: false },
    fit: "crop",
    video: [],
    overlay: [],
    audio: [],
    ...over,
  }) as RenderPlan;

describe("export wire (plan v2 → engine)", () => {
  it("reads exposure, contrast and saturation back from the plan colour", () => {
    const pc = colorPlan({ look: "cool", strength: 0.7, exposure: 0.5, contrast: 1.2, saturation: 0.4 })!;
    expect(wireColor(pc)).toEqual({ look: "cool", strength: 0.7, exposure: 0.5, contrast: 1.2, saturation: 0.4 });
    const id = colorPlan({ look: "warm", strength: 1, exposure: 0, contrast: 1, saturation: 1 })!;
    expect(wireColor(id)).toEqual({ look: "warm", strength: 1, exposure: 0, contrast: 1, saturation: 1 });
  });

  it("renames tf.op, over and the fx fields; a rounded layer gets a mask", () => {
    const layer = { item: "i1", clip: "c", srcIn: 1, speed: 1, crop, tf: { x: 10, y: 20, w: 480, h: 270, rot: 0, op: 0.5 }, radius: 0.1 };
    const plan = base({
      video: [
        { t: "clip", f0: 0, f1: 10, layers: [layer], fx: [{ fx: "shake", item: "e", sw: 2000, sh: 1124, x: 3, y: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }] },
        { t: "trans", f0: 10, f1: 20, w0: 10, n: 10, kind: "fade", a: "black", b: { ...layer, tf: undefined, radius: undefined }, over: [layer], params: {}, fx: [{ fx: "glow", item: "g", r: 9, t: 0.6, amount: 0.3 }] },
        { t: "black", f0: 20, f1: 30, fx: [{ fx: "blur", item: "b", r: 4 }] },
      ],
    });
    const { plan: w, masks } = toEngine(plan);
    const v = w.video as Record<string, unknown>[];
    const l0 = (v[0].layers as Record<string, unknown>[])[0];
    expect(l0.tf).toEqual({ x: 10, y: 20, w: 480, h: 270, rot: 0, opacity: 0.5 });
    expect(l0.mask).toBe("mask_480x270_27.png");
    expect("radius" in l0).toBe(false);
    expect(masks).toEqual([{ name: "mask_480x270_27.png", w: 480, h: 270, r: 27 }]);
    expect(v[0].fx).toEqual([{ fx: "shake", w: 2000, h: 1124, x: 3, y: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }]);
    expect("over" in v[1]).toBe(false);
    expect((v[1].layers as unknown[]).length).toBe(1);
    expect(v[1].fx).toEqual([{ fx: "glow", thr: 153, r: 9, o: 0.3 }]);
    expect(v[2]).toEqual({ t: "black", f0: 20, f1: 30 });
  });

  it("blur-fit adds the layout C background under the bottom layer only", () => {
    const tf = { x: 0, y: 656, w: 1080, h: 608, rot: 0, op: 1 };
    const plan = base({
      out: { aspect: "9x16", w: 1080, h: 1920 },
      fit: "blurFit",
      video: [{ t: "clip", f0: 0, f1: 30, layers: [{ item: "a", clip: "c", srcIn: 0, speed: 1, crop, tf }, { item: "b", clip: "c", srcIn: 0, speed: 1, crop, tf }] }],
    });
    const ls = (toEngine(plan).plan.video as Record<string, unknown>[])[0].layers as Record<string, unknown>[];
    expect(ls[0].bg).toEqual({ crop: { x: 438, y: 0, w: 404, h: 720 }, r: 48, dark: 31 });
    expect("bg" in ls[1]).toBe(false);
  });

  it("audio: mix plays at speed 1; a ramped game span carries one VOD second per frame edge", () => {
    const ramp = [
      { src: 10, speed: 1 },
      { src: 11, speed: 0.25 },
      { src: 12, speed: 1 },
    ];
    const a = { item: "i", clip: "c", f0: 0, f1: 30, srcIn: 10, gain: 1, fadeIn: 0, fadeOut: 0, curve: "cut" as const };
    const { plan } = toEngine(base({ audio: [{ ...a, src: "mix", speed: 1 }, { ...a, src: "game", speed: 1, ramp }, { ...a, src: "game", speed: 2 }] }));
    const [mix, game, fast] = plan.audio as Record<string, unknown>[];
    expect(mix.speed).toBe(1);
    expect("src" in mix).toBe(false);
    const edges = game.src as number[];
    expect(edges.length).toBe(31);
    expect(edges[0]).toBe(10);
    expect(edges[30]).toBeCloseTo(srcTimeAt({ srcIn: 10, speed: 1, ramp }, 30, 30), 9);
    for (let i = 1; i < edges.length; i++) expect(edges[i]).toBeGreaterThanOrEqual(edges[i - 1]);
    expect(fast).toMatchObject({ speed: 2 });
    expect("src" in fast).toBe(false);
  });
});
