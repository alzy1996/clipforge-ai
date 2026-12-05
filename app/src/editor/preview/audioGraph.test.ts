import { describe, expect, it } from "vitest";
import { AudioGraph, GAIN_MAX, elementVolume, nodeGain, type AudioContextLike, type GainNodeLike } from "./audioGraph";
import type { MediaEl } from "./deck";

const el = (): MediaEl => ({
  src: "",
  currentTime: 0,
  playbackRate: 1,
  volume: 0.5,
  muted: false,
  paused: true,
  seeking: false,
  readyState: 4,
  play: () => Promise.resolve(),
  pause: () => undefined,
  load: () => undefined,
  removeAttribute: () => undefined,
});

function fakeContext(opts: { refuse?: boolean; state?: string } = {}) {
  const gains: GainNodeLike[] = [];
  const captured: unknown[] = [];
  let resumes = 0;
  const ctx: AudioContextLike & { state: string } = {
    state: opts.state ?? "running",
    destination: "out",
    createGain() {
      const g = { gain: { value: 1 }, connect: () => undefined };
      gains.push(g);
      return g;
    },
    createMediaElementSource(e: never) {
      if (opts.refuse) throw new Error("InvalidStateError");
      captured.push(e);
      return { connect: () => undefined };
    },
    resume() {
      resumes++;
      return Promise.resolve();
    },
  };
  return { ctx, gains, captured, resumes: () => resumes };
}

describe("gain mapping", () => {
  it("node gain: linear, 0 when muted, clamped to 0 … GAIN_MAX; element volume clamped to 1", () => {
    expect(nodeGain(1.995, false)).toBeCloseTo(1.995, 9);
    expect(nodeGain(1.5, true)).toBe(0);
    expect(nodeGain(-1, false)).toBe(0);
    expect(nodeGain(99, false)).toBe(GAIN_MAX);
    expect(nodeGain(Number.NaN, false)).toBe(0);
    expect(elementVolume(0.25)).toBe(0.25);
    expect(elementVolume(2)).toBe(1);
  });
});

describe("AudioGraph", () => {
  it("captures an element once and sets the node gain (above 1 allowed), the element at full volume", () => {
    const f = fakeContext();
    const g = new AudioGraph({ context: () => f.ctx });
    const a = el();
    g.level(a, 2.2, false);
    g.level(a, 0.3, false);
    expect(f.captured).toEqual([a]);
    expect(f.gains).toHaveLength(1);
    expect(f.gains[0].gain.value).toBeCloseTo(0.3, 9);
    expect(a.volume).toBe(1);
    expect(g.modeOf(a)).toBe("webaudio");
    g.level(a, 0.3, true);
    expect(f.gains[0].gain.value).toBe(0);
    expect(a.muted).toBe(true);
    expect(g.limited()).toBe(false);
  });

  it("makes one context for every element and resumes it when suspended", () => {
    let made = 0;
    const f = fakeContext({ state: "suspended" });
    const g = new AudioGraph({
      context: () => {
        made++;
        return f.ctx;
      },
    });
    g.level(el(), 1, false);
    g.level(el(), 1, false);
    expect(made).toBe(1);
    expect(f.captured).toHaveLength(2);
    expect(f.resumes()).toBe(2);
  });

  it("falls back to element.volume clamped to 1 with no WebAudio, with one quiet note", () => {
    const notes: string[] = [];
    const g = new AudioGraph({ context: () => null, note: (m) => notes.push(m) });
    const a = el();
    g.level(a, 0.4, false);
    expect(a.volume).toBeCloseTo(0.4, 9);
    expect(notes).toHaveLength(0);
    g.level(a, 1.8, false);
    g.level(a, 1.9, false);
    expect(a.volume).toBe(1);
    expect(notes).toHaveLength(1);
    expect(g.limited()).toBe(true);
    expect(g.modeOf(a)).toBe("element");
  });

  it("never captures while CORS is blocked (WebAudio would read silence)", () => {
    const f = fakeContext();
    let blocked = true;
    const g = new AudioGraph({ context: () => f.ctx, corsBlocked: () => blocked, note: () => undefined });
    const a = el();
    g.level(a, 0.7, false);
    expect(f.captured).toHaveLength(0);
    expect(a.volume).toBeCloseTo(0.7, 9);
    // A new element once CORS is fine again (the pool mounts new elements) would be captured.
    blocked = false;
    const b = el();
    g.level(b, 0.7, false);
    expect(f.captured).toEqual([b]);
  });

  it("an element the context refuses stays on element.volume and is not tried again", () => {
    const f = fakeContext({ refuse: true });
    let tries = 0;
    const ctx = { ...f.ctx, createMediaElementSource: (e: never) => (tries++, f.ctx.createMediaElementSource(e)) };
    const g = new AudioGraph({ context: () => ctx, note: () => undefined });
    const a = el();
    g.level(a, 0.6, false);
    g.level(a, 0.6, false);
    expect(tries).toBe(1);
    expect(a.volume).toBeCloseTo(0.6, 9);
    expect(g.modeOf(a)).toBe("element");
  });
});
