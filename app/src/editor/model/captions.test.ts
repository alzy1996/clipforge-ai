/** Text in project v2 (docs/05 §8.2): animations, word by word, 9:16 placement, captions from words. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPTION_PRESET,
  captionsToText,
  derived916,
  hasArabic,
  placementFor,
  setTextAnim,
  setTextPlacement,
  settleText,
  textWords,
  wordCount,
} from "./captions";
import { setTrackFlag, splitItems, trimItem } from "./ops";
import { get, media, problems, proj, testCtx, text } from "./testkit";
import type { Ctx, TextItem, Word } from "./types";

const ctx = testCtx();
const tx = (p: ReturnType<typeof proj>, id: string) => get(p, id) as TextItem;

describe("words", () => {
  it("splits on spaces, finds Arabic", () => {
    expect(textWords("  nice   shot\nmate ")).toEqual(["nice", "shot", "mate"]);
    expect(wordCount("")).toBe(0);
    expect(hasArabic("لقطة رائعة")).toBe(true);
    expect(hasArabic("GG 123")).toBe(false);
  });
});

describe("settleText (invariant 5)", () => {
  it("In + Out fit the item, Out shrinks first, each at least 2 frames", () => {
    const it = text("i1", "t5", 0, 30, { animIn: { kind: "pop", dur: 20 }, animOut: { kind: "fade", dur: 20 } });
    expect(settleText(it)).toMatchObject({ animIn: { kind: "pop", dur: 20 }, animOut: { kind: "fade", dur: 10 } });
    const tight = text("i1", "t5", 0, 30, { animIn: { kind: "pop", dur: 29 }, animOut: { kind: "fade", dur: 20 } });
    expect(settleText(tight)).toMatchObject({ animIn: { dur: 28 }, animOut: { dur: 2 } });
    const ok = text("i1", "t5", 0, 30, { animIn: { kind: "pop", dur: 12 } });
    expect(settleText(ok)).toBe(ok);
  });

  it("word by word spans the item up to its Out; a kind not allowed on its side is dropped", () => {
    const k = text("i1", "t5", 0, 60, { text: "a b", animIn: { kind: "kinetic", dur: 5 }, animOut: { kind: "fade", dur: 12 } });
    expect(settleText(k)).toMatchObject({ animIn: { kind: "kinetic", dur: 48 }, animOut: { kind: "fade", dur: 12 } });
    const bad = text("i1", "t5", 0, 60, { animOut: { kind: "kinetic", dur: 12 }, animIn: { kind: "nope", dur: 12 } });
    expect(settleText(bad)).toMatchObject({ animIn: null, animOut: null });
  });

  it("wordAt: whole, non-decreasing, inside [0, dur − 1]; null when the word count changed", () => {
    const w = text("i1", "t5", 0, 30, { text: "a b c d", wordAt: [5, 2, 40, -3] });
    expect(settleText(w).wordAt).toEqual([5, 5, 29, 29]);
    expect(settleText(text("i1", "t5", 0, 30, { text: "a b", wordAt: [0, 1, 2] })).wordAt).toBeNull();
    expect(settleText(text("i1", "t5", 0, 30, { text: "a b", wordAt: [0.4, 3.6] })).wordAt).toEqual([0, 4]);
  });
});

describe("setTextAnim", () => {
  const p0 = () => proj([text("i1", "t5", 0, 60)]);

  it("catalog defaults; word by word covers the whole item; null removes", () => {
    let p = setTextAnim(p0(), "i1", "in", { kind: "pop" });
    expect(tx(p, "i1").animIn).toEqual({ kind: "pop", dur: 12 });
    p = setTextAnim(p, "i1", "out", { kind: "typewriter" });
    expect(tx(p, "i1").animOut).toEqual({ kind: "typewriter", dur: 30 });
    p = setTextAnim(p, "i1", "in", { kind: "kinetic" });
    // In wins the room: the Out keeps its minimum, word by word the rest.
    expect(tx(p, "i1")).toMatchObject({ animIn: { kind: "kinetic", dur: 58 }, animOut: { kind: "typewriter", dur: 2 } });
    p = setTextAnim(p, "i1", "out", null);
    expect(tx(p, "i1")).toMatchObject({ animIn: { kind: "kinetic", dur: 60 }, animOut: null });
    expect(setTextAnim(p, "i1", "out", null)).toBe(p);
    expect(problems(p, ctx)).toEqual([]);
  });

  it("the side set wins: a long In shrinks Out; Out stays within what In leaves", () => {
    let p = setTextAnim(p0(), "i1", "out", { kind: "fade", dur: 30 });
    p = setTextAnim(p, "i1", "in", { kind: "fade", dur: 50 });
    expect(tx(p, "i1")).toMatchObject({ animIn: { dur: 50 }, animOut: { dur: 10 } });
    p = setTextAnim(p, "i1", "out", { kind: "fade", dur: 40 });
    expect(tx(p, "i1")).toMatchObject({ animIn: { dur: 50 }, animOut: { dur: 10 } });
  });

  it("refuses word by word as an Out, unknown kinds, a locked track", () => {
    const p = p0();
    expect(setTextAnim(p, "i1", "out", { kind: "kinetic" })).toBe(p);
    expect(setTextAnim(p, "i1", "in", { kind: "spin" })).toBe(p);
    expect(setTextAnim(setTrackFlag(p, "t5", "locked", true), "i1", "in", { kind: "pop" }).items[0]).toMatchObject({ animIn: null });
    expect(setTextAnim(p, "nope", "in", { kind: "pop" })).toBe(p);
  });
});

describe("split and trim of a text (docs/05 §8.2 'What edits do')", () => {
  const anim = () =>
    proj([text("i1", "t5", 0, 90, { text: "one two three four", animIn: { kind: "pop", dur: 12 }, animOut: { kind: "fade", dur: 12 }, wordAt: [0, 20, 50, 70] })]);

  it("left keeps In and loses Out; right keeps Out and loses In; wordAt clamped / moved", () => {
    const r = splitItems(anim(), ["i1"], 40);
    const left = tx(r.project, "i1");
    const right = tx(r.project, r.newIds[0]);
    expect(left).toMatchObject({ dur: 40, animIn: { kind: "pop", dur: 12 }, animOut: null, wordAt: [0, 20, 39, 39] });
    expect(right).toMatchObject({ start: 40, dur: 50, animIn: null, animOut: { kind: "fade", dur: 12 }, wordAt: [0, 0, 10, 30] });
    expect(problems(r.project, ctx)).toEqual([]);
  });

  it("word by word is a reveal: both parts keep it", () => {
    const p = setTextAnim(anim(), "i1", "in", { kind: "kinetic" });
    const r = splitItems(p, ["i1"], 40);
    expect(tx(r.project, "i1").animIn?.kind).toBe("kinetic");
    expect(tx(r.project, r.newIds[0]).animIn?.kind).toBe("kinetic");
  });

  it("a start trim by d gives wordAt − d (at least 0); an end trim is clamped by settle", () => {
    const p = trimItem(anim(), ctx, "i1", "start", 25);
    expect(tx(p, "i1")).toMatchObject({ start: 25, dur: 65, wordAt: [0, 0, 25, 45] });
    const q = trimItem(anim(), ctx, "i1", "end", -30);
    expect(settleText(tx(q, "i1")).wordAt).toEqual([0, 20, 50, 59]);
  });
});

describe("placement", () => {
  it("9:16 is derived (size × 0.75) until edited there; 16:9 edits x, y, size as in T2", () => {
    const p = proj([text("i1", "t5", 0, 60, { x: 0.4, y: 0.3 })]);
    const it = tx(p, "i1");
    expect(derived916(it)).toEqual({ x: 0.4, y: 0.3, size: 54 });
    expect(placementFor(it, "16x9")).toEqual({ x: 0.4, y: 0.3, size: 72 });
    const q = setTextPlacement(p, "i1", "9x16", { y: 0.7 });
    expect(tx(q, "i1").at916).toEqual({ x: 0.4, y: 0.7, size: 54 });
    expect(tx(q, "i1")).toMatchObject({ x: 0.4, y: 0.3 });
    const r = setTextPlacement(q, "i1", "16x9", { x: 2, size: 100 });
    expect(tx(r, "i1")).toMatchObject({ x: 1, y: 0.3, style: { size: 100 }, at916: { x: 0.4, y: 0.7, size: 54 } });
    expect(setTextPlacement(r, "i1", "16x9", { x: 1 })).toBe(r);
    expect(setTextPlacement(p, "i1", "9x16", {})).toBe(p);
  });
});

describe("captionsToText", () => {
  // "a" at 100 s on MEDIA 1 for 10 s; words in VOD seconds.
  const words: Word[] = [
    { i: 0, t0_s: 100.5, t1_s: 100.8, text: "nice," },
    { i: 1, t0_s: 100.9, t1_s: 101.2, text: "shot" },
    { i: 2, t0_s: 101.3, t1_s: 101.6, text: "mate" },
    { i: 3, t0_s: 101.7, t1_s: 102.0, text: "again" },
    { i: 4, t0_s: 103.5, t1_s: 103.8, text: "wow" }, // after a 1.5 s pause: a new line
    { i: 5, t0_s: 115.0, t1_s: 115.3, text: "outside" }, // past the item: left out
  ];
  const base = () => proj([media("i1", "t1", 0, 300, "a", 100)]);
  const wctx = (w: Word[] = words, more: Partial<Ctx> = {}): Ctx => ({ ...ctx, words: { a: w }, ...more });

  it("lines of up to 3 words, a new line after a pause, upper-cased EN, kinetic with wordAt, on a Captions track", () => {
    const r = captionsToText(base(), wctx(), ["i1"]);
    expect(r.ids).toHaveLength(3);
    const items = r.ids.map((id) => tx(r.project, id));
    expect(items.map((x) => x.text)).toEqual(["NICE SHOT MATE", "AGAIN", "WOW"]);
    expect(items.map((x) => x.start)).toEqual([15, 51, 105]);
    expect(items[0].wordAt).toEqual([0, 12, 24]);
    for (const x of items) {
      expect(x.animIn).toEqual({ kind: "kinetic", dur: x.dur });
      expect(x.style).toMatchObject({ font: "Inter", weight: 800, color: "#FFFFFF", border: "#000000", borderOpacity: 1, size: 54 });
      expect(x).toMatchObject({ x: 0.5, y: 0.85, at916: { x: 0.5, y: 0.68, size: 40.5 } });
    }
    // Never into the next line; held 0.4 s after the last word and at least 1 s otherwise.
    expect(items[0].start + items[0].dur).toBeLessThanOrEqual(items[1].start);
    expect(items[2].dur).toBe(30);
    const track = r.project.tracks.find((t) => t.id === items[0].trackId);
    expect(track).toMatchObject({ kind: "text", role: "captions", hidden: false, locked: false });
    expect(problems(r.project, ctx)).toEqual([]);
    // Again: the captions track is not empty now, so a new one.
    const again = captionsToText(r.project, wctx(), ["i1"]);
    expect(tx(again.project, again.ids[0]).trackId).not.toBe(items[0].trackId);
  });

  it("Arabic: Cairo 900, not upper-cased; caption_y from the profile", () => {
    const ar: Word[] = [
      { i: 0, t0_s: 100.5, t1_s: 100.9, text: "لقطة" },
      { i: 1, t0_s: 101.0, t1_s: 101.4, text: "رائعة،" },
    ];
    const preset = { ...DEFAULT_CAPTION_PRESET, caption_y: { "169": 0.8, "916_A": 0.25 } };
    const r = captionsToText(base(), wctx(ar, { captionPreset: preset }), ["i1"]);
    const x = tx(r.project, r.ids[0]);
    expect(x.text).toBe("لقطة رائعة");
    expect(x.style).toMatchObject({ font: "Cairo", weight: 900, size: 60.48 });
    expect(x).toMatchObject({ y: 0.8, at916: { y: 0.25 } });
  });

  it("follows the clip's speed and srcIn; no words → the same project", () => {
    const fast = proj([media("i1", "t1", 0, 150, "a", 100, { speed: 2 })]);
    const r = captionsToText(fast, wctx(), ["i1"]);
    expect(tx(r.project, r.ids[0]).start).toBe(8); // 0.5 s of source at 2× = 7.5 frames
    const p = base();
    expect(captionsToText(p, ctx, ["i1"])).toEqual({ project: p, ids: [] });
    expect(captionsToText(p, wctx([]), ["i1"]).project).toBe(p);
    expect(captionsToText(p, wctx(), ["nope"]).project).toBe(p);
  });
});
