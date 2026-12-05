import { describe, expect, it } from "vitest";
import { PLAN_OUT } from "../model/plan";
import { backingSize, cropOnTexture, formatCrop } from "./framing";

describe("framing (docs/05 §8.4)", () => {
  it("sizes the canvas to the box × DPR, keeping the format's aspect", () => {
    expect(backingSize(PLAN_OUT["16x9"], 640, 360, 1, false)).toEqual({ w: 640, h: 360 });
    expect(backingSize(PLAN_OUT["16x9"], 640, 360, 2, false)).toEqual({ w: 1280, h: 720 });
    expect(backingSize(PLAN_OUT["9x16"], 270, 480, 2, false)).toEqual({ w: 540, h: 960 });
  });

  it("caps at the export size, and at 960 × 540 on a software renderer", () => {
    expect(backingSize(PLAN_OUT["16x9"], 1600, 900, 2, false)).toEqual({ w: 1920, h: 1080 });
    expect(backingSize(PLAN_OUT["16x9"], 1600, 900, 2, true)).toEqual({ w: 960, h: 540 });
    expect(backingSize(PLAN_OUT["9x16"], 900, 1600, 2, true)).toEqual({ w: 540, h: 960 });
  });

  it("never goes below 2 × 2 and stays even", () => {
    const s = backingSize(PLAN_OUT["16x9"], 0, 0, 1, false);
    expect(s.w >= 2 && s.h >= 2).toBe(true);
    const t = backingSize(PLAN_OUT["16x9"], 333.3, 187.4, 1.25, false);
    expect(t.w % 2 + t.h % 2).toBe(0);
  });

  it("maps the plan's source-pixel crop onto a scaled proxy texture", () => {
    // render.py layout A on 1920 × 1080: x 656, w 608; the proxy is 960 × 540.
    expect(formatCrop("9x16", { w: 1920, h: 1080 }, 960, 540)).toEqual({ x: 328, y: 0, w: 304, h: 540 });
    expect(cropOnTexture({ x: 438, y: 0, w: 404, h: 720 }, { w: 1280, h: 720 }, 640, 360)).toEqual({ x: 219, y: 0, w: 202, h: 360 });
    expect(formatCrop("16x9", { w: 1920, h: 1080 }, 1280, 720)).toEqual({ x: 0, y: 0, w: 1280, h: 720 });
  });
});
