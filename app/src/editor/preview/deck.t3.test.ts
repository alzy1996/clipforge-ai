import { describe, expect, it } from "vitest";
import { media, proj, trans } from "../model/testkit";
import type { Project } from "../model/types";
import { PreviewDeck, type DeckInput, type MediaEl, type SourceState } from "./deck";

/** A media element that seeks only when told to (`settle`), like a slow proxy (as deck.test.ts). */
class FakeEl implements MediaEl {
  src = "";
  playbackRate = 1;
  volume = 1;
  muted = false;
  paused = true;
  seeking = false;
  readyState = 0;
  private time = 0;
  get currentTime(): number {
    return this.time;
  }
  set currentTime(t: number) {
    this.time = t;
    if (this.readyState > 0) this.seeking = true;
  }
  settle(readyState = 4): this {
    this.seeking = false;
    this.readyState = readyState;
    return this;
  }
  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
  load(): void {
    this.readyState = 0;
  }
  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }
}

const T0: Record<string, number> = { a: 90, b: 190, c: 0 };

function setup(n = 3, sources: Record<string, SourceState> = {}) {
  const videos = Array.from({ length: n }, () => new FakeEl());
  const audios = [new FakeEl(), new FakeEl()];
  const asked: string[] = [];
  const deck = new PreviewDeck({
    videos,
    audios,
    source: (clipId) => {
      asked.push(clipId);
      return sources[clipId] ?? { state: "ready", source: { url: `proxy-${clipId}.mp4`, t0: T0[clipId] ?? 0 } };
    },
    setBuffering: () => undefined,
  });
  return { deck, videos, audios, asked };
}

/** MEDIA 1: i1 = a 0–300, i2 = b 300–450, i3 = c 450–540; a 16-frame fade on the i1 | i2 cut (292–308). */
const withFade = (kind = "fade"): Project =>
  proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5)], undefined, 100, {
    transitions: [trans("x1", "i1", 16, kind)],
  });

const at = (project: Project, playhead: number, more: Partial<DeckInput> = {}): DeckInput => ({ project, playhead, playing: false, volume: 1, muted: false, ...more });
const settleAll = (els: FakeEl[]) => els.forEach((e) => e.settle());

describe("PreviewDeck T3: transition windows (docs/05 §8.4)", () => {
  it("asks for both proxies before a window starts, and preloads the incoming clip", () => {
    const { deck, videos, asked } = setup();
    deck.sync(at(withFade(), 280));
    expect(asked).toContain("a");
    expect(asked).toContain("b");
    expect(videos.map((v) => v.src)).toContain("proxy-b.mp4");
  });

  it("inside a window puts a and b on two different elements, each at its own time", () => {
    const { deck, videos } = setup();
    const p = withFade();
    deck.sync(at(p, 295));
    settleAll(videos);
    deck.sync(at(p, 295));
    const slots = deck.layerSlots();
    expect(slots.map((s) => s.clipId)).toEqual(["a", "b"]);
    expect(slots[0].slot).not.toBeNull();
    expect(slots[1].slot).not.toBeNull();
    expect(slots[0].slot).not.toBe(slots[1].slot);
    const ea = videos[slots[0].slot!];
    const eb = videos[slots[1].slot!];
    expect(ea.src).toBe("proxy-a.mp4");
    expect(eb.src).toBe("proxy-b.mp4");
    // a: VOD 100 + 295/30 s; b: VOD 200 − 5/30 s (5 frames before its start), half a frame in.
    expect(ea.currentTime).toBeCloseTo(100 + 295 / 30 - 90 + 0.5 / 30, 6);
    expect(eb.currentTime).toBeCloseTo(200 - 5 / 30 - 190 + 0.5 / 30, 6);
    expect(slots.every((s) => s.ready)).toBe(true);
  });

  it("preloads the clip after the window on the third element", () => {
    const { deck, videos } = setup();
    const p = withFade();
    deck.sync(at(p, 302));
    const slots = deck.layerSlots();
    const third = [0, 1, 2].find((i) => i !== slots[0].slot && i !== slots[1].slot)!;
    expect(videos[third].src).toBe("proxy-c.mp4");
  });

  it("never shares an element between the two layers with only two elements", () => {
    const { deck } = setup(2);
    const p = withFade();
    for (const f of [280, 292, 299, 300, 307, 308]) {
      deck.sync(at(p, f));
      const s = deck.layerSlots().filter((l) => l.slot !== null);
      expect(new Set(s.map((l) => l.slot)).size).toBe(s.length);
    }
  });

  it("holds the clock while the incoming layer is not ready, then plays both", () => {
    const { deck, videos } = setup();
    const p = withFade();
    deck.sync(at(p, 293));
    const [la, lb] = deck.layerSlots();
    videos[la.slot!].settle();
    const v = deck.sync(at(p, 293, { playing: true }));
    expect(v.loading).toBe(true);
    expect(videos[la.slot!].paused).toBe(true);
    videos[lb.slot!].settle();
    deck.sync(at(p, 293, { playing: true }));
    expect(videos[la.slot!].paused).toBe(false);
    expect(videos[lb.slot!].paused).toBe(false);
  });

  it("plays each layer's sound on its own element with equal-power fades (cos² + sin² = 1)", () => {
    const { deck, videos } = setup();
    const p = withFade();
    deck.sync(at(p, 300));
    settleAll(videos);
    deck.sync(at(p, 300));
    const [la, lb] = deck.layerSlots();
    const ea = videos[la.slot!];
    const eb = videos[lb.slot!];
    expect(ea.muted || eb.muted).toBe(false);
    expect(ea.volume ** 2 + eb.volume ** 2).toBeCloseTo(1, 2);
    expect(ea.volume).toBeLessThan(1);
    expect(eb.volume).toBeLessThan(1);
  });

  it("outside any window draws one layer and keeps T2's view shape", () => {
    const { deck, videos } = setup();
    const p = withFade();
    deck.sync(at(p, 100));
    videos[0].settle();
    expect(deck.sync(at(p, 100))).toEqual({ shown: 0, loading: false, error: null });
    expect(deck.layerSlots()).toEqual([{ itemId: "i1", clipId: "a", slot: 0, ready: true, srcTime: 100 + 100 / 30 }]);
  });
});

describe("PreviewDeck T3: paused frame = export frame (docs/05 §8.4 join gate)", () => {
  // The export takes source frame floor(srcTime·rate + 1e-6) (model/plan.ts srcFrameOf). Paused, the
  // element must sit in the middle of that same frame: the old srcTime + half a frame showed the next
  // frame whenever srcTime fell in the second half of a frame (fractional srcIn, speed ≠ 1).
  it.each([
    [100.02, 1.5, 100],
    [100.02, 1.5, 101],
    [100.05, 0.5, 37],
    [100, 2, 13],
  ])("srcIn %s s, speed %s, playhead %s: the element sits mid-frame on the export's source frame", (srcIn, speed, playhead) => {
    const { deck, videos } = setup();
    const p = proj([media("i1", "t1", 0, 300, "a", srcIn, { speed })], undefined, 100);
    deck.sync(at(p, playhead));
    settleAll(videos);
    deck.sync(at(p, playhead));
    const [l] = deck.layerSlots();
    const want = Math.floor(l.srcTime * 30 + 1e-6);
    const shown = videos[l.slot!].currentTime + T0.a;
    expect(Math.floor(shown * 30)).toBe(want);
    expect(shown * 30 - want).toBeCloseTo(0.5, 6);
  });
});
