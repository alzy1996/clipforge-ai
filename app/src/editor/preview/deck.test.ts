import { describe, expect, it } from "vitest";
import { audio, media, proj, stdTracks } from "../model/testkit";
import type { Item, Project, Track } from "../model/types";
import { PLAY_FAILED, PreviewDeck, SYNC_S, type DeckInput, type MediaEl, type SourceState } from "./deck";

/** Half a frame at the test projects' 30 fps: where a paused element aims inside its frame. */
const HALF = 0.5 / 30;

/** A media element that seeks only when told to (`settle`), like a slow proxy. */
class FakeEl implements MediaEl {
  src = "";
  playbackRate = 1;
  volume = 1;
  muted = false;
  paused = true;
  seeking = false;
  readyState = 0;
  seeks = 0;
  plays = 0;
  private time = 0;

  get currentTime(): number {
    return this.time;
  }
  set currentTime(t: number) {
    this.time = t;
    this.seeks++;
    if (this.readyState > 0) this.seeking = true;
  }
  /** The element loaded / finished seeking: it has data to play on. */
  settle(readyState = 4): this {
    this.seeking = false;
    this.readyState = readyState;
    return this;
  }
  /** Time passing while it plays. */
  advance(s: number): void {
    if (!this.paused) this.time += s * this.playbackRate;
  }
  play(): Promise<void> {
    this.paused = false;
    this.plays++;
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

/** Proxies: clip a from VOD 90 s, b from 190 s, c from 0 s. */
const T0: Record<string, number> = { a: 90, b: 190, c: 0 };

function setup(sources: Record<string, SourceState> = {}) {
  const videos = [new FakeEl(), new FakeEl()];
  const audios = [new FakeEl(), new FakeEl()];
  const buffering: boolean[] = [];
  const deck = new PreviewDeck({
    videos,
    audios,
    source: (clipId) => sources[clipId] ?? { state: "ready", source: { url: `proxy-${clipId}.mp4`, t0: T0[clipId] ?? 0 } },
    setBuffering: (on) => buffering.push(on),
  });
  return { deck, videos, audios, buffering };
}

/** MEDIA 1: i1 = a 0–300 (VOD 100 s), i2 = b 300–450 (VOD 200 s), i3 = c 450–540 (VOD 5 s). */
const main3 = (more: Item[] = [], tracks: Track[] = stdTracks()) =>
  proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5), ...more], tracks);

const at = (project: Project, playhead: number, more: Partial<DeckInput> = {}): DeckInput => ({
  project,
  playhead,
  playing: false,
  volume: 1,
  muted: false,
  ...more,
});

