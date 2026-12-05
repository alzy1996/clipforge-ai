/**
 * T4 graphics (docs/05 §9.1): keyed text transform (16:9 keys, 9:16 = own place + keyed change),
 * the paused box's place, stickers and the kill badge, vignette / bars, and when the overlay changes.
 */
import { describe, expect, it } from "vitest";
import { STICKER_SIZE } from "../model/catalogT4";
import { proj, stdTracks, text } from "../model/testkit";
import { DEFAULT_TEXT_STYLE, type Key, type StickerItem, type TextItem } from "../model/types";
import {
  barRects,
  boxLocal,
  drawGraphics,
  drawSticker,
  drawVignette,
  kfChangeFrames,
  kfMovingAt,
  overlayAt,
  overlayChangeFrames,
  overlayKey,
  stickerGeom,
  textMoveTargets,
  textTfAt,
} from "./graphics";
import { boxTransform } from "./look";
import { assembleLines, fontSpec, placeLayout, type TextLayout } from "./textLayout";

type Call = [string, ...unknown[]];

/** A 2D context recording every method call (with globalAlpha / fillStyle at the time) and every property set. */
function recorder() {
  const calls: Call[] = [];
  const state: Record<string, unknown> = { globalAlpha: 1 };
  const alphas: number[] = [];
  const ctx = new Proxy(state, {
    get(_t, k: string) {
      if (k in state) return state[k];
      if (k === "measureText") return (s: string) => ({ width: s.length * 10 });
      if (k === "createRadialGradient")
        return (...a: unknown[]) => {
          calls.push(["gradient", ...a]);
          return { addColorStop: (o: number, c: string) => calls.push(["stop", o, c]) };
        };
      return (...a: unknown[]) => {
        if (k === "save") alphas.push(state.globalAlpha as number);
        if (k === "restore") state.globalAlpha = alphas.pop() ?? 1;
        calls.push([k, ...a, { alpha: state.globalAlpha, fill: state.fillStyle, stroke: state.strokeStyle }]);
      };
    },
    set(_t, k: string, v) {
      state[k] = v;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, state, of: (name: string) => calls.filter((c) => c[0] === name) };
}

const lin = (at: number, v: number, ease: Key["ease"] = "linear"): Key => ({ at, v, ease });

function sticker(id: string, start: number, dur: number, more: Partial<StickerItem> = {}): StickerItem {
  return { id, kind: "sticker", trackId: "t5", start, dur, shape: "circle", color: "#FF3B30", ...more };
}

function layoutOf(item: TextItem): TextLayout {
  const font = fontSpec(item.style, 100, 1080, item.text);
  const m = assembleLines({
    text: item.text,
    style: item.style,
    font,
    boxW: 400,
    boxH: 140,
    wordsLeft: 30,
    wordsTop: 10,
    wordsH: 120,
    baselineOff: 92,
    rects: [[{ left: 30, top: 15, width: 200, height: 110 }]],
  });
  return placeLayout(m, "16x9", 1920, 1080, item.x, item.y);
}

describe("keyed text transform", () => {
  const keyed = () => text("i1", "t5", 10, 60, { x: 0.5, y: 0.25, kf: { x: [lin(0, 0.2), lin(20, 0.6)], rotation: [lin(0, 0), lin(20, 90)] } });

  it("16:9: the keyed values; between keys interpolated", () => {
    const tf = textTfAt(keyed(), 10, "16x9");
    expect(tf.x).toBeCloseTo(0.4, 12);
    expect(tf.y).toBe(0.25);
    expect(tf.rotation).toBeCloseTo(45, 12);
  });

  it("9:16: the text's own 9:16 place plus the keyed change from its 16:9 base", () => {
    const it0 = { ...keyed(), at916: { x: 0.3, y: 0.7, size: 50 } };
    const tf = textTfAt(it0, 20, "9x16");
    expect(tf.x).toBeCloseTo(0.3 + (0.6 - 0.5), 12);
    expect(tf.y).toBeCloseTo(0.7, 12);
    // Without keys the 9:16 place is the derived one (same x, y).
    expect(textTfAt(text("i2", "t5", 0, 30, { x: 0.4, y: 0.6 }), 0, "9x16")).toMatchObject({ x: 0.4, y: 0.6, scale: 1, rotation: 0, opacity: 1 });
  });

  it("a drag writes the key of a keyed axis (16:9 value + the move) and the placement of an unkeyed one", () => {
    const it0 = { ...keyed(), at916: { x: 0.3, y: 0.7, size: 50 } };
    const shown = textTfAt(it0, 10, "9x16");
    const t = textMoveTargets(it0, "9x16", 10, shown.x + 0.1, 0.8);
    expect(t.keys.x).toBeCloseTo(0.5, 12); // 0.4 at frame 10, moved by 0.1
    expect(t.keys.y).toBeUndefined();
    expect(t.place).toEqual({ y: 0.8 });
  });

  it("drawGraphics places a keyed text at its evaluated centre, turned and faded", () => {
    const it0 = { ...keyed(), opacity: 0.5, style: { ...DEFAULT_TEXT_STYLE } };
    const L = layoutOf(it0);
    const r = recorder();
    drawGraphics(r.ctx, it0, L, 20, 30, 1);
    const [tr] = r.of("translate");
    expect(tr[1]).toBeCloseTo(0.6 * 1920, 9);
    expect(tr[2]).toBeCloseTo(0.25 * 1080, 9);
    expect(r.of("rotate")[0][1]).toBeCloseTo(Math.PI / 2, 12);
    const fill = r.of("fillText")[0];
    expect((fill[fill.length - 1] as { alpha: number }).alpha).toBeCloseTo(0.5, 12);
  });

  it("an unkeyed T3 text draws exactly as before (no transform calls)", () => {
    const it0 = text("i1", "t5", 0, 60, { text: "GG" });
    const r = recorder();
    drawGraphics(r.ctx, it0, layoutOf(it0), 5, 30, 1);
    expect(r.of("rotate")).toEqual([]);
    expect(r.of("translate").every((c) => c[1] === 0 && c[2] === 0)).toBe(true);
  });
});

describe("the paused box", () => {
  it("is placed for the rest frame, clamped into the item; its CSS turns and scales about its centre", () => {
    const it0 = text("i1", "t5", 10, 60, { kf: { x: [lin(0, 0.2), lin(20, 0.6)], scale: [lin(0, 1), lin(20, 2)] } });
    // Paused at frame 30 → item frame 20; a box that comes in during playback uses the rest frame clamped.
    expect(boxLocal(it0, 30)).toBe(20);
    expect(boxLocal(it0, 0)).toBe(0);
    expect(boxLocal(it0, 500)).toBe(59);
    // Scrubbing while paused moves the box; resting on a frame never does (same value).
    const a = textTfAt(it0, boxLocal(it0, 15), "16x9");
    const b = textTfAt(it0, boxLocal(it0, 25), "16x9");
    expect(b.x).toBeGreaterThan(a.x);
    expect(textTfAt(it0, boxLocal(it0, 25), "16x9")).toEqual(b);
    expect(boxTransform(b.scale, b.rotation)).toBe("translate(-50%, -50%) scale(1.75)");
    expect(boxTransform(1, 0)).toBeUndefined();
    expect(boxTransform(2, -15)).toBe("translate(-50%, -50%) rotate(-15deg) scale(2)");
  });
});

describe("stickers", () => {
  it("scale 1 = STICKER_SIZE × the shorter side, centred at x / y shares", () => {
    const s = sticker("s1", 0, 60, { tf: { x: 0.25, y: 0.5, scale: 1, rotation: 0, opacity: 1 } });
    const g = stickerGeom(s, 0, 1920, 1080);
    expect(g).toMatchObject({ cx: 480, cy: 540, n: null });
    expect(g.h).toBeCloseTo(STICKER_SIZE * 1080, 9);
    expect(stickerGeom(s, 0, 1080, 1920).h).toBeCloseTo(STICKER_SIZE * 1080, 9);
    const r = recorder();
    drawSticker(r.ctx, s, 0, 1920, 1080);
    expect(r.of("translate")[0].slice(1, 3)).toEqual([480, 540]);
    const arc = r.of("arc")[0];
    expect(arc[3]).toBeCloseTo((STICKER_SIZE * 1080) / 2, 9);
    expect(r.of("fill")).toHaveLength(1);
  });

  it("keys move a sticker; rotation and opacity apply; zero opacity draws nothing", () => {
    const s = sticker("s1", 0, 60, { shape: "arrow", kf: { x: [lin(0, 0), lin(10, 1)], rotation: [lin(0, 30)], opacity: [lin(0, 0), lin(10, 1)] } });
    const r = recorder();
    drawSticker(r.ctx, s, 5, 1000, 1000);
    expect(r.of("translate")[0][1]).toBeCloseTo(500, 9);
    expect(r.of("rotate")[0][1]).toBeCloseTo(Math.PI / 6, 12);
    const fill = r.of("fill")[0];
    expect((fill[fill.length - 1] as { alpha: number }).alpha).toBeCloseTo(0.5, 12);
    const none = recorder();
    drawSticker(none.ctx, s, 0, 1000, 1000);
    expect(none.calls).toEqual([]);
  });

  it("ring and box are strokes (outline, then colour); the kill badge shows its count at each step", () => {
    for (const shape of ["ring", "box"] as const) {
      const r = recorder();
      drawSticker(r.ctx, sticker("s1", 0, 60, { shape, color: "#5BFF93" }), 0, 1920, 1080);
      const strokes = r.of("stroke").map((c) => (c[c.length - 1] as { stroke: string }).stroke);
      expect(strokes).toEqual(["rgba(0, 0, 0, 0.6)", "rgba(91, 255, 147, 1)"]);
    }
    const badge = sticker("s1", 0, 90, { shape: "killBadge", color: "#FFFFFF", counts: [{ at: 0, n: 1 }, { at: 30, n: 2 }, { at: 60, n: 5 }] });
    const shown = (f: number) => {
      const r = recorder();
      drawSticker(r.ctx, badge, f, 1920, 1080);
      return r.of("fillText")[0][1];
    };
    expect([shown(0), shown(29), shown(30), shown(89)]).toEqual(["×1", "×1", "×2", "×5"]);
    expect(stickerGeom({ ...badge, counts: [{ at: 10, n: 3 }] }, 0, 1920, 1080).n).toBe(0);
  });
});

describe("vignette and bars", () => {
  it("vignette: clear in the middle, `amount` black at the corners; none at 0", () => {
    const r = recorder();
    drawVignette(r.ctx, 1920, 1080, 0.4);
    expect(r.of("stop").map((c) => c[2])).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0.4)"]);
    expect(r.of("fillRect")[0].slice(1, 5)).toEqual([0, 0, 1920, 1080]);
    const n = recorder();
    drawVignette(n.ctx, 1920, 1080, 0);
    expect(n.calls).toEqual([]);
  });

  it("bars: whole px top and bottom, at most half the height each", () => {
    expect(barRects(1920, 1080, 0.1)).toEqual([
      { x: 0, y: 0, w: 1920, h: 108 },
      { x: 0, y: 972, w: 1920, h: 108 },
    ]);
    expect(barRects(1920, 1080, 0)).toEqual([]);
    expect(barRects(100, 100, 2)[0].h).toBe(50);
  });
});

describe("what the overlay shows and when it changes", () => {
  it("overlayAt: texts and stickers of visible TEXT tracks, TEXT 1 first", () => {
    const tracks = stdTracks();
    const p = proj([text("a", "t6", 0, 30), sticker("b", 0, 30), text("c", "t5", 40, 10), sticker("d", 0, 30, { trackId: "t6" })], tracks);
    expect(overlayAt(p, 5).map((x) => x.id)).toEqual(["b", "a", "d"]);
    const hidden = proj(p.items, tracks.map((t) => (t.id === "t6" ? { ...t, hidden: true } : t)));
    expect(overlayAt(hidden, 5).map((x) => x.id)).toEqual(["b"]);
  });

  it("keys: moving strictly between differing keys; changes at every frame of a moving segment, at a hold's end", () => {
    const s = sticker("s1", 0, 60, { kf: { x: [lin(10, 0), lin(14, 1, "hold"), lin(30, 0.5)], y: [lin(0, 0.5), lin(5, 0.5)] } });
    expect([9, 10, 11, 13, 14, 15, 29].map((f) => kfMovingAt(s, f))).toEqual([false, false, true, true, false, false, false]);
    expect(kfChangeFrames(s)).toEqual([10, 11, 12, 13, 14, 30]);
    expect(overlayKey(s, 12, 30)).toBeNull();
    expect(overlayKey(s, 20, 30)).toBe(overlayKey(s, 29, 30));
    expect(overlayKey(s, 20, 30)).not.toBe(overlayKey(s, 30, 30));
  });

  it("a kill badge changes at its count steps; a text's key list adds to its animation's", () => {
    const b = sticker("s1", 0, 60, { shape: "killBadge", counts: [{ at: 0, n: 1 }, { at: 20, n: 2 }, { at: 80, n: 3 }] });
    expect(overlayChangeFrames(b, 30)).toEqual([0, 20]);
    expect(overlayKey(b, 19, 30)).toBe("n1");
    expect(overlayKey(b, 20, 30)).toBe("n2");
    const t = text("t", "t5", 0, 60, { animIn: { kind: "fade", dur: 3 }, kf: { y: [lin(40, 0.2), lin(42, 0.4)] } });
    expect(overlayChangeFrames(t, 30)).toEqual([0, 1, 2, 3, 40, 41, 42]);
    expect(overlayKey(t, 30, 30)).toBe("rest:0.5,0.2,1,0,1");
    expect(overlayKey(text("u", "t5", 0, 60), 30, 30)).toBe("rest");
  });
});
