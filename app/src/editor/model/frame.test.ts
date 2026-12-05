import { describe, expect, it } from "vitest";
import { nextPicture, nextPictureAt, resolveFrame } from "./frame";
import { audio, get, media, proj, stdTracks, text } from "./testkit";
import type { Item, Track } from "./types";

/** MEDIA 1: A 0–300 (clip a from 100 s), B 300–450 (b from 200 s), C 450–540 (c from 5 s). */
const main3 = (more: Item[] = [], tracks: Track[] = stdTracks()) =>
  proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5), ...more], tracks);
const hide = (ids: string[]) => stdTracks().map((t) => (ids.includes(t.id) ? { ...t, hidden: true } : t));

describe("resolveFrame: picture", () => {
  it("the main track's item and the VOD second inside it", () => {
    const p = main3();
    expect(resolveFrame(p, 0).picture).toMatchObject({ item: { id: "i1" }, srcTime: 100 });
    expect(resolveFrame(p, 299).picture?.srcTime).toBeCloseTo(100 + 299 / 30, 9);
    expect(resolveFrame(p, 300).picture).toMatchObject({ item: { id: "i2" }, srcTime: 200 });
    expect(resolveFrame(p, 539).picture?.item.id).toBe("i3");
    expect(resolveFrame(p, 540).picture).toBeNull();
    expect(resolveFrame(proj([]), 0).picture).toBeNull();
  });

  it("the highest-numbered visible media track wins", () => {
    const over = media("i5", "t2", 100, 60, "b", 201);
    expect(resolveFrame(main3([over]), 120).picture).toMatchObject({ item: { id: "i5" }, srcTime: 201 + 20 / 30 });
    expect(resolveFrame(main3([over]), 160).picture?.item.id).toBe("i1");
    expect(resolveFrame(main3([over], hide(["t2"])), 120).picture?.item.id).toBe("i1");
    expect(resolveFrame(main3([], hide(["t1"])), 120).picture).toBeNull();
  });

  it("srcTime runs at the item's speed", () => {
    const p = proj([media("i5", "t1", 0, 60, "a", 100, { speed: 2 })]);
    expect(resolveFrame(p, 30).picture?.srcTime).toBe(102);
  });
});

describe("resolveFrame: texts", () => {
  it("text items under the frame, TEXT 1 first so higher tracks draw on top; hidden tracks skipped", () => {
    const top = text("i6", "t6", 0, 90, { text: "top" });
    const bottom = text("i5", "t5", 50, 90, { text: "bottom" });
    const p = main3([top, bottom]);
    expect(resolveFrame(p, 60).texts.map((t) => t.text)).toEqual(["bottom", "top"]);
    expect(resolveFrame(p, 10).texts.map((t) => t.id)).toEqual(["i6"]);
    expect(resolveFrame(p, 140).texts).toEqual([]);
    expect(resolveFrame(main3([top, bottom], hide(["t6"])), 60).texts.map((t) => t.id)).toEqual(["i5"]);
  });
});

describe("resolveFrame: sounds", () => {
  it("every audible clip sound at the frame: media at speed 1 and audio items", () => {
    const p = main3([audio("i5", "t3", 0, 60, "b", 200), audio("i6", "t4", 30, 60, "c", 5)]);
    const s = resolveFrame(p, 45).sounds;
    expect(s.map((x) => x.item.id)).toEqual(["i1", "i5", "i6"]);
    expect(s[1].srcTime).toBe(201.5);
    expect(s[2].srcTime).toBe(5.5);
  });

  it("muted, silent (volume 0), sped-up media and hidden tracks are not heard", () => {
    const p = proj(
      [
        media("i1", "t1", 0, 300, "a", 100, { muted: true }),
        media("i2", "t2", 0, 60, "a", 100, { speed: 2 }),
        audio("i3", "t3", 0, 60, "b", 200, { volume: 0 }),
        audio("i4", "t4", 0, 60, "b", 200),
      ],
      hide(["t4"]),
    );
    expect(resolveFrame(p, 10).sounds).toEqual([]);
    const slow = proj([media("i1", "t1", 0, 300, "a", 100, { speed: 0.5 })]);
    expect(resolveFrame(slow, 10).sounds).toEqual([]);
  });

  it("a lower media track under the picture is still heard; a hidden media track is not", () => {
    const over = media("i5", "t2", 100, 60, "b", 200, { muted: true });
    expect(resolveFrame(main3([over]), 120).sounds.map((x) => x.item.id)).toEqual(["i1"]);
    const loudOver = media("i5", "t2", 100, 60, "b", 200);
    expect(resolveFrame(main3([loudOver], hide(["t1"])), 120).sounds.map((x) => x.item.id)).toEqual(["i5"]);
  });
});