describe("PreviewDeck: picture and preload", () => {
  it("loads the picture on A and the next clip on B, both paused on their first frame", () => {
    const { deck, videos } = setup();
    const v = deck.sync(at(main3(), 0));
    expect(videos[0].src).toBe("proxy-a.mp4");
    expect(videos[0].currentTime).toBeCloseTo(10 + HALF, 9);
    expect(videos[1].src).toBe("proxy-b.mp4");
    expect(videos[1].currentTime).toBeCloseTo(10 + HALF, 9);
    // One seek each (the load): no second seek to correct it.
    expect(videos.map((e) => e.seeks)).toEqual([1, 1]);
    expect(videos.every((e) => e.paused)).toBe(true);
    expect(videos[1].muted).toBe(true);
    // Nothing has a frame yet: nothing shown, loading.
    expect(v).toEqual({ shown: null, loading: true, error: null });
    videos[0].settle();
    expect(deck.sync()).toEqual({ shown: 0, loading: false, error: null });
  });

  it("switches to the preloaded element at a cut, then preloads the clip after it on the other one", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    videos[1].settle();
    expect(deck.sync().shown).toBe(0);
    deck.sync(at(p, 299));
    const v = deck.sync(at(p, 300, { playing: true }));
    expect(v.shown).toBe(1);
    expect(videos[1].paused).toBe(false);
    expect(videos[0].paused).toBe(true);
    expect(videos[0].src).toBe("proxy-c.mp4");
    expect(videos[0].currentTime).toBeCloseTo(5 + HALF, 9);
    expect(videos[0].muted).toBe(true);
  });

  it("after a click onto another clip, drops to that clip's picture while its element loads (V2REAL-5)", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    expect(deck.sync().shown).toBe(0);
    // Jump straight to the third clip: B holds clip b, so it loads c; A (clip a) goes down at once.
    const v = deck.sync(at(p, 460));
    expect(videos[1].src).toBe("proxy-c.mp4");
    expect(videos[0].src).toBe("proxy-a.mp4");
    expect(v).toEqual({ shown: null, loading: true, error: null });
    videos[1].settle();
    expect(deck.sync().shown).toBe(1);
  });

  it("keeps the same clip up while its element seeks after a click within it", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    expect(deck.sync().shown).toBe(0);
    const v = deck.sync(at(p, 200));
    expect(videos[0].seeking).toBe(true);
    expect(v).toEqual({ shown: 0, loading: true, error: null });
  });

  it("playing on across a cut, keeps the outgoing clip up while the incoming element seeks (no flash)", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 290));
    videos[0].settle();
    videos[1].settle();
    deck.sync(at(p, 290, { playing: true }));
    deck.sync(at(p, 299.6, { playing: true }));
    // The clock is past the cut by more than SYNC_S (a held frame): the preloaded element seeks.
    const v = deck.sync(at(p, 300 + (SYNC_S + 0.05) * 30, { playing: true }));
    expect(videos[1].seeking).toBe(true);
    expect(v.shown).toBe(0);
    videos[1].settle();
    expect(deck.sync().shown).toBe(1);
  });

  it("playing across a cut, the preloaded element starts where it sits: no half-frame seek holds the clock (R1-7)", () => {
    const { deck, videos, buffering } = setup();
    const p = main3();
    deck.sync(at(p, 290));
    videos[0].settle();
    videos[1].settle();
    deck.sync(at(p, 290, { playing: true }));
    videos[0].advance(9.6 / 30);
    deck.sync(at(p, 299.6, { playing: true }));
    const seeks = videos[1].seeks;
    // The review's case: the clock half a frame past the cut, the next clip paused half a frame in.
    const v = deck.sync(at(p, 300.5, { playing: true }));
    expect(videos[1].seeks).toBe(seeks);
    expect(videos[1].seeking).toBe(false);
    expect(videos[1].paused).toBe(false);
    expect(v).toEqual({ shown: 1, loading: false, error: null });
    expect(buffering.filter(Boolean)).toEqual([]);
  });

  it("shows no element while the picture's proxy is still being made, not another clip (REAL-8)", () => {
    const sources: Record<string, SourceState> = { c: { state: "loading" } };
    const { deck, videos } = setup(sources);
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    expect(deck.sync().shown).toBe(0);
    // Jump to the third clip, whose proxy the engine is still making: A (clip a) goes down at once.
    expect(deck.sync(at(p, 460))).toEqual({ shown: null, loading: true, error: null });
    expect(videos[0].src).toBe("proxy-a.mp4");
    // The proxy is ready: an element loads it; clip a does not come back while it does.
    sources.c = { state: "ready", source: { url: "proxy-c.mp4", t0: 0 } };
    expect(deck.sync()).toEqual({ shown: null, loading: true, error: null });
    const el = videos.findIndex((e) => e.src === "proxy-c.mp4");
    expect(el).toBeGreaterThanOrEqual(0);
    videos[el].settle();
    expect(deck.sync()).toEqual({ shown: el, loading: false, error: null });
  });

  it("does not preload a clip that carries on from the picture on the same element (a split)", () => {
    const { deck, videos } = setup();
    const p = proj([media("i1", "t1", 0, 150, "a", 100), media("i2", "t1", 150, 150, "a", 105)]);
    deck.sync(at(p, 0));
    expect(videos[1].src).toBe("");
    videos[0].settle();
    deck.sync(at(p, 160));
    expect(videos[0].src).toBe("proxy-a.mp4");
    expect(videos[0].currentTime).toBeCloseTo(15 + 10 / 30 + HALF, 9);
    expect(videos[1].src).toBe("");
  });

  it("shows black in a gap and pauses both elements", () => {
    const { deck, videos } = setup();
    const p = proj([media("i1", "t2", 60, 30, "a", 100)]);
    const v = deck.sync(at(p, 0, { playing: true }));
    expect(v).toEqual({ shown: null, loading: false, error: null });
    expect(videos.every((e) => e.paused)).toBe(true);
    // The item after the gap is preloaded.
    expect(videos.map((e) => e.src)).toContain("proxy-a.mp4");
  });
});

