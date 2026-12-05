/**
 * T5 preview audio (docs/05 §9.2 / §10 D): the deck's pool plays imported files and SFX from their own
 * proxies at gainAt × master, reuses its six elements, never asks for a missing file, and keeps the
 * one sound rule (no voice-bearing sound on varispeed frames).
 */
import { describe, expect, it } from "vitest";
import { dbToGain, gainAt } from "../model/audio";
import { audio, media, proj, testCtx, withAssets } from "../model/testkit";
import type { Ctx, Item, Project } from "../model/types";
import { AUDIO_POOL } from "./audioGraph";
import { PreviewDeck, poolSounds, type DeckInput, type MediaEl, type SourceState } from "./deck";

class FakeEl implements MediaEl {
  src = "";
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  muted = false;
  paused = true;
  seeking = false;
  readyState = 4;
  preservesPitch?: boolean;
  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
  load(): void {}
  removeAttribute(): void {}
}

const T0: Record<string, number> = { a: 90, b: 190, c: 0 };

function setup(extra: Record<string, SourceState> = {}) {
  const videos = [new FakeEl(), new FakeEl(), new FakeEl()];
  const audios = Array.from({ length: AUDIO_POOL }, () => new FakeEl());
  const asked: string[] = [];
  const levels = new Map<MediaEl, { gain: number; muted: boolean }>();
  const deck = new PreviewDeck({
    videos,
    audios,
    source: (id) => {
      asked.push(id);
      if (extra[id]) return extra[id];
      // Assets: their engine copy from t0 0; clips: the 540p proxy.
      return { state: "ready", source: { url: id in T0 ? `proxy-${id}.mp4` : `asset-${id}.m4a`, t0: T0[id] ?? 0, gameUrl: id in T0 ? `game-${id}.m4a` : undefined } };
    },
    setBuffering: () => undefined,
    soundLevel: (el, gain, muted) => {
      levels.set(el, { gain, muted });
      el.muted = muted;
    },
  });
  return { deck, videos, audios, asked, levels };
}

const ctx = (more: Partial<Ctx> = {}): Ctx => ({ ...withAssets(testCtx()), ...more });
const at = (project: Project, playhead: number, c: Ctx | undefined, more: Partial<DeckInput> = {}): DeckInput => ({
  project,
  playhead,
  playing: false,
  volume: 1,
  muted: false,
  ctx: c,
  ...more,
});
/** MEDIA 1 = clip a over 0–300 plus the given items. */
const withMain = (more: Item[]) => proj([media("i1", "t1", 0, 300, "a", 100), ...more]);
const song = (id: string, start: number, dur: number, more: Parameters<typeof audio>[6] = {}) => audio(id, "t3", start, dur, "song", 10, { origin: "file", ...more });

describe("T5 deck: imported sounds at gainAt", () => {
  it("plays a song from its own proxy (t0 0) at gainAt × master, above 1 when the gain is", () => {
    const { deck, audios, levels } = setup();
    const c = ctx();
    const p = withMain([song("m", 0, 300, { volume: 2, fadeIn: 30, vol: [{ at: 0, gainDb: 6 }] })]);
    deck.sync(at(p, 15, c, { volume: 0.8 }));
    const el = audios.find((a) => a.src === "asset-song.m4a")!;
    expect(el).toBeDefined();
    // srcIn 10 s + 15 frames at 30 fps.
    expect(el.currentTime).toBeCloseTo(10.5, 1);
    const want = 0.8 * gainAt(p, c, p.items[1], 15);
    // Volume 2 × +6 dB × sin(π/4) × master 0.8: about 2.26 (a GainNode, not element.volume).
    expect(want).toBeCloseTo(0.8 * 2 * dbToGain(6) * Math.sin(Math.PI / 4), 6);
    expect(levels.get(el)!.gain).toBeCloseTo(want, 9);
    expect(levels.get(el)!.gain).toBeGreaterThan(1);
  });

  it("ducks a song under the voice (ctx.speech through the heard clip)", () => {
    const { deck, audios, levels } = setup();
    // Clip a shows VOD 100…110 s; speech 101…105 s → frames 30…150.
    const c = ctx({ speech: [{ t0: 101, t1: 105 }] });
    const p = withMain([song("m", 0, 300, { duck: true })]);
    deck.sync(at(p, 120, c));
    const g = levels.get(audios.find((a) => a.src === "asset-song.m4a")!)!.gain;
    expect(20 * Math.log10(g)).toBeCloseTo(-12, 6);
    deck.sync(at(p, 280, c));
    expect(levels.get(audios.find((a) => a.src === "asset-song.m4a")!)!.gain).toBeCloseTo(1, 9);
  });

  it("plays SFX and a song together, never asks for a missing file, and leaves hidden or muted ones out", () => {
    const { deck, audios, asked } = setup();
    const p = proj(
      [
        media("i1", "t1", 0, 300, "a", 100),
        song("m", 0, 300),
        audio("s", "t4", 0, 18, "hit_1", 0, { origin: "sfx" }),
        audio("g", "t4", 100, 50, "gone", 0, { origin: "file" }),
        audio("q", "t4", 200, 50, "whoosh_2", 0, { origin: "sfx", muted: true }),
      ],
    );
    deck.sync(at(p, 5, ctx()));
    expect(audios.map((a) => a.src).filter(Boolean).sort()).toEqual(["asset-hit_1.m4a", "asset-song.m4a"]);
    deck.sync(at(p, 120, ctx()));
    deck.sync(at(p, 210, ctx()));
    expect(asked).not.toContain("gone");
    expect(asked).not.toContain("whoosh_2");
  });

  it("without a ctx it plays as T4 (no asset sounds, item volume × plan fade)", () => {
    const { deck, audios } = setup();
    const p = withMain([song("m", 0, 300), audio("v", "t4", 0, 300, "a", 100, { volume: 0.5 })]);
    deck.sync(at(p, 10, undefined));
    expect(audios.map((a) => a.src).filter(Boolean)).toEqual(["proxy-a.mp4"]);
  });
});

