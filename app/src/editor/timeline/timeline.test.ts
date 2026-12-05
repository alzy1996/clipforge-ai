import { describe, expect, it } from "vitest";
import { BLOCK_INSET_PX, EDGE_TAB_PX, LANE_H, MIN_BLOCK_PX, ROW_H, TRACKS_PAD, TRIM_PX, blockBox, trimStartInset, frameAtX, framesToPx, rowAtY, rowsInBand, rulerDots, rulerLabel, speedNumber } from "./geometry";
import { fakeBars, readWave, sampleWave, seedOf, waveSpan } from "./wave";

describe("timeline geometry", () => {
  it("maps frames to px and px back to frames at a zoom and scroll", () => {
    expect(framesToPx(90, 30, 12)).toBe(36);
    expect(frameAtX(36, 0, 30, 12)).toBe(90);
    expect(frameAtX(0, 120, 30, 12)).toBe(300);
    expect(frameAtX(10, 0, 30, 0)).toBe(0);
  });

  it("finds the row under a y and the rows a box crosses", () => {
    expect(rowAtY(0, 3)).toBe(0);
    expect(rowAtY(TRACKS_PAD + ROW_H + 1, 3)).toBe(1);
    expect(rowAtY(10_000, 3)).toBe(2);
    // A band in the gap between two lanes touches neither.
    expect(rowsInBand(TRACKS_PAD + LANE_H + 1, TRACKS_PAD + ROW_H - 1, 3)).toEqual([]);
    expect(rowsInBand(TRACKS_PAD + ROW_H * 2 + 5, TRACKS_PAD + 5, 3)).toEqual([0, 1, 2]);
  });

  it("draws the T1 13-dot group, fewer (odd) dots on short steps", () => {
    expect(rulerDots(80)).toBe(13);
    expect(rulerDots(30)).toBe(5);
    expect(rulerDots(30) % 2).toBe(1);
    expect(rulerDots(0)).toBe(1);
  });

  it("writes ruler labels and speeds like T1", () => {
    expect(rulerLabel("00:10")).toBe("00 : 10");
    expect(rulerLabel("1:02:03")).toBe("1 : 02 : 03");
    expect(speedNumber(1.5)).toBe("1.5");
    expect(speedNumber(0.25)).toBe("0.25");
    expect(speedNumber(1.1)).toBe("1.1");
    expect(speedNumber(2)).toBe("2.0");
  });
});

describe("trimStartInset (V2-R1)", () => {
  it("two touching clips: the next clip's start zone begins after the end tab, which stays the first clip's end", () => {
    // MEDIA 1 at 1280 × 800: Funny_01 drawn 241..419, Skill_02 from 421 (2 px apart), its tab 419..426.
    const a = blockBox(240, 180, 180);
    const b = blockBox(420, 210, 210);
    const aEnd = a.left + a.width;
    const tabEnd = aEnd + EDGE_TAB_PX;
    const inset = trimStartInset(b.left, b.width, aEnd);
    expect(inset).toBe(EDGE_TAB_PX - 2 * BLOCK_INSET_PX);
    // The start zone [left + inset, left + inset + TRIM_PX) starts where the tab ends: no pixel is both.
    expect(b.left + inset).toBe(tabEnd);
    expect(b.left + inset + TRIM_PX).toBeLessThanOrEqual(b.left + b.width);
  });

  it("no clip before it, or one far enough away: the zone starts at the block's start", () => {
    expect(trimStartInset(100, 80)).toBe(0);
    expect(trimStartInset(100, 80, 100 - EDGE_TAB_PX)).toBe(0);
    expect(trimStartInset(100, 80, 50)).toBe(0);
    // A gap narrower than the tab: only the part under the tab is given up.
    expect(trimStartInset(100, 80, 96)).toBe(3);
  });

  it("a narrow block keeps its whole start zone inside it", () => {
    expect(trimStartInset(100, 10, 99)).toBe(10 - TRIM_PX);
    expect(trimStartInset(100, 4, 99)).toBe(0);
  });
});

