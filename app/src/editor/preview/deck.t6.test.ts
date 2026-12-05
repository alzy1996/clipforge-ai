/**
 * T5 leftover fixed in T6: an imported IMAGE (a still with origin "file") is drawn. The deck never
 * loads it on a video element (none can show a PNG / JPEG); it reports the image's URL, ready and not
 * loading, so the compositor (LivePicture) uploads it as a texture, or shows it as an <img>.
 */
import { describe, expect, it } from "vitest";
import { needsCompositor, planAt } from "../model/plan";
import { previewPlan } from "../model/frame";
import { media, proj } from "../model/testkit";
import type { StillItem } from "../model/types";
import { PreviewDeck, type MediaEl, type SourceState } from "./deck";

class FakeEl implements MediaEl {
  src = "";
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  muted = false;
  paused = true;
  seeking = false;
  readyState = 4;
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

const img = (id: string, trackId: string, start: number, dur: number): StillItem => ({ id, kind: "still", trackId, start, dur, clipId: "img", srcAt: 0, origin: "file" });

function setup() {
  const videos = [new FakeEl(), new FakeEl(), new FakeEl(), new FakeEl()];
  const sources: Record<string, SourceState> = { img: { state: "image", url: "asset://img.png" } };
  const deck = new PreviewDeck({
    videos,
    audios: [new FakeEl()],
    source: (id) => sources[id] ?? { state: "ready", source: { url: `proxy-${id}.mp4`, t0: 90 } },
    setBuffering: () => undefined,
  });
  return { deck, videos };
}

const input = (p: ReturnType<typeof proj>, playhead: number) => ({ project: p, playhead, playing: false, volume: 1, muted: false });

describe("imported images in the preview", () => {
  it("an image on MEDIA 1: no element loads it, the view is not loading and carries its URL; the plan needs the compositor", () => {
    const { deck, videos } = setup();
    const p = proj([media("i1", "t1", 0, 90, "a", 100), img("i2", "t1", 90, 90)]);
    const v = deck.sync(input(p, 120));
    expect(v).toEqual({ shown: null, loading: false, error: null, image: "asset://img.png" });
    expect(videos.every((el) => el.src !== "asset://img.png")).toBe(true);
    expect(deck.layerSlots()).toEqual([{ itemId: "i2", clipId: "img", slot: null, ready: true, srcTime: 0, image: "asset://img.png" }]);
    const fr = planAt(previewPlan(p), 120);
    expect(needsCompositor(fr)).toBe(true);
    // The clip before it plays on an element as before.
    const v0 = deck.sync(input(p, 30));
    expect(v0.image).toBeUndefined();
    expect(v0.error).toBeNull();
  });

  it("an image over MEDIA 1 (MEDIA 2) is a layer with its URL while the clip under it plays on an element", () => {
    const { deck } = setup();
    const p = proj([media("i1", "t1", 0, 300, "a", 100), img("i2", "t2", 30, 90)]);
    const v = deck.sync(input(p, 60));
    expect(v.error).toBeNull();
    const slots = deck.layerSlots();
    expect(slots.find((l) => l.itemId === "i2")).toMatchObject({ image: "asset://img.png", slot: null, ready: true });
    expect(slots.find((l) => l.itemId === "i1")?.slot).not.toBeNull();
  });
});