describe("PreviewDeck: the order proxies are asked for (V2REAL-3)", () => {
  /** A source that records each ask and answers from `sources` (default: loading). */
  function asking(sources: Record<string, SourceState>) {
    const asks: string[] = [];
    const deck = new PreviewDeck({
      videos: [new FakeEl(), new FakeEl()],
      audios: [new FakeEl(), new FakeEl()],
      source: (clipId) => {
        asks.push(clipId);
        return sources[clipId] ?? { state: "loading" };
      },
      setBuffering: () => undefined,
    });
    return { deck, asks };
  }

  it("asks for the playhead's picture first, and for the next one only once that proxy is ready", () => {
    const sources: Record<string, SourceState> = {};
    const { deck, asks } = asking(sources);
    const p = main3([audio("i7", "t3", 0, 60, "c", 5)]);
    deck.sync(at(p, 0));
    // Clip a (the picture) first; b (the next picture) not yet; the sound after the picture.
    expect(asks).toEqual(["a", "c"]);
    asks.length = 0;
    deck.sync();
    expect(asks).not.toContain("b");
    sources.a = { state: "ready", source: { url: "proxy-a.mp4", t0: 90 } };
    asks.length = 0;
    deck.sync();
    expect(asks).toEqual(["a", "b", "c"]);
  });

  it("asks for the next picture when the playhead's proxy failed, or in a gap", () => {
    const { deck, asks } = asking({ a: { state: "error", code: "FFMPEG_FAILED" } });
    deck.sync(at(main3(), 0));
    expect(asks).toEqual(["a", "b"]);
    const gap = asking({});
    gap.deck.sync(at(proj([media("i1", "t2", 60, 30, "a", 100)]), 0));
    expect(gap.asks).toEqual(["a"]);
  });
});

describe("PreviewDeck: preload after an overlay (LOGIC-6)", () => {
  it("preloads the clip under a MEDIA 2 overlay at the time it comes back, not at its start", () => {
    const { deck, videos } = setup();
    // MEDIA 1: a 0–300 (VOD 100 s). MEDIA 2: b over frames 60–120. At frame 70 the overlay shows;
    // the next picture is clip a again at frame 120, i.e. VOD 104 s = proxy 14 s.
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t2", 60, 60, "b", 200)]);
    deck.sync(at(p, 70));
    const pre = videos.find((e) => e.src === "proxy-a.mp4");
    expect(pre).toBeDefined();
    expect(pre?.currentTime).toBeCloseTo(14 + HALF, 9);
  });
});

describe("PreviewDeck: clock", () => {
  it("says loading while a sound's proxy holds the clock (REAL-3: the spinner shows)", () => {
    const sources: Record<string, SourceState> = { b: { state: "loading" } };
    const { deck, videos, buffering } = setup(sources);
    // The picture (clip a) is ready; the sound on AUDIO 1 (clip b) is still being made.
    const p = main3([audio("i7", "t3", 0, 60, "b", 200)]);
    deck.sync(at(p, 0));
    videos[0].settle();
    videos[1].settle();
    const v = deck.sync(at(p, 0, { playing: true }));
    expect(buffering).toEqual([true]);
    expect(v).toEqual({ shown: 0, loading: true, error: null });
    // Paused, nothing is held: no spinner for a sound.
    expect(deck.sync(at(p, 0)).loading).toBe(false);
  });

  it("holds the clock while the picture seeks, then plays", () => {
    const { deck, videos, buffering } = setup();
    const p = main3();
    deck.sync(at(p, 0, { playing: true }));
    expect(buffering).toEqual([true]);
    expect(videos[0].paused).toBe(true);
    videos[0].settle();
    deck.sync();
    expect(buffering).toEqual([true, false]);
    expect(videos[0].paused).toBe(false);
  });

  it("re-seeks a playing element only when it is more than SYNC_S off the clock", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    deck.sync(at(p, 0, { playing: true }));
    const seeks = videos[0].seeks;
    videos[0].advance(1);
    deck.sync(at(p, 30 + (SYNC_S / 2) * 30, { playing: true }));
    expect(videos[0].seeks).toBe(seeks);
    deck.sync(at(p, 30 + SYNC_S * 2 * 30, { playing: true }));
    expect(videos[0].seeks).toBe(seeks + 1);
    expect(videos[0].currentTime).toBeCloseTo(11 + SYNC_S * 2, 6);
  });

  it("sits half a frame into the exact frame while paused (REAL-2: never the frame before it)", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 0));
    videos[0].settle();
    deck.sync(at(p, 1));
    // Frame 1 shows VOD 100 + 1/30 s = proxy 10.0333 s; the element aims at 10.05 (its middle).
    expect(videos[0].currentTime).toBeCloseTo(10 + 1.5 / 30, 9);
    // Already there: the next pass does not seek again.
    videos[0].settle();
    const seeks = videos[0].seeks;
    deck.sync(at(p, 1));
    expect(videos[0].seeks).toBe(seeks);
  });

  it("re-seeks a paused element that sits in the wrong frame, even by less than STILL_S", () => {
    const { deck, videos } = setup();
    const p = main3();
    deck.sync(at(p, 30));
    videos[0].settle();
    // 0.018 s before the middle of frame 30: inside STILL_S (0.02) but past 0.4 frame (0.0133).
    videos[0].currentTime = 11 + HALF - 0.018;
    videos[0].settle();
    deck.sync(at(p, 30));
    expect(videos[0].currentTime).toBeCloseTo(11 + HALF, 9);
  });

  it("asks for a proxy that is not known yet and holds the clock until it is", () => {
    const sources: Record<string, SourceState> = { a: { state: "loading" } };
    const { deck, videos, buffering } = setup(sources);
    const v = deck.sync(at(main3(), 0, { playing: true }));
    expect(v).toEqual({ shown: null, loading: true, error: null });
    expect(buffering).toEqual([true]);
    sources.a = { state: "ready", source: { url: "proxy-a.mp4", t0: 90 } };
    deck.sync();
    videos[0].settle();
    expect(deck.sync().shown).toBe(0);
    expect(buffering).toEqual([true, false]);
  });
});