describe("blockBox", () => {
  it("draws a block on its true span, inset 1 px at each end so touching blocks show a gap (DESIGN-5)", () => {
    // Two blocks that touch at 200 px: [100, 200) and [200, 260).
    const a = blockBox(100, 100);
    const b = blockBox(200, 60);
    expect(a).toEqual({ left: 100 + BLOCK_INSET_PX, width: 100 - 2 * BLOCK_INSET_PX });
    expect(b.left - (a.left + a.width)).toBe(2 * BLOCK_INSET_PX);
  });

  it("widens a very short block to 4 px only as far as the next block allows (BROWSER-10)", () => {
    // A 6-frame block at 12 px per second is 2.4 px; the next block starts right after it.
    expect(blockBox(50, 2.4, 2.4)).toEqual({ left: 50, width: 2.4 });
    // With room to spare it is drawn 4 px wide, so it can be seen and grabbed.
    expect(blockBox(50, 2.4, 30)).toEqual({ left: 50, width: MIN_BLOCK_PX });
    expect(blockBox(50, 2.4)).toEqual({ left: 50, width: MIN_BLOCK_PX });
    // Never into the next block: 3 px of room, 3 px drawn.
    const box = blockBox(50, 2.4, 3);
    expect(box.left + box.width).toBeLessThanOrEqual(53);
  });
});

describe("waveSpan (V2-V1)", () => {
  it("a wave that stops before the name and chip draws only the sound under it", () => {
    // A 400-px block playing 10 s from 5 s; the wave from 10 px to 250 px: 0.25 s to 6.25 s in.
    expect(waveSpan(5, 10, 400, 10, 240)).toEqual({ srcIn: 5.25, srcLen: 6 });
    // The whole block: the whole span.
    expect(waveSpan(5, 10, 400, 0, 400)).toEqual({ srcIn: 5, srcLen: 10 });
  });

  it("an unmeasured or empty wave draws nothing; it never reaches past the block", () => {
    expect(waveSpan(5, 10, 0, 10, 240).srcLen).toBe(0);
    expect(waveSpan(5, 10, 400, 10, 0).srcLen).toBe(0);
    expect(waveSpan(5, 10, 400, 300, 500)).toEqual({ srcIn: 12.5, srcLen: 2.5 });
  });
});

describe("waveforms", () => {
  it("reads wave.json and rejects anything else", () => {
    expect(readWave({ t0_s: 1, step_s: 0.02, peaks: [0.5, -0.25, "x"] })).toEqual({ t0_s: 1, step_s: 0.02, peaks: [0.5, 0.25, 0] });
    expect(readWave({ t0_s: 1, step_s: 0, peaks: [] })).toBeNull();
    expect(readWave(null)).toBeNull();
  });

  it("samples the loudest peak per bar over the block's source span, scaled to the file's loudest", () => {
    const w = { t0_s: 10, step_s: 0.5, peaks: [0, 0.25, 1, 0, 0.04, 0] };
    // Source 10 … 13 s in 3 bars: [0, 0.25] → 0.5, [1, 0] → 1, [0.04, 0] → 0.2.
    expect(sampleWave(w, 10, 3, 3)).toEqual([0.5, 1, Math.sqrt(0.04)]);
    // Silence still draws a thin bar.
    expect(sampleWave({ t0_s: 0, step_s: 1, peaks: [0, 0] }, 0, 2, 2)).toEqual([0.06, 0.06]);
    expect(sampleWave(w, 10, 0, 3)).toEqual([]);
  });

  it("gives the fake engine stable sample bars per clip", () => {
    expect(seedOf("c_1")).toBe(seedOf("c_1"));
    expect(seedOf("c_1")).not.toBe(seedOf("c_2"));
    expect(fakeBars("c_1", 4, 20)).toEqual(fakeBars("c_1", 4, 20));
    expect(fakeBars("c_1", 4, 20)).toHaveLength(20);
    expect(fakeBars("c_1", 4, 20)).not.toEqual(fakeBars("c_1", 9, 20));
  });
});
