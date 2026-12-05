import { describe, expect, it } from "vitest";
import { BEAT_TICK_MIN_PX, beatTicks } from "./beatTicks";

const grid = (bpm: number, from: number, to: number) => {
  const out: number[] = [];
  for (let t = from; t < to; t += 60 / bpm) out.push(Math.round(t * 1000) / 1000);
  return out;
};

describe("beatTicks", () => {
  it("maps beats into block px through srcIn, zoom and inset", () => {
    // 120 BPM from 0 s, block plays 10 s … 12 s of the song at 100 px/s, drawn 2 px in.
    const x = beatTicks(grid(120, 0, 30), { srcInS: 10, durS: 2, zoom: 100, inset: 2, width: 196 });
    expect(x).toEqual([48, 98, 148]); // 10.5, 11, 11.5 s (10 s is at -2 px: outside)
  });

  it("keeps only beats inside the block", () => {
    expect(beatTicks([1, 2, 3, 50], { srcInS: 1.5, durS: 1, zoom: 50, inset: 0, width: 50 })).toEqual([25]);
  });

  it("thins crowded beats to every 2^k-th so ticks stay >= BEAT_TICK_MIN_PX apart", () => {
    const beats = grid(150, 0, 60); // 0.4 s apart
    const x = beatTicks(beats, { srcInS: 0, durS: 60, zoom: 2, inset: 0, width: 120 }); // 0.8 px apart
    const gaps = x.slice(1).map((v, i) => v - x[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(BEAT_TICK_MIN_PX);
    expect(gaps.every((g) => Math.abs(g - 6.4) < 0.11)).toBe(true); // every 8th beat
  });

  it("returns nothing for no beats, a broken zoom or a zero-width block", () => {
    const g = { srcInS: 0, durS: 10, zoom: 40, inset: 0, width: 400 };
    expect(beatTicks(undefined, g)).toEqual([]);
    expect(beatTicks([], g)).toEqual([]);
    expect(beatTicks([1, 2], { ...g, zoom: 0 })).toEqual([]);
    expect(beatTicks([1, 2], { ...g, width: 0 })).toEqual([]);
    expect(beatTicks([Number.NaN, 1], g)).toEqual([40]);
  });
});