describe("PreviewDeck: sound", () => {
  it("plays the picture's own sound at master × item volume, muted at speed ≠ 1", () => {
    const { deck, videos } = setup();
    deck.sync(at(main3(), 0, { volume: 0.5 }));
    expect(videos[0].volume).toBe(0.5);
    expect(videos[0].muted).toBe(false);
    const fast = proj([media("i1", "t1", 0, 300, "a", 100, { speed: 2, volume: 1.5 })]);
    deck.sync(at(fast, 0));
    expect(videos[0].playbackRate).toBe(2);
    expect(videos[0].muted).toBe(true);
  });

  it("caps an element's volume at 1 and mutes with the master mute", () => {
    const { deck, videos } = setup();
    const loud = proj([media("i1", "t1", 0, 300, "a", 100, { volume: 2 })]);
    deck.sync(at(loud, 0, { volume: 0.8 }));
    expect(videos[0].volume).toBe(1);
    deck.sync(at(loud, 0, { muted: true }));
    expect(videos[0].muted).toBe(true);
  });

  it("plays a sound on an audio track from the pool, and frees it when the sound ends", () => {
    const { deck, videos, audios } = setup();
    const p = main3([audio("i7", "t3", 0, 60, "b", 200, { volume: 0.5 })]);
    deck.sync(at(p, 0));
    expect(audios[0].src).toBe("proxy-b.mp4");
    expect(audios[0].currentTime).toBeCloseTo(10 + HALF, 9);
    expect(audios[0].volume).toBe(0.5);
    videos[0].settle();
    audios[0].settle();
    deck.sync(at(p, 0, { playing: true }));
    expect(audios[0].paused).toBe(false);
    deck.sync(at(p, 90, { playing: true }));
    expect(audios[0].paused).toBe(true);
  });
});

describe("PreviewDeck: errors", () => {
  it("shows a clip whose proxy failed as an error and lets the clock run", () => {
    const { deck, buffering } = setup({ a: { state: "error", code: "FFMPEG_FAILED" } });
    const v = deck.sync(at(main3(), 0, { playing: true }));
    expect(v).toEqual({ shown: null, loading: false, error: { clipId: "a", code: "FFMPEG_FAILED" } });
    expect(buffering).toEqual([]);
  });

  it("an element that cannot play its proxy is an error until reset", () => {
    const { deck, videos } = setup();
    deck.sync(at(main3(), 0));
    deck.failed(videos[0]);
    expect(deck.sync().error).toEqual({ clipId: "a", code: PLAY_FAILED });
    deck.reset("proxy-a.mp4");
    expect(deck.sync().error).toBeNull();
  });
});
