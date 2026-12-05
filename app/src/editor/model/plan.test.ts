import { describe, expect, it } from "vitest";
import { media, audio, proj, stdTracks, testCtx, text, trans, vod1Project } from "./testkit";
import type { Ctx, Project } from "./types";
import {
  PLAN_OUT,
  cropFor,
  evenPy,
  hasTransitions,
  planAt,
  renderPlan,
  roundHalfEven,
  seekTimeOf,
  soundGain,
  spanIndexAt,
  srcFrameOf,
  xfadeP,
  type RenderPlan,
  type TransSpan,
} from "./plan";

const ctx: Ctx = testCtx();
const plan16 = (p: Project) => renderPlan(p, ctx, PLAN_OUT["16x9"]);

/** MEDIA 1: i1 = a 0–300, i2 = b 300–450, i3 = c 450–540. */
const main3 = (more: Partial<Project> = {}, extra: Project["items"] = []) =>
  proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5), ...extra], stdTracks(), 100, more);

/** The spans cover [0, frames) with no gap or overlap, in order. */
function expectCover(plan: RenderPlan) {
  let f = 0;
  for (const s of plan.video) {
    expect(s.f0).toBe(f);
    expect(s.f1).toBeGreaterThan(s.f0);
    f = s.f1;
  }
  expect(f).toBe(plan.frames);
}

describe("plan numbers (docs/05 §8.3, Appendix A)", () => {
  it("xfadeP is vf_xfade's float32 1 − k/n, clipped", () => {
    expect(xfadeP(0, 15)).toBe(1);
    expect(xfadeP(8, 16)).toBe(0.5);
    expect(xfadeP(1, 3)).toBe(Math.fround(1 - Math.fround(1 / 3)));
    expect(xfadeP(2, 3)).toBe(Math.fround(1 - Math.fround(2 / 3)));
    expect(xfadeP(7, 15)).toBe(Math.fround(1 - Math.fround(7 / 15)));
    expect(xfadeP(20, 15)).toBe(0);
    expect(xfadeP(0, 0)).toBe(0);
    // Every value is a float32.
    for (let k = 0; k < 30; k++) expect(Math.fround(xfadeP(k, 30))).toBe(xfadeP(k, 30));
  });

  it("rounds half to even like Python (render.py's crop)", () => {
    expect([0.5, 1.5, 2.5, -0.5, -1.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, -0, -2, 2, 3]);
    expect(evenPy(403.2)).toBe(404);
    expect(evenPy(1)).toBe(2);
  });

  it("picks the source frame with +1e-6 and seeks half a frame into it, at 30/1 and 30000/1001", () => {
    expect(srcFrameOf(1, { num: 30, den: 1 })).toBe(30);
    expect(srcFrameOf(29 / 30 + 1e-9, { num: 30, den: 1 })).toBe(29);
    // Float error just under a frame edge still lands on it (+1e-6 frames).
    expect(srcFrameOf(1 - 1e-8, { num: 30, den: 1 })).toBe(30);
    const ntsc = { num: 30000, den: 1001 };
    expect(srcFrameOf(1001 / 30000, ntsc)).toBe(1);
    expect(srcFrameOf(100, ntsc)).toBe(2997);
    expect(seekTimeOf(30, { num: 30, den: 1 })).toBeCloseTo(30.5 / 30, 12);
    expect(seekTimeOf(2997, ntsc)).toBeCloseTo((2997.5 * 1001) / 30000, 12);
  });

  it("crops 9:16 like render.py layout A (whole even source pixels)", () => {
    expect(cropFor("9x16", 1280, 720)).toEqual({ x: 438, y: 0, w: 404, h: 720 });
    expect(cropFor("9x16", 1920, 1080)).toEqual({ x: 656, y: 0, w: 608, h: 1080 });
    expect(cropFor("9x16", 1920, 1080, 0)).toEqual({ x: 0, y: 0, w: 608, h: 1080 });
    expect(cropFor("9x16", 1920, 1080, 1)).toEqual({ x: 1312, y: 0, w: 608, h: 1080 });
    expect(cropFor("16x9", 1920, 1080)).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    for (const c of [cropFor("9x16", 1280, 720), cropFor("9x16", 1920, 1080), cropFor("16x9", 1440, 1080)]) {
      expect(Number.isInteger(c.x) && Number.isInteger(c.w) && c.x % 2 === 0 && c.w % 2 === 0).toBe(true);
    }
  });
});

