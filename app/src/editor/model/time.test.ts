import { describe, expect, it } from "vitest";
import {
  DEFAULT_FPS,
  ZOOM_DEFAULT,
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  fitZoom,
  fmtClock,
  fmtTimecode,
  fpsOf,
  framesToSec,
  rulerStep,
  secToFrames,
  zoomAround,
} from "./time";
import { vod1 } from "./testkit";

describe("frame rate", () => {
  it("rounds num / den: VOD #1 is 30, NTSC rates round to the whole number", () => {
    const { vod } = vod1();
    expect(fpsOf(vod.fps_num, vod.fps_den)).toBe(30);
    expect(fpsOf(30000, 1001)).toBe(30);
    expect(fpsOf(60000, 1001)).toBe(60);
    expect(fpsOf(24000, 1001)).toBe(24);
    expect(fpsOf(25, 1)).toBe(25);
  });

  it("falls back to 30 when the numbers are missing or broken, and clamps to 1 … 240", () => {
    expect(fpsOf(null, null)).toBe(DEFAULT_FPS);
    expect(fpsOf(undefined, 1)).toBe(30);
    expect(fpsOf(0, 1)).toBe(30);
    expect(fpsOf(-60, 1)).toBe(30);
    expect(fpsOf(Number.NaN, 1)).toBe(30);
    expect(fpsOf(60, null)).toBe(60);
    expect(fpsOf(60, 0)).toBe(60);
    expect(fpsOf(1, 10)).toBe(1);
    expect(fpsOf(1000, 1)).toBe(240);
  });
});

describe("frames and seconds", () => {
  it("secToFrames rounds to the nearest frame", () => {
    expect(secToFrames(15, 30)).toBe(450);
    expect(secToFrames(1.016, 30)).toBe(30);
    expect(secToFrames(1.017, 30)).toBe(31);
    // VOD #1 clip rank 2: 1504.0 → 1521.533333 s is 526 frames.
    expect(secToFrames(1521.533333 - 1504.0, 30)).toBe(526);
    expect(secToFrames(0, 30)).toBe(0);
  });

  it("framesToSec divides by the rate", () => {
    expect(framesToSec(450, 30)).toBe(15);
    expect(framesToSec(45, 30)).toBe(1.5);
    expect(framesToSec(secToFrames(12.5, 24), 24)).toBe(12.5);
  });

  it("fmtClock: mm:ss, h:mm:ss from one hour, floors, never negative", () => {
    expect(fmtClock(0, 30)).toBe("00:00");
    expect(fmtClock(29, 30)).toBe("00:00");
    expect(fmtClock(30, 30)).toBe("00:01");
    expect(fmtClock(7661, 30)).toBe("04:15");
    expect(fmtClock(59 * 60 * 30 + 59 * 30 + 29, 30)).toBe("59:59");
    expect(fmtClock(3600 * 30, 30)).toBe("1:00:00");
    expect(fmtClock(2233 * 30, 30)).toBe("37:13");
    expect(fmtClock((3725 * 25), 25)).toBe("1:02:05");
    expect(fmtClock(-10, 30)).toBe("00:00");
  });

  it("fmtTimecode: mm:ss:ff with the frame inside the second", () => {
    expect(fmtTimecode(0, 30)).toBe("00:00:00");
    expect(fmtTimecode(29, 30)).toBe("00:00:29");
    expect(fmtTimecode(30, 30)).toBe("00:01:00");
    expect(fmtTimecode(7661, 30)).toBe("04:15:11");
    expect(fmtTimecode(3600 * 30 + 5, 30)).toBe("1:00:00:05");
    expect(fmtTimecode(-3, 30)).toBe("00:00:00");
    expect(fmtTimecode(26, 25)).toBe("00:01:01");
  });
});

describe("zoom", () => {
  it("clampZoom keeps 2 … 400 px/s and repairs NaN", () => {
    expect(clampZoom(1)).toBe(ZOOM_MIN);
    expect(clampZoom(1000)).toBe(ZOOM_MAX);
    expect(clampZoom(37.5)).toBe(37.5);
    expect(clampZoom(Number.NaN)).toBe(ZOOM_DEFAULT);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(ZOOM_DEFAULT);
  });

  it("fitZoom fits the whole project with a 5% right margin", () => {
    // 255.37 s (VOD #1's kept clips) in 1000 px → 950 px used.
    const z = fitZoom(7661, 30, 1000);
    expect(z * (7661 / 30)).toBeCloseTo(950, 6);
    expect(fitZoom(300, 30, 1000)).toBe(95);
  });

  it("fitZoom: empty project or no viewport → the default; extremes clamp", () => {
    expect(fitZoom(0, 30, 1000)).toBe(ZOOM_DEFAULT);
    expect(fitZoom(100, 30, 0)).toBe(ZOOM_DEFAULT);
    expect(fitZoom(Number.NaN, 30, 800)).toBe(ZOOM_DEFAULT);
    expect(fitZoom(1, 30, 2000)).toBe(ZOOM_MAX);
    expect(fitZoom(10 * 3600 * 30, 30, 500)).toBe(ZOOM_MIN);
  });

  it("zoomAround keeps the time under the anchor in place", () => {
    const oldZ = 10;
    const newZ = 40;
    const anchor = 300;
    const scroll = 500;
    const t = (scroll + anchor) / oldZ;
    const next = zoomAround(oldZ, newZ, anchor, scroll);
    expect((next + anchor) / newZ).toBeCloseTo(t, 9);
    expect(next).toBe(2900);
  });

  it("zoomAround never scrolls before 0", () => {
    expect(zoomAround(40, 10, 300, 100)).toBe(0);
    expect(zoomAround(10, 10, 300, 0)).toBe(0);
    expect(zoomAround(10, 20, 0, 50)).toBe(100);
  });

  it("rulerStep: labels at least 64 px apart, from the nice steps", () => {
    expect(rulerStep(64)).toEqual({ labelSec: 1, minorPerLabel: 5 });
    expect(rulerStep(400)).toEqual({ labelSec: 1, minorPerLabel: 10 });
    expect(rulerStep(63)).toMatchObject({ labelSec: 2 });
    expect(rulerStep(8)).toEqual({ labelSec: 10, minorPerLabel: 10 });
    expect(rulerStep(4)).toMatchObject({ labelSec: 30 });
    expect(rulerStep(2)).toMatchObject({ labelSec: 60 });
    for (const z of [2, 3, 5, 7.5, 10, 13, 20, 33, 50, 64, 100, 250, 400]) {
      const { labelSec, minorPerLabel } = rulerStep(z);
      expect(labelSec * z).toBeGreaterThanOrEqual(64);
      expect(Number.isInteger(minorPerLabel)).toBe(true);
      expect(minorPerLabel).toBeGreaterThanOrEqual(1);
      if (minorPerLabel > 1) expect((labelSec / minorPerLabel) * z).toBeGreaterThanOrEqual(8);
    }
  });

  it("rulerStep below the zoom floor uses the floor", () => {
    expect(rulerStep(0.5)).toEqual(rulerStep(ZOOM_MIN));
    expect(rulerStep(Number.NaN)).toEqual(rulerStep(ZOOM_DEFAULT));
  });
});
