import { describe, expect, it } from "vitest";
import { VOL_DB_MAX, VOL_DB_MIN } from "../model/types";
import { FADE_HANDLE_PX, dbOfY, fadeAtX, fadeHandles, hitAudio, volPolyline, xOfLocal, yOfDb, type AudioGeom } from "./audioHit";

// A 2 s sound at 30 fps on a 62 px lane, 100 px per second (60 frames, 200 px wide).
const G: AudioGeom = { w: 200, h: 62, ppf: 100 / 30, inset: 0 };
const base = { dur: 60, fadeIn: undefined as number | undefined, fadeOut: undefined as number | undefined, vol: undefined as { at: number; gainDb: number }[] | undefined };

describe("dB ↔ y", () => {
  it("is monotone and round-trips", () => {
    let last = -1;
    for (let db = VOL_DB_MIN; db <= VOL_DB_MAX; db += 3) {
      const y = yOfDb(db, 62);
      expect(y).toBeLessThan(last === -1 ? Infinity : last);
      last = y;
      if (db > -50) expect(dbOfY(y, 62)).toBeCloseTo(db, 6);
    }
    expect(yOfDb(VOL_DB_MAX, 62)).toBeCloseTo(4, 6);
    expect(dbOfY(1000, 62)).toBe(VOL_DB_MIN);
    expect(dbOfY(-1000, 62)).toBe(VOL_DB_MAX);
  });
});

describe("hit priority on an audio block", () => {
  it("a press in the middle of a plain block moves it", () => {
    expect(hitAudio(base, G, 100, 40)).toEqual({ kind: "move" });
  });

  it("trim zones are the 8 px ends below the handles", () => {
    expect(hitAudio(base, G, 3, 40)).toEqual({ kind: "trim", edge: "start" });
    expect(hitAudio(base, G, 196, 40)).toEqual({ kind: "trim", edge: "end" });
    expect(hitAudio(base, G, 9, 40)).toEqual({ kind: "move" });
  });

  it("fade handle (10 px square at the top corners) wins over the trim zone", () => {
    expect(hitAudio(base, G, 3, 4)).toEqual({ kind: "fade", side: "in" });
    expect(hitAudio(base, G, 196, 4)).toEqual({ kind: "fade", side: "out" });
    // Below the square the trim zone is back.
    expect(hitAudio(base, G, 3, FADE_HANDLE_PX + 2)).toEqual({ kind: "trim", edge: "start" });
  });

  it("a fade handle sits at the end of its fade", () => {
    const it2 = { ...base, fadeIn: 15, fadeOut: 30 };
    const h = fadeHandles(it2, G);
    expect(h.in).toBeCloseTo(50 - 5, 6);
    expect(h.out).toBeCloseTo(100 - 5, 6);
    expect(hitAudio(it2, G, 50, 5)).toEqual({ kind: "fade", side: "in" });
    expect(hitAudio(it2, G, 100, 5)).toEqual({ kind: "fade", side: "out" });
    // The corner is free again: trim.
    expect(hitAudio(it2, G, 2, 5)).toEqual({ kind: "trim", edge: "start" });
  });

  it("volume point (8 px radius) wins over the fade handle, the trim zone and the line", () => {
    const y0 = yOfDb(6, 62); // the top: inside the fade handle's square
    const it2 = { ...base, vol: [{ at: 0, gainDb: 6 }, { at: 30, gainDb: -12 }] };
    expect(hitAudio(it2, G, 2, y0)).toEqual({ kind: "point", at: 0 });
    const x30 = xOfLocal(30, G);
    expect(hitAudio(it2, G, x30 + 5, yOfDb(-12, 62) + 5)).toEqual({ kind: "point", at: 30 });
    expect(hitAudio(it2, G, x30 + 9, yOfDb(-12, 62))).not.toEqual({ kind: "point", at: 30 });
  });

  it("volume line (±4 px) is under the trim zone and over move", () => {
    const it2 = { ...base, vol: [{ at: 0, gainDb: -6 }] };
    const y = yOfDb(-6, 62);
    const hit = hitAudio(it2, G, 100, y + 3);
    expect(hit.kind).toBe("line");
    if (hit.kind === "line") {
      expect(hit.at).toBe(30);
      expect(hit.gainDb).toBeCloseTo(-6, 9);
    }
    expect(hitAudio(it2, G, 100, y + 6)).toEqual({ kind: "move" });
    // On the line inside the trim zone (away from the point): trim.
    expect(hitAudio(it2, G, 197, y)).toEqual({ kind: "trim", edge: "end" });
  });

  it("a narrow block has only trim and move", () => {
    const g = { ...G, w: 20 };
    const it2 = { ...base, vol: [{ at: 0, gainDb: 0 }] };
    expect(hitAudio(it2, g, 2, 2).kind).toBe("trim");
    expect(hitAudio(it2, g, 10, yOfDb(0, 62)).kind).toBe("move");
  });

  it("the start zone begins after a start inset", () => {
    expect(hitAudio(base, { ...G, startInset: 6 }, 3, 40)).toEqual({ kind: "move" });
    expect(hitAudio(base, { ...G, startInset: 6 }, 8, 40)).toEqual({ kind: "trim", edge: "start" });
  });
});

describe("fade drags and the line", () => {
  it("fadeAtX measures in from the start and out from the end, clamped", () => {
    expect(fadeAtX("in", 50, base, G)).toBe(15);
    expect(fadeAtX("out", 100, base, G)).toBe(30);
    expect(fadeAtX("in", -40, base, G)).toBe(0);
    expect(fadeAtX("out", -40, base, G)).toBe(60);
  });

  it("a one-point line is flat across the block", () => {
    const pts = volPolyline({ dur: 60, vol: [{ at: 30, gainDb: 0 }] }, G);
    expect(pts[0].x).toBe(0);
    expect(pts[pts.length - 1].x).toBe(200);
    expect(new Set(pts.map((p) => p.y)).size).toBe(1);
  });
});