describe("renderPlan video spans", () => {
  it("covers every frame with clip spans and black in gaps (no transitions: hard cuts)", () => {
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 330, 150, "b", 200)]);
    const plan = plan16(p);
    expectCover(plan);
    expect(plan.video.map((s) => [s.t, s.f0, s.f1])).toEqual([
      ["clip", 0, 300],
      ["black", 300, 330],
      ["clip", 330, 480],
    ]);
    expect(hasTransitions(plan)).toBe(false);
  });

  it("is pure and JSON-stable (equal inputs give equal JSON)", () => {
    const p = main3({ transitions: [trans("x1", "i1", 16)] });
    expect(JSON.stringify(plan16(p))).toBe(JSON.stringify(plan16(structuredClone(p))));
    expect(JSON.parse(JSON.stringify(plan16(p)))).toEqual(plan16(p));
  });

  it("runs a transition window straddling the cut: pre = floor(n/2) frames before, the rest after", () => {
    const plan = plan16(main3({ transitions: [trans("x1", "i1", 15)] }));
    expectCover(plan);
    const t = plan.video.find((s): s is TransSpan => s.t === "trans")!;
    expect([t.f0, t.f1, t.w0, t.n, t.kind]).toEqual([293, 308, 293, 15, "fade"]);
    expect(t.a !== "black" && t.a.item).toBe("i1");
    expect(t.b !== "black" && t.b.item).toBe("i2");
    // b's head starts 7 frames early (srcIn at the window start = 200 s − 7/30 s).
    expect(t.b !== "black" && t.b.srcIn).toBeCloseTo(200 - 7 / 30, 9);
    const at = planAt(plan, 300);
    expect(at.trans).toMatchObject({ kind: "fade", k: 7, n: 15, p: xfadeP(7, 15) });
    expect(at.layers).toHaveLength(2);
  });

  it("dips and edge fades use a black layer", () => {
    const plan = plan16(main3({ fadeIn: 15, fadeOut: 10 } as Partial<Project>));
    expectCover(plan);
    const first = plan.video[0] as TransSpan;
    expect([first.t, first.f0, first.f1, first.a, first.params.edge]).toEqual(["trans", 0, 15, "black", 1]);
    const last = plan.video[plan.video.length - 1] as TransSpan;
    expect([last.t, last.f0, last.f1, last.b, last.params.edge]).toEqual(["trans", 530, 540, "black", 2]);
  });

  it("a MEDIA 2 item over a window splits it: the overlay's frames are its clip, the rest stay trans", () => {
    const tracks = stdTracks();
    const m2 = tracks.find((t) => t.kind === "media" && !t.main)!;
    const plan = plan16(main3({ transitions: [trans("x1", "i1", 16)] }, [media("o1", m2.id, 296, 6, "c", 10)]));
    expectCover(plan);
    expect(plan.video.filter((s) => s.f0 >= 290 && s.f1 <= 310).map((s) => [s.t, s.f0, s.f1])).toEqual([
      ["trans", 292, 296],
      ["clip", 296, 302],
      ["trans", 302, 308],
    ]);
    // The window keeps its own frame count: k runs on from w0 across the split.
    expect(planAt(plan, 303).trans).toMatchObject({ k: 11, n: 16 });
  });

  it("finds spans by binary search, fractional frames included", () => {
    const plan = plan16(main3({ transitions: [trans("x1", "i1", 16)] }));
    for (const f of [0, 1.5, 291.9, 292, 299.99, 307, 308, 539]) {
      const i = spanIndexAt(plan, f);
      expect(plan.video[i].f0 <= Math.floor(f) && Math.floor(f) < plan.video[i].f1).toBe(true);
    }
    expect(spanIndexAt(plan, -1)).toBe(-1);
    expect(spanIndexAt(plan, 540)).toBe(-1);
  });

  it("the 9:16 plan carries the source crop on every layer", () => {
    const { project, ctx: c } = vod1Project();
    const plan = renderPlan(project, c, PLAN_OUT["9x16"]);
    const crop = cropFor("9x16", plan.src.w, plan.src.h);
    for (const s of plan.video) {
      if (s.t === "clip") for (const l of s.layers) expect(l.crop).toEqual(crop);
      if (s.t === "trans") for (const l of [s.a, s.b]) if (l !== "black") expect(l.crop).toEqual(crop);
    }
    expect(plan.out).toEqual({ aspect: "9x16", w: 1080, h: 1920 });
  });
});

describe("renderPlan audio", () => {
  it("crossfades equal-power under a transition: gOut² + gIn² = 1", () => {
    const plan = plan16(main3({ transitions: [trans("x1", "i1", 16)] }));
    const a = plan.audio.find((s) => s.item === "i1")!;
    const b = plan.audio.find((s) => s.item === "i2")!;
    expect(a.f1).toBe(308);
    expect(b.f0).toBe(292);
    expect(a.curve).toBe("qsin");
    for (const f of [292, 295, 300, 304, 307]) {
      const go = soundGain(a, f);
      const gi = soundGain(b, f);
      expect(go * go + gi * gi).toBeCloseTo(1, 2);
    }
    expect(soundGain(a, 200)).toBe(1);
  });

  it("silences speed ≠ 1 and muted media; audio tracks keep their gain", () => {
    const tracks = stdTracks();
    const a1 = tracks.find((t) => t.kind === "audio")!;
    const p = proj(
      [media("i1", "t1", 0, 300, "a", 100, { speed: 2 }), media("i2", "t1", 300, 150, "b", 200, { muted: true }), audio("s1", a1.id, 0, 90, "c", 5, { volume: 0.5 })],
      tracks,
    );
    const plan = plan16(p);
    expect(plan.audio.filter((s) => s.src === "mix").map((s) => [s.item, s.gain])).toEqual([["s1", 0.5]]);
    // T4: the sped clip plays only its game-only track (varispeed), never the mixed (voice) sound.
    expect(plan.audio.filter((s) => s.src === "game").map((s) => [s.item, s.speed])).toEqual([["i1", 2]]);
  });

  it("puts each text on the overlay with that format's placement", () => {
    const tracks = stdTracks();
    const tt = tracks.find((t) => t.kind === "text")!;
    const p = proj([media("i1", "t1", 0, 300, "a", 100), text("x", tt.id, 30, 60, { x: 0.25, y: 0.75 })], tracks);
    const o16 = renderPlan(p, ctx, PLAN_OUT["16x9"]).overlay;
    const o916 = renderPlan(p, ctx, PLAN_OUT["9x16"]).overlay;
    expect(o16).toHaveLength(1);
    expect([o16[0].f0, o16[0].f1, o16[0].x, o16[0].y]).toEqual([30, 90, 0.25, 0.75]);
    expect(o916).toHaveLength(1);
    expect(o916[0].f0).toBe(30);
    expect(planAt(renderPlan(p, ctx, PLAN_OUT["16x9"]), 40).overlay.map((o) => o.item)).toEqual(["x"]);
  });
});