describe("nextPicture", () => {
  it("the item after the current picture item ends (for preloading)", () => {
    const p = main3();
    expect(nextPicture(p, 10)?.id).toBe("i2");
    expect(nextPicture(p, 300)?.id).toBe("i3");
    expect(nextPicture(p, 449)?.id).toBe("i3");
    expect(nextPicture(p, 450)).toBeNull();
    expect(nextPicture(p, 9999)).toBeNull();
  });

  it("from a gap: the first picture item starting at or after the frame", () => {
    const p = proj([media("i5", "t2", 500, 60)]);
    expect(nextPicture(p, 0)?.id).toBe("i5");
    expect(nextPicture(p, 500)).toBeNull();
  });

  it("an overlay that starts with the next main item is the picture there", () => {
    const over = media("i5", "t2", 300, 60, "b", 200);
    expect(nextPicture(main3([over]), 10)?.id).toBe("i5");
    expect(nextPicture(main3([over], hide(["t2"])), 10)?.id).toBe("i2");
  });

  it("an item covered by a higher track at its start is skipped; the overlay itself is next", () => {
    const over = media("i5", "t2", 290, 200, "b", 195);
    // Current picture A (0–300); the overlay takes over at 290. B starts at 300 under it (never shown),
    // C at 450 too: when the overlay ends at 490, C shows from its 40th frame.
    expect(nextPictureAt(main3([over]), 10)).toEqual({ item: over, frame: 290, srcTime: 195 });
    const after = nextPictureAt(main3([over]), 300);
    expect(after?.item.id).toBe("i3");
    expect(after?.frame).toBe(490);
    expect(after?.srcTime).toBeCloseTo(5 + 40 / 30, 9);
  });

  it("a MEDIA 2 overlay that starts during the current picture is preloaded, then the clip under it (LOGIC-6)", () => {
    const a = media("i1", "t1", 0, 300, "a", 100);
    const b = media("i2", "t2", 100, 100, "b", 200);
    const p = proj([a, b]);
    expect(nextPictureAt(p, 50)).toEqual({ item: b, frame: 100, srcTime: 200 });
    expect(nextPicture(p, 50)?.id).toBe("i2");
    // Inside the overlay: A comes back at 200, 200 frames into its clip.
    const back = nextPictureAt(p, 150);
    expect(back).toMatchObject({ item: { id: "i1" }, frame: 200 });
    expect(back?.srcTime).toBeCloseTo(100 + 200 / 30, 9);
    // After A comes back nothing changes again; a hidden MEDIA 2 is never the next picture.
    expect(nextPicture(p, 250)).toBeNull();
    expect(nextPicture(proj([a, b], hide(["t2"])), 50)).toBeNull();
  });

  it("skips black frames to the next picture", () => {
    const p = proj([media("i1", "t2", 0, 60), media("i2", "t2", 200, 60, "b", 200)]);
    expect(nextPictureAt(p, 30)).toEqual({ item: get(p, "i2"), frame: 200, srcTime: 200 });
  });
});