describe("T5 deck: the pool of six", () => {
  const seven = () => proj([media("i1", "t1", 0, 600, "a", 100), ...Array.from({ length: 7 }, (_, i) => audio(`s${i}`, i % 2 ? "t4" : "t3", i * 10, 40 + i * 30, `hit_${(i % 3) + 1}`, 0, { origin: "sfx" }))]);

  it("plays at most six sounds, keeps each on its element while it plays, and hands a finished one's element on", () => {
    const { deck, audios } = setup();
    const p = seven();
    const c = ctx();
    deck.sync(at(p, 55, c, { playing: true }));
    // s0 (0–40) has ended; s1 … s6 play (60 → s6 starts at 60, so 5 now).
    const at55 = new Map(audios.map((a, i) => [i, a.src]));
    deck.sync(at(p, 58, c, { playing: true }));
    audios.forEach((a, i) => expect(a.src).toBe(at55.get(i)));
    // At 65 six sounds (s1 … s6) play: all six elements, none reloaded.
    deck.sync(at(p, 65, c, { playing: true }));
    expect(audios.filter((a) => !a.paused)).toHaveLength(AUDIO_POOL);
    const owners = audios.map((a) => a.src);
    // s1 (10–80) ends: at 85 its element pauses and is free again.
    deck.sync(at(p, 85, c, { playing: true }));
    expect(audios.filter((a) => !a.paused)).toHaveLength(5);
    expect(audios.filter((a, i) => !a.paused && a.src === owners[i])).toHaveLength(5);
  });

  it("with seven at once, the seventh is not played (sounds beyond the pool are dropped)", () => {
    const { deck, audios } = setup();
    // Seven SFX all covering frame 20.
    const p = proj([media("i1", "t1", 0, 300, "a", 100), ...Array.from({ length: 7 }, (_, i) => audio(`s${i}`, i % 2 ? "t4" : "t3", 0, 100, "boom_1", 0, { origin: "sfx" }))]);
    // Same lanes overlap in this hand-made project; the deck plays what the project holds.
    deck.sync(at(p, 20, ctx(), { playing: true }));
    expect(audios.filter((a) => !a.paused)).toHaveLength(AUDIO_POOL);
  });
});

describe("T5 deck: the one sound rule still holds", () => {
  it("a varispeed clip's mixed (voice-bearing) sound is muted on its element and never on the pool", () => {
    const { deck, videos, audios, levels } = setup();
    const c = ctx({ speech: [{ t0: 100, t1: 110 }] });
    const p = proj([
      media("i1", "t1", 0, 150, "a", 100, { speed: 2 }),
      // A detached (mixed) sound of the same clip at speed 2: illegal for the pool.
      audio("x", "t4", 0, 150, "a", 100, { speed: 2 }),
      song("m", 0, 150, { duck: true }),
    ]);
    deck.sync(at(p, 30, c, { playing: true }));
    const pic = videos.find((v) => v.src === "proxy-a.mp4")!;
    expect(pic.muted).toBe(true);
    // Only the game-only proxy (varispeed, pitch following) and the song play on the pool.
    const on = audios.filter((a) => a.src);
    expect(on.map((a) => a.src).sort()).toEqual(["asset-song.m4a", "game-a.m4a"]);
    const game = audios.find((a) => a.src === "game-a.m4a")!;
    expect(game.playbackRate).toBe(2);
    expect(game.preservesPitch).toBe(false);
    // The sped clip is no voice: the song is not ducked.
    expect(levels.get(audios.find((a) => a.src === "asset-song.m4a")!)!.gain).toBeCloseTo(1, 9);
  });

  it("poolSounds drops every sound off speed 1 and audio items whose speed is not 1", () => {
    const p = withMain([audio("x", "t4", 0, 300, "a", 100, { speed: 2 })]);
    const x = p.items[1];
    if (x.kind !== "audio") throw new Error("audio");
    expect(poolSounds(p, 10, [{ item: x, srcTime: 100, fade: 1, speed: 1 }], new Set(), 1, ctx())).toEqual([]);
    expect(poolSounds(p, 10, [{ item: { ...x, speed: 1 }, srcTime: 100, fade: 1, speed: 2 }], new Set(), 1, ctx())).toEqual([]);
  });
});
