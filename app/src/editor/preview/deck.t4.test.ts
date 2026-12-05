import { describe, expect, it } from "vitest";
import { media, proj } from "../model/testkit";
import { durOf, speedAt } from "../model/timeMap";
import type { MediaItem, Project, RampPoint, StillItem } from "../model/types";
import { PreviewDeck, type DeckInput, type MediaEl, type SourceState } from "./deck";

/** A media element that seeks only when told to (`settle`), like a slow proxy (as deck.test.ts). */
class FakeEl implements MediaEl {
  src = "";
  playbackRate = 1;
  preservesPitch = true;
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
      return sources[clipId] ?? { state: "ready", source: { url: `proxy-${clipId}.mp4`, t0: T0[clipId] ?? 0, gameUrl: `game-${clipId}.m4a` } };
    },
    setBuffering: () => undefined,
  });
  return { deck, videos, audios, asked };
}

const ramp: RampPoint[] = [
  { src: 100, speed: 1 },
  { src: 101, speed: 0.25 },
  { src: 102, speed: 0.25 },
  { src: 104, speed: 1 },
];
const rampedItem = (): MediaItem => media("i1", "t1", 0, durOf({ speed: 1, ramp }, 100, 4, 30), "a", 100, { ramp, srcLen: 4 });
const at = (project: Project, playhead: number, more: Partial<DeckInput> = {}): DeckInput => ({ project, playhead, playing: false, volume: 1, muted: false, ...more });

describe("PreviewDeck T4: one sound rule, ramps, stills (docs/05 §9.1 Preview)", () => {
  it("mutes the mixed proxy on every ramped frame and drives playbackRate from the ramp", () => {
    const it0 = rampedItem();
    const p = proj([it0]);
    const { deck, videos } = setup(4);
    for (const f of [0, 20, 60, 100, it0.dur - 1]) {
      deck.sync(at(p, f, { playing: true }));
      videos.forEach((v) => v.settle());
      deck.sync(at(p, f, { playing: true }));
      const v = videos.find((x) => x.src === "proxy-a.mp4")!;
      expect(v.muted).toBe(true);
      expect(v.playbackRate).toBeCloseTo(speedAt(it0, f, 30), 9);
    }
  });

  it("plays the game-only proxy varispeed with preservesPitch off; none without it", () => {
    const p = proj([rampedItem()]);
    const { deck, audios } = setup(4);
    deck.sync(at(p, 60));
    const g = audios.find((a) => a.src === "game-a.m4a")!;
    expect(g).toBeTruthy();
    expect(g.preservesPitch).toBe(false);
    expect(g.playbackRate).toBeLessThan(1);
    const bare = setup(4, { a: { state: "ready", source: { url: "proxy-a.mp4", t0: 90 } } });
    bare.deck.sync(at(p, 60));
    expect(bare.audios.every((a) => a.src === "")).toBe(true);
  });

  it("keeps a speed-1 clip's sound on its element (T2 behaviour)", () => {
    const p = proj([media("i1", "t1", 0, 90)]);
    const { deck, videos } = setup(4);
    deck.sync(at(p, 10));
    expect(videos.find((x) => x.src === "proxy-a.mp4")!.muted).toBe(false);
  });

  it("holds a still's element paused on its frame while playing", () => {
    const st: StillItem = { id: "i2", kind: "still", trackId: "t1", start: 30, dur: 30, clipId: "a", srcAt: 150 };
    const p = proj([media("i1", "t1", 0, 30), st]);
    const { deck, videos } = setup(4);
    deck.sync(at(p, 40, { playing: true }));
    videos.forEach((v) => v.settle());
    deck.sync(at(p, 41, { playing: true }));
    const v = videos.find((x) => x.src === "proxy-a.mp4")!;
    expect(v.paused).toBe(true);
    expect(v.currentTime).toBeCloseTo((Math.floor(150 * 30 + 1e-6) + 0.5) / 30 - 90, 6);
    expect(v.muted).toBe(true);
  });
});
