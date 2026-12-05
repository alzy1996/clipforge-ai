import { describe, expect, it } from "vitest";
import {
  STYLE_LIMITS,
  addText,
  addTrack,
  canHost,
  clampSpeed,
  clipText,
  compareTracks,
  cutFrames,
  deleteItems,
  detachSound,
  duplicateItems,
  insertClip,
  itemById,
  itemEnd,
  itemsOnTrack,
  mainTrack,
  mergeStyle,
  moveItems,
  nextCut,
  pasteItems,
  prevCut,
  projectFrames,
  removeTrack,
  repackMain,
  setAspect,
  setItemProps,
  setSpeed,
  setTrackFlag,
  sourceOf,
  splitItems,
  trackById,
  trimItem,
  trimLimits,
} from "./ops";
import { resolveFrame } from "./frame";
import { audio, get, lane, media, problems, proj, stdTracks, testCtx, text, track, vod1Project } from "./testkit";
import { DEFAULT_TEXT_STYLE, type AudioItem, type Item, type MediaItem, type Project, type TextItem, type Track } from "./types";

const ctx = testCtx();
/** MEDIA 1: A 0–300 (clip a, 10 s), B 300–450 (clip b, 5 s), C 450–540 (clip c, 3 s). */
const A = () => media("i1", "t1", 0, 300, "a", 100);
const B = () => media("i2", "t1", 300, 150, "b", 200);
const C = () => media("i3", "t1", 450, 90, "c", 5);
const main3 = (more: Item[] = [], tracks: Track[] = stdTracks()) => proj([A(), B(), C(), ...more], tracks);
const lock = (ids: string[], tracks: Track[] = stdTracks()) => tracks.map((t) => (ids.includes(t.id) ? { ...t, locked: true } : t));
const ok = (p: Project) => expect(problems(p, ctx)).toEqual([]);
const ids = (p: Project, trackId: string) => lane(p, trackId).map(([id]) => id);

describe("queries", () => {
  it("find items and tracks, the main track, ends", () => {
    const p = main3();
    expect(itemById(p, "i2")).toEqual(B());
    expect(itemById(p, "nope")).toBeUndefined();
    expect(trackById(p, "t3")?.kind).toBe("audio");
    expect(trackById(p, "t99")).toBeUndefined();
    expect(mainTrack(p)?.id).toBe("t1");
    expect(itemEnd(B())).toBe(450);
  });

  it("itemsOnTrack sorts by start", () => {
    const p = proj([media("i5", "t2", 300, 30), media("i4", "t2", 0, 30), C()]);
    expect(itemsOnTrack(p, "t2").map((it) => it.id)).toEqual(["i4", "i5"]);
    expect(itemsOnTrack(p, "t6")).toEqual([]);
  });

  it("projectFrames is the latest end on any track, 0 when empty", () => {
    expect(projectFrames(proj([]))).toBe(0);
    expect(projectFrames(main3())).toBe(540);
    expect(projectFrames(main3([text("i9", "t5", 600, 90)]))).toBe(690);
  });

  it("cutFrames: 0 + every start / end on visible tracks, sorted, no repeats", () => {
    const tracks = stdTracks().map((t) => (t.id === "t6" ? { ...t, hidden: true } : t));
    const p = main3([text("i9", "t5", 100, 50), text("i8", "t6", 470, 30)], tracks);
    expect(cutFrames(p)).toEqual([0, 100, 150, 300, 450, 540]);
    expect(cutFrames(proj([]))).toEqual([0]);
  });

  it("prevCut / nextCut step between cuts, null past either end", () => {
    const p = main3();
    expect(prevCut(p, 0)).toBeNull();
    expect(prevCut(p, 300)).toBe(0);
    expect(prevCut(p, 301)).toBe(300);
    expect(nextCut(p, 0)).toBe(300);
    expect(nextCut(p, 300)).toBe(450);
    expect(nextCut(p, 540)).toBeNull();
    expect(prevCut(p, 9999)).toBe(540);
  });

  it("canHost: same kind and not locked", () => {
    expect(canHost(track("t", "media", 1), "media")).toBe(true);
    expect(canHost(track("t", "media", 1), "audio")).toBe(false);
    expect(canHost(track("t", "text", 1, { locked: true }), "text")).toBe(false);
    expect(canHost(track("t", "audio", 1, { hidden: true }), "audio")).toBe(true);
  });

  it("compareTracks: media, audio, text, each by number", () => {
    const shuffled = [track("x", "text", 1), track("y", "audio", 2), track("z", "media", 2), track("w", "audio", 1), track("v", "media", 1)];
    expect([...shuffled].sort(compareTracks).map((t) => t.id)).toEqual(["v", "z", "w", "y", "x"]);
  });

  it("sourceOf only finds own keys", () => {
    expect(sourceOf(ctx, "a")?.inS).toBe(100);
    expect(sourceOf(ctx, "constructor")).toBeUndefined();
    expect(sourceOf(ctx, "__proto__")).toBeUndefined();
  });

  it("repackMain closes gaps in start order; a packed project comes back as is", () => {
    const loose = proj([media("i1", "t1", 50, 300), media("i2", "t1", 600, 150, "b", 200), media("i3", "t1", 400, 90, "c", 5)]);
    const p = repackMain(loose);
    expect(lane(p, "t1")).toEqual([
      ["i1", 0, 300],
      ["i3", 300, 90],
      ["i2", 390, 150],
    ]);
    const packed = main3();
    expect(repackMain(packed)).toBe(packed);
  });
});

describe("helpers", () => {
  it("clampSpeed rounds to 0.05 and keeps 0.25 … 4", () => {
    expect(clampSpeed(1.234)).toBe(1.25);
    expect(clampSpeed(1.15)).toBe(1.15);
    expect(clampSpeed(0.1)).toBe(0.25);
    expect(clampSpeed(9)).toBe(4);
    expect(clampSpeed(0.26)).toBe(0.25);
  });

  it("clipText keeps 500 characters without splitting one", () => {
    expect(clipText("hi")).toBe("hi");
    expect(clipText("x".repeat(501))).toHaveLength(500);
    const emoji = clipText("😀".repeat(600));
    expect(Array.from(emoji)).toHaveLength(500);
    expect(emoji).toBe("😀".repeat(500));
  });

  it("mergeStyle clamps and validates every field; same style → same object", () => {
    const base = DEFAULT_TEXT_STYLE;
    expect(mergeStyle(base, null)).toBe(base);
    expect(mergeStyle(base, { foo: 1 })).toBe(base);
    expect(mergeStyle(base, { size: base.size })).toBe(base);
    expect(mergeStyle(base, { size: 1 }).size).toBe(STYLE_LIMITS.size[0]);
    expect(mergeStyle(base, { size: 1000 }).size).toBe(400);
    expect(mergeStyle(base, { size: Number.NaN })).toBe(base);
    expect(mergeStyle(base, { letterSpacing: -50 }).letterSpacing).toBe(-20);
    expect(mergeStyle(base, { letterSpacing: 500 }).letterSpacing).toBe(100);
    expect(mergeStyle(base, { lineHeight: 5 }).lineHeight).toBe(3);
    expect(mergeStyle(base, { lineHeight: 0.1 }).lineHeight).toBe(0.6);
    expect(mergeStyle({ ...base, lineHeight: 1.4 }, { lineHeight: null }).lineHeight).toBeNull();
    expect(mergeStyle(base, { color: "#abcdef" }).color).toBe("#ABCDEF");
    expect(mergeStyle(base, { color: "blue" })).toBe(base);
    expect(mergeStyle(base, { color: "#abcdeg" })).toBe(base);
    expect(mergeStyle(base, { border: "#00ff00" }).border).toBe("#00FF00");
    expect(mergeStyle(base, { colorOpacity: 2, borderOpacity: -1 })).toMatchObject({ colorOpacity: 1, borderOpacity: 0 });
    expect(mergeStyle(base, { weight: 500 })).toBe(base);
    expect(mergeStyle(base, { weight: 700 }).weight).toBe(700);
    expect(mergeStyle(base, { font: "Comic" })).toBe(base);
    expect(mergeStyle(base, { font: "Cairo" }).font).toBe("Cairo");
    expect(mergeStyle(base, { align: "middle" })).toBe(base);
    expect(mergeStyle(base, { align: "justify" }).align).toBe("justify");
    expect(mergeStyle(base, { italic: "yes", underline: 1 })).toBe(base);
    expect(mergeStyle(base, { italic: true, underline: true })).toMatchObject({ italic: true, underline: true });
  });
});

describe("insertClip", () => {
  it('main track, "end": appended at the clip\'s full final span', () => {
    const p = main3();
    const r = insertClip(p, ctx, "a", "t1", "end");
    expect(r.id).toBe("i100");
    expect(r.project.nextId).toBe(101);
    expect(get(r.project, "i100")).toEqual(media("i100", "t1", 540, 300, "a", 100));
    ok(r.project);
  });

  it("main track: inserted at the boundary nearest the drop, ties go right", () => {
    const p = main3();
    // Boundaries 0, 300, 450, 540.
    expect(ids(insertClip(p, ctx, "b", "t1", 290).project, "t1")).toEqual(["i1", "i100", "i2", "i3"]);
    expect(ids(insertClip(p, ctx, "b", "t1", 375).project, "t1")).toEqual(["i1", "i2", "i100", "i3"]);
    expect(ids(insertClip(p, ctx, "b", "t1", -50).project, "t1")).toEqual(["i100", "i1", "i2", "i3"]);
    const mid = insertClip(p, ctx, "b", "t1", 290).project;
    expect(lane(mid, "t1")).toEqual([
      ["i1", 0, 300],
      ["i100", 300, 150],
      ["i2", 450, 150],
      ["i3", 600, 90],
    ]);
    ok(mid);
  });

  it("free media track: at the drop when free, else the nearest free slot", () => {
    const p = proj([media("i5", "t2", 0, 100)]);
    expect(get(insertClip(p, ctx, "b", "t2", 300).project, "i100").start).toBe(300);
    // b is 150 frames; dropped at 50 it would overlap i5 (0–100) → 100.
    const r = insertClip(p, ctx, "b", "t2", 50);
    expect(get(r.project, "i100")).toMatchObject({ trackId: "t2", start: 100, dur: 150 });
    expect(get(insertClip(p, ctx, "b", "t2", "end").project, "i100").start).toBe(100);
    ok(r.project);
  });

  it("audio track: the clip's game sound at speed 1", () => {
    const r = insertClip(main3(), ctx, "c", "t3", 10);
    const it = get(r.project, "i100") as AudioItem;
    expect(it).toEqual(audio("i100", "t3", 10, 90, "c", 5));
    ok(r.project);
  });

  it("a clip near the VOD end still fits its window", () => {
    const r = insertClip(main3(), ctx, "e", "t1", "end");
    expect(get(r.project, "i100")).toMatchObject({ srcIn: 295, dur: 90 });
    ok(r.project);
  });

  it("no change for an unknown clip, a locked, text or missing track, or a broken position", () => {
    const p = main3([], lock(["t2"]));
    for (const r of [
      insertClip(p, ctx, "zzz", "t1", "end"),
      insertClip(p, ctx, "constructor", "t1", "end"),
      insertClip(p, ctx, "a", "t2", 0),
      insertClip(p, ctx, "a", "t5", 0),
      insertClip(p, ctx, "a", "t99", 0),
      insertClip(p, ctx, "a", "t1", Number.NaN),
    ]) {
      expect(r.project).toBe(p);
      expect(r.id).toBeNull();
    }
  });
});

describe("moveItems: main track reorder", () => {
  it("drag right: the item lands at the nearest boundary of the others", () => {
    const p = main3();
    // Without A: B 0–150, C 150–240 → boundaries 0, 150, 240.
    const r150 = moveItems(p, ctx, ["i1"], 150);
    expect(lane(r150, "t1")).toEqual([
      ["i2", 0, 150],
      ["i1", 150, 300],
      ["i3", 450, 90],
    ]);
    expect(ids(moveItems(p, ctx, ["i1"], 100), "t1")).toEqual(["i2", "i1", "i3"]);
    expect(ids(moveItems(p, ctx, ["i1"], 230), "t1")).toEqual(["i2", "i3", "i1"]);
    ok(r150);
  });

  it("drag left: ties go right; far left → first", () => {
    const p = main3();
    // Without C: A 0–300, B 300–450 → boundaries 0, 300, 450. C's start 450 − 300 = 150 is a tie → 300.
    const r = moveItems(p, ctx, ["i3"], -300);
    expect(lane(r, "t1")).toEqual([
      ["i1", 0, 300],
      ["i3", 300, 90],
      ["i2", 390, 150],
    ]);
    expect(ids(moveItems(p, ctx, ["i3"], -450), "t1")).toEqual(["i3", "i1", "i2"]);
    expect(ids(moveItems(p, ctx, ["i3"], -5000), "t1")).toEqual(["i3", "i1", "i2"]);
    ok(r);
  });

  it("a small drag that keeps the order is no change (same object)", () => {
    const p = main3();
    expect(moveItems(p, ctx, ["i1"], 50)).toBe(p);
    expect(moveItems(p, ctx, ["i2"], -60)).toBe(p);
  });

  it("several main items move as one block, at the block's new start", () => {
    const p = main3();
    // Without A, B: C 0–90 → boundaries 0, 90; block start 0 + 100 → 90.
    const r = moveItems(p, ctx, ["i1", "i2"], 100);
    expect(lane(r, "t1")).toEqual([
      ["i3", 0, 90],
      ["i1", 90, 300],
      ["i2", 390, 150],
    ]);
    // A non-contiguous block (A, C) becomes contiguous: without them, B 0–150; 0 + 300 → 150.
    expect(ids(moveItems(p, ctx, ["i3", "i1"], 300), "t1")).toEqual(["i2", "i1", "i3"]);
    ok(r);
  });
});

describe("moveItems: free tracks", () => {
  const X = () => media("i5", "t2", 0, 60);
  const Y = () => media("i6", "t2", 200, 60, "b", 200);

  it("moves by the delta when the place is free", () => {
    const r = moveItems(proj([X(), Y()]), ctx, ["i5"], 30);
    expect(lane(r, "t2")).toEqual([
      ["i5", 30, 60],
      ["i6", 200, 60],
    ]);
  });

  it("an overlapping drop goes to the nearest free slot", () => {
    // X at 170 would overlap Y (200–260): left slot 140 is 30 away, right slot 260 is 90 away.
    const r = moveItems(proj([X(), Y()]), ctx, ["i5"], 170);
    expect(get(r, "i5").start).toBe(140);
    ok(r);
  });

  it("nearest slot tie goes right", () => {
    // X at 200: left slot 140 and right slot 260 are both 60 away → 260.
    expect(get(moveItems(proj([X(), Y()]), ctx, ["i5"], 200), "i5").start).toBe(260);
  });

  it("start never goes below 0, and never onto another item", () => {
    expect(get(moveItems(proj([Y()]), ctx, ["i6"], -500), "i6").start).toBe(0);
    // Y dragged far left lands right after X (0–60).
    const r = moveItems(proj([X(), Y()]), ctx, ["i6"], -500);
    expect(get(r, "i6").start).toBe(60);
    ok(r);
  });

  it("several free items share one shift (they stay in sync across tracks)", () => {
    const T = text("i7", "t5", 0, 90);
    const Z = text("i8", "t5", 100, 90);
    // T at 50 would overlap Z (100–190): shift 10 (40 away) beats 190 → both move 10.
    const r = moveItems(proj([X(), T, Z]), ctx, ["i5", "i7"], 50);
    expect(get(r, "i5").start).toBe(10);
    expect(get(r, "i7").start).toBe(10);
    expect(get(r, "i8").start).toBe(100);
    ok(r);
  });

  it("main and free items together: the free ones shift, the main ones reorder", () => {
    const T = text("i7", "t5", 0, 90);
    const r = moveItems(main3([T]), ctx, ["i1", "i7"], 150);
    expect(get(r, "i7").start).toBe(150);
    expect(ids(r, "t1")).toEqual(["i2", "i1", "i3"]);
    ok(r);
  });

  it("rounds the delta; 0, NaN, empty or unknown ids → no change", () => {
    const p = proj([X(), Y()]);
    expect(get(moveItems(p, ctx, ["i5"], 10.4), "i5").start).toBe(10);
    expect(moveItems(p, ctx, ["i5"], 0)).toBe(p);
    expect(moveItems(p, ctx, ["i5"], 0.3)).toBe(p);
    expect(moveItems(p, ctx, ["i5"], Number.NaN)).toBe(p);
    expect(moveItems(p, ctx, [], 30)).toBe(p);
    expect(moveItems(p, ctx, ["nope"], 30)).toBe(p);
  });
});

describe("moveItems: across tracks", () => {
  it("free → main inserts at the nearest boundary; later items ripple", () => {
    const X = media("i5", "t2", 0, 60);
    const r = moveItems(main3([X]), ctx, ["i5"], 300, "t1");
    expect(lane(r, "t1")).toEqual([
      ["i1", 0, 300],
      ["i5", 300, 60],
      ["i2", 360, 150],
      ["i3", 510, 90],
    ]);
    expect(lane(r, "t2")).toEqual([]);
    ok(r);
  });

  it("main → free closes the gap on the main track", () => {
    const r = moveItems(main3(), ctx, ["i2"], 0, "t2");
    expect(lane(r, "t1")).toEqual([
      ["i1", 0, 300],
      ["i3", 300, 90],
    ]);
    expect(lane(r, "t2")).toEqual([["i2", 300, 150]]);
    ok(r);
  });

  it("main → occupied free track: nearest free slot there", () => {
    const Y = media("i6", "t2", 200, 60, "b", 200);
    // B (150) wanted at 200 overlaps Y: left start 50 is 150 away, right start 260 is 60 away.
    const r = moveItems(main3([Y]), ctx, ["i2"], -100, "t2");
    expect(get(r, "i2")).toMatchObject({ trackId: "t2", start: 260 });
    ok(r);
  });

  it("audio and text items move between tracks of their own kind", () => {
    const S = audio("i5", "t3", 0, 60);
    const T = text("i6", "t5", 0, 60);
    const p = proj([S, T]);
    expect(get(moveItems(p, ctx, ["i5"], 10, "t4"), "i5")).toMatchObject({ trackId: "t4", start: 10 });
    expect(get(moveItems(p, ctx, ["i6"], 0, "t6"), "i6")).toMatchObject({ trackId: "t6", start: 0 });
  });

  it("no change onto a track of another kind, a locked or a missing track", () => {
    const p = main3([media("i5", "t2", 0, 60), audio("i6", "t3", 0, 60)], lock(["t4"]));
    expect(moveItems(p, ctx, ["i5"], 0, "t3")).toBe(p);
    expect(moveItems(p, ctx, ["i5"], 0, "t5")).toBe(p);
    expect(moveItems(p, ctx, ["i6"], 0, "t4")).toBe(p);
    expect(moveItems(p, ctx, ["i6"], 0, "t99")).toBe(p);
  });

  it("several items ignore the target track", () => {
    const p = proj([media("i5", "t2", 0, 60), audio("i6", "t3", 0, 60)]);
    const r = moveItems(p, ctx, ["i5", "i6"], 30, "t1");
    expect(get(r, "i5")).toMatchObject({ trackId: "t2", start: 30 });
    expect(get(r, "i6")).toMatchObject({ trackId: "t3", start: 30 });
  });

  it("an item on a locked track (or a locked one in the set) blocks the whole move", () => {
    const p = main3([media("i5", "t2", 0, 60)], lock(["t2"]));
    expect(moveItems(p, ctx, ["i5"], 30)).toBe(p);
    expect(moveItems(p, ctx, ["i1", "i5"], 300)).toBe(p);
    expect(moveItems(p, ctx, ["i5"], 0, "t1")).toBe(p);
    const lockedMain = main3([], lock(["t1"]));
    expect(moveItems(lockedMain, ctx, ["i1"], 300)).toBe(lockedMain);
  });
});

describe("trimLimits", () => {
  it("free track: min length, frame 0, source window", () => {
    const p = proj([media("i5", "t2", 100, 60)]);
    // Start: max 60 − 6 = 54; min = −100 (frame 0; the window allows −300).
    expect(trimLimits(p, ctx, "i5", "start")).toEqual({ min: -100, max: 54 });
    // End: min −54; max = window (120 − 100) × 30 − 60 = 540.
    expect(trimLimits(p, ctx, "i5", "end")).toEqual({ min: -54, max: 540 });
  });

  it("free track: neighbours limit both edges", () => {
    const p = proj([media("i4", "t2", 0, 40), media("i5", "t2", 100, 60), media("i6", "t2", 200, 30)]);
    expect(trimLimits(p, ctx, "i5", "start")).toEqual({ min: -60, max: 54 });
    expect(trimLimits(p, ctx, "i5", "end")).toEqual({ min: -54, max: 40 });
  });

  it("the source window is read at the item's speed", () => {
    // 2×: 60 frames show 4 s (100 … 104). Window 90 … 120.
    const fast = proj([media("i5", "t2", 1000, 60, "a", 100, { speed: 2 })]);
    expect(trimLimits(fast, ctx, "i5", "start")).toEqual({ min: -150, max: 54 });
    expect(trimLimits(fast, ctx, "i5", "end")).toEqual({ min: -54, max: 240 });
    // 0.5×: 60 frames show 1 s.
    const slow = proj([media("i5", "t2", 1000, 60, "a", 100, { speed: 0.5 })]);
    expect(trimLimits(slow, ctx, "i5", "start")).toEqual({ min: -600, max: 54 });
    expect(trimLimits(slow, ctx, "i5", "end")).toEqual({ min: -54, max: 1140 });
  });

  it("a window clamped at VOD second 0", () => {
    const p = proj([media("i5", "t2", 500, 60, "c", 1)]);
    expect(trimLimits(p, ctx, "i5", "start").min).toBe(-30);
  });

  it("main track: no frame-0 or neighbour limit (it ripples), only length and window", () => {
    const p = main3();
    expect(trimLimits(p, ctx, "i2", "start")).toEqual({ min: -300, max: 144 });
    expect(trimLimits(p, ctx, "i2", "end")).toEqual({ min: -144, max: 300 });
    expect(trimLimits(p, ctx, "i1", "start")).toEqual({ min: -300, max: 294 });
  });

  it("text has no source window", () => {
    const p = proj([text("i5", "t5", 100, 90)]);
    expect(trimLimits(p, ctx, "i5", "start")).toEqual({ min: -100, max: 84 });
    expect(trimLimits(p, ctx, "i5", "end")).toEqual({ min: -84, max: Infinity });
  });

  it("locked or unknown → {0, 0}", () => {
    const p = main3([], lock(["t1"]));
    expect(trimLimits(p, ctx, "i2", "start")).toEqual({ min: 0, max: 0 });
    expect(trimLimits(p, ctx, "nope", "end")).toEqual({ min: 0, max: 0 });
  });

  it("an item whose clip is unknown may only shrink", () => {
    const p = proj([media("i5", "t2", 100, 60, "zzz", 100)]);
    expect(trimLimits(p, ctx, "i5", "start")).toEqual({ min: 0, max: 54 });
    expect(trimLimits(p, ctx, "i5", "end")).toEqual({ min: -54, max: 0 });
  });
});

describe("trimItem", () => {
  it("main start trim: srcIn and dur change, the item stays packed, later items ripple", () => {
    const r = trimItem(main3(), ctx, "i2", "start", 30);
    expect(get(r, "i2")).toMatchObject({ start: 300, dur: 120, srcIn: 201 });
    expect(get(r, "i3").start).toBe(420);
    const back = trimItem(main3(), ctx, "i2", "start", -60);
    expect(get(back, "i2")).toMatchObject({ start: 300, dur: 210, srcIn: 198 });
    expect(get(back, "i3").start).toBe(510);
    ok(r);
    ok(back);
  });

  it("main end trim ripples later items", () => {
    const r = trimItem(main3(), ctx, "i2", "end", -50);
    expect(get(r, "i2").dur).toBe(100);
    expect(get(r, "i3").start).toBe(400);
    ok(r);
  });

  it("clamps to the window at both ends and to the minimum length", () => {
    const longer = trimItem(main3(), ctx, "i2", "end", 1000);
    expect(get(longer, "i2").dur).toBe(450);
    expect(get(longer, "i3").start).toBe(750);
    const earlier = trimItem(main3(), ctx, "i2", "start", -1000);
    expect(get(earlier, "i2")).toMatchObject({ srcIn: 190, dur: 450 });
    const shortest = trimItem(main3(), ctx, "i2", "start", 1000);
    expect(get(shortest, "i2")).toMatchObject({ dur: 6, srcIn: 204.8 });
    for (const p of [longer, earlier, shortest]) ok(p);
  });

  it("free start trim moves start and srcIn together", () => {
    const r = trimItem(proj([media("i5", "t2", 100, 60)]), ctx, "i5", "start", 10);
    expect(get(r, "i5")).toMatchObject({ start: 110, dur: 50, srcIn: 100.333333 });
  });

  it("speed ≠ 1: source moves at the item's speed and stays in the window", () => {
    const fast = proj([media("i5", "t2", 1000, 60, "a", 100, { speed: 2 })]);
    expect(get(trimItem(fast, ctx, "i5", "start", 30), "i5")).toMatchObject({ start: 1030, dur: 30, srcIn: 102 });
    const toEnd = trimItem(fast, ctx, "i5", "end", 1000);
    expect(get(toEnd, "i5").dur).toBe(300);
    ok(toEnd);
    const slow = proj([media("i5", "t2", 1000, 60, "a", 100, { speed: 0.5 })]);
    const toStart = trimItem(slow, ctx, "i5", "start", -1000);
    expect(get(toStart, "i5")).toMatchObject({ start: 400, dur: 660, srcIn: 90 });
    ok(toStart);
  });

  it("text trims freely up to its neighbours", () => {
    const p = proj([text("i5", "t5", 100, 90), text("i6", "t5", 300, 90)]);
    expect(get(trimItem(p, ctx, "i5", "end", 500), "i5").dur).toBe(200);
    expect(get(trimItem(p, ctx, "i6", "start", -500), "i6")).toMatchObject({ start: 190, dur: 200 });
  });

  it("0, NaN, locked or unknown → same object", () => {
    const p = main3([], lock(["t2"]));
    expect(trimItem(p, ctx, "i2", "end", 0)).toBe(p);
    expect(trimItem(p, ctx, "i2", "end", Number.NaN)).toBe(p);
    expect(trimItem(p, ctx, "nope", "end", 30)).toBe(p);
    const locked = proj([media("i5", "t2", 100, 60)], lock(["t2"]));
    expect(trimItem(locked, ctx, "i5", "end", 30)).toBe(locked);
  });
});

describe("splitItems", () => {
  it("left keeps the id, right gets a new one with srcIn advanced", () => {
    const r = splitItems(main3(), ["i1"], 120);
    expect(r.newIds).toEqual(["i100"]);
    expect(r.project.nextId).toBe(101);
    expect(get(r.project, "i1")).toEqual(media("i1", "t1", 0, 120, "a", 100));
    expect(get(r.project, "i100")).toEqual(media("i100", "t1", 120, 180, "a", 104));
    expect(get(r.project, "i2").start).toBe(300);
    ok(r.project);
  });

  it("null ids = every item under the frame on unlocked tracks", () => {
    const p = main3([media("i5", "t2", 0, 200), text("i6", "t5", 60, 100), text("i7", "t6", 0, 120)], lock(["t6"]));
    const r = splitItems(p, null, 120);
    expect(r.newIds).toEqual(["i100", "i101", "i102"]);
    expect(get(r.project, "i101")).toMatchObject({ trackId: "t2", start: 120, dur: 80, srcIn: 104 });
    expect(get(r.project, "i102")).toMatchObject({ kind: "text", trackId: "t5", start: 120, dur: 40, text: "Hi" });
    expect(get(r.project, "i7").dur).toBe(120);
    ok(r.project);
  });

  it("needs MIN_ITEM_FRAMES on both sides (exactly 6 is enough)", () => {
    const p = main3();
    expect(splitItems(p, ["i1"], 6).newIds).toHaveLength(1);
    expect(splitItems(p, ["i1"], 5).project).toBe(p);
    expect(splitItems(p, ["i1"], 294).newIds).toHaveLength(1);
    expect(splitItems(p, ["i1"], 295).project).toBe(p);
  });

  it("at an edge or outside the item → no change", () => {
    const p = main3();
    expect(splitItems(p, ["i1"], 0).project).toBe(p);
    expect(splitItems(p, null, 300).project).toBe(p);
    expect(splitItems(p, ["i2"], 100).project).toBe(p);
    expect(splitItems(p, null, 10000).project).toBe(p);
    expect(splitItems(p, null, Number.NaN).project).toBe(p);
  });

  it("explicit ids: only those; a locked one is skipped", () => {
    const p = main3([media("i5", "t2", 0, 200)], lock(["t2"]));
    const r = splitItems(p, ["i5", "i1"], 120);
    expect(r.newIds).toEqual(["i100"]);
    expect(get(r.project, "i100")).toMatchObject({ trackId: "t1" });
    expect(get(r.project, "i5").dur).toBe(200);
  });

  it("speed ≠ 1 advances srcIn at that speed", () => {
    const p = proj([media("i5", "t2", 30, 120, "a", 100, { speed: 2 })]);
    const r = splitItems(p, null, 90);
    expect(get(r.project, "i100")).toMatchObject({ start: 90, dur: 60, srcIn: 104, speed: 2 });
    ok(r.project);
  });
});

describe("deleteItems", () => {
  it("main track ripples", () => {
    const r = deleteItems(main3(), ["i2"]);
    expect(lane(r, "t1")).toEqual([
      ["i1", 0, 300],
      ["i3", 300, 90],
    ]);
    expect(lane(deleteItems(main3(), ["i1", "i3"]), "t1")).toEqual([["i2", 0, 150]]);
    ok(r);
  });

  it("free track keeps the gap unless closeGap", () => {
    const W = media("i4", "t2", 0, 40);
    const Y = media("i5", "t2", 100, 60);
    const X = media("i6", "t2", 200, 60);
    const S = audio("i7", "t3", 200, 60);
    const p = proj([W, Y, X, S]);
    expect(lane(deleteItems(p, ["i5"]), "t2")).toEqual([
      ["i4", 0, 40],
      ["i6", 200, 60],
    ]);
    const closed = deleteItems(p, ["i5"], true);
    expect(lane(closed, "t2")).toEqual([
      ["i4", 0, 40],
      ["i6", 140, 60],
    ]);
    expect(get(closed, "i7").start).toBe(200);
    expect(lane(deleteItems(p, ["i4", "i5"], true), "t2")).toEqual([["i6", 100, 60]]);
    ok(closed);
  });

  it("items on locked tracks stay; nothing deletable → same object", () => {
    const p = main3([media("i5", "t2", 0, 60)], lock(["t2"]));
    const r = deleteItems(p, ["i1", "i5"]);
    expect(itemById(r, "i1")).toBeUndefined();
    expect(itemById(r, "i5")).toBeDefined();
    expect(deleteItems(p, ["i5"])).toBe(p);
    expect(deleteItems(p, ["nope"])).toBe(p);
    expect(deleteItems(p, [])).toBe(p);
  });
});

describe("duplicateItems", () => {
  it("main track: the copy goes right after the original, later items ripple", () => {
    const r = duplicateItems(main3(), ctx, ["i1"]);
    expect(r.newIds).toEqual(["i100"]);
    expect(lane(r.project, "t1")).toEqual([
      ["i1", 0, 300],
      ["i100", 300, 300],
      ["i2", 600, 150],
      ["i3", 750, 90],
    ]);
    expect(ids(duplicateItems(main3(), ctx, ["i2", "i1"]).project, "t1")).toEqual(["i1", "i100", "i2", "i101", "i3"]);
    ok(r.project);
  });

  it("free track: first free slot at or after the original's end", () => {
    const X = media("i5", "t2", 0, 60);
    const roomy = duplicateItems(proj([X, media("i6", "t2", 200, 60, "b", 200)]), ctx, ["i5"]);
    expect(get(roomy.project, "i100").start).toBe(60);
    const tight = duplicateItems(proj([X, media("i6", "t2", 100, 60, "b", 200)]), ctx, ["i5"]);
    expect(get(tight.project, "i100").start).toBe(160);
    ok(tight.project);
  });

  it("new ids follow the originals' time order; locked items are skipped", () => {
    const p = proj([media("i5", "t2", 0, 60), media("i6", "t2", 100, 60), text("i7", "t6", 0, 60)], lock(["t6"]));
    const r = duplicateItems(p, ctx, ["i6", "i5", "i7"]);
    expect(r.newIds).toEqual(["i100", "i101"]);
    expect(get(r.project, "i100")).toMatchObject({ start: 160 });
    expect(get(r.project, "i101")).toMatchObject({ start: 220 });
    ok(r.project);
    expect(duplicateItems(p, ctx, ["i7"]).project).toBe(p);
  });
});

describe("pasteItems", () => {
  const X = () => media("i5", "t2", 100, 60);
  const T = () => text("i6", "t5", 130, 60);

  it("keeps relative offsets with the earliest at the frame; new ids", () => {
    const r = pasteItems(proj([]), ctx, [X(), T()], 500);
    expect(r.newIds).toEqual(["i100", "i101"]);
    expect(get(r.project, "i100")).toMatchObject({ trackId: "t2", start: 500, clipId: "a" });
    expect(get(r.project, "i101")).toMatchObject({ trackId: "t5", start: 530, text: "Hi" });
    expect(r.project.nextId).toBe(102);
    ok(r.project);
  });

  it("a collision moves the whole paste to the nearest place that fits", () => {
    const Y = media("i7", "t2", 200, 60, "b", 200);
    // X wanted at 190 overlaps Y (200–260): shift −50 beats +70; T keeps its offset.
    const r = pasteItems(proj([Y]), ctx, [X(), T()], 190);
    expect(get(r.project, "i100").start).toBe(140);
    expect(get(r.project, "i101").start).toBe(170);
    ok(r.project);
  });

  it("track fallback: own track → preferTrackId → first unlocked track of the kind", () => {
    const gone = { ...X(), trackId: "t99" };
    expect(get(pasteItems(proj([]), ctx, [gone], 0, "t2").project, "i100").trackId).toBe("t2");
    // Own track locked, preferred track of another kind → the first unlocked media track (MEDIA 1, main).
    const own = pasteItems(main3([], lock(["t2"])), ctx, [X()], 300, "t5");
    expect(get(own.project, "i100").trackId).toBe("t1");
    expect(ids(own.project, "t1")).toEqual(["i1", "i100", "i2", "i3"]);
    ok(own.project);
    // No unlocked media track at all → skipped → no change.
    const none = main3([], lock(["t1", "t2"]));
    expect(pasteItems(none, ctx, [X()], 0).project).toBe(none);
  });

  it("main-track items paste as a block at the nearest boundary", () => {
    const r = pasteItems(main3(), ctx, [A(), B()], 300);
    expect(ids(r.project, "t1")).toEqual(["i1", "i100", "i101", "i2", "i3"]);
    ok(r.project);
  });

  it("items that land on one track overlapping each other are separated", () => {
    const m1 = media("i8", "t98", 0, 60);
    const m2 = media("i9", "t99", 0, 60, "b", 200);
    const r = pasteItems(proj([]), ctx, [m1, m2], 500, "t2");
    expect(lane(r.project, "t2")).toEqual([
      ["i100", 500, 60],
      ["i101", 560, 60],
    ]);
    ok(r.project);
  });

  it("clips not in this scan are skipped; stale spans are fitted into the window", () => {
    const stale = media("i5", "t2", 0, 900, "a", 80, { speed: 1 });
    const r = pasteItems(proj([]), ctx, [stale, media("i6", "t2", 0, 60, "zzz", 100)], 0);
    expect(r.newIds).toEqual(["i100"]);
    expect(get(r.project, "i100")).toMatchObject({ srcIn: 90, dur: 900 });
    ok(r.project);
    const p = proj([]);
    expect(pasteItems(p, ctx, [media("i6", "t2", 0, 60, "zzz", 100)], 0).project).toBe(p);
    expect(pasteItems(p, ctx, [], 0).project).toBe(p);
    expect(pasteItems(p, ctx, [X()], Number.NaN).project).toBe(p);
  });
});

describe("setSpeed", () => {
  it("main track: dur = round(srcLen × fps / speed), later items ripple", () => {
    const fast = setSpeed(main3(), ctx, "i2", 2);
    expect(get(fast, "i2")).toMatchObject({ speed: 2, dur: 75, srcIn: 200 });
    expect(get(fast, "i3").start).toBe(375);
    expect(get(setSpeed(main3(), ctx, "i2", 0.5), "i2").dur).toBe(300);
    const slowest = setSpeed(main3(), ctx, "i2", 0.25);
    expect(get(slowest, "i2").dur).toBe(600);
    expect(get(slowest, "i3").start).toBe(900);
    ok(fast);
    ok(slowest);
  });

  it("clamps to 0.25 … 4 and rounds to 0.05", () => {
    expect(get(setSpeed(main3(), ctx, "i2", 10), "i2")).toMatchObject({ speed: 4, dur: 38 });
    expect(get(setSpeed(main3(), ctx, "i2", 0.01), "i2")).toMatchObject({ speed: 0.25 });
    expect(get(setSpeed(main3(), ctx, "i2", 1.234), "i2")).toMatchObject({ speed: 1.25, dur: 120 });
  });

  it("stays inside the source window when rounding would pass its end", () => {
    // 150 frames from 115 s end exactly at the window's 120 s; at 4× round(37.5) = 38 would pass it.
    const p = proj([media("i5", "t2", 0, 150, "a", 115)]);
    const r = setSpeed(p, ctx, "i5", 4);
    expect(get(r, "i5").dur).toBe(37);
    ok(r);
  });

  it("free track: later items are pushed right just enough", () => {
    const p = proj([media("i5", "t2", 0, 60), media("i6", "t2", 70, 60), media("i7", "t2", 140, 60), media("i8", "t2", 300, 60)]);
    const slow = setSpeed(p, ctx, "i5", 0.5);
    expect(lane(slow, "t2")).toEqual([
      ["i5", 0, 120],
      ["i6", 120, 60],
      ["i7", 180, 60],
      ["i8", 300, 60],
    ]);
    ok(slow);
    const fast = setSpeed(p, ctx, "i5", 2);
    expect(lane(fast, "t2").map(([, s]) => s)).toEqual([0, 70, 140, 300]);
    expect(get(fast, "i5").dur).toBe(30);
  });

  it("a very short item never goes below MIN_ITEM_FRAMES", () => {
    const p = proj([media("i5", "t2", 0, 6, "a", 100, { speed: 0.25 })]);
    expect(get(setSpeed(p, ctx, "i5", 4), "i5")).toMatchObject({ speed: 4, dur: 6 });
  });

  it("no change: audio, text, locked, unknown clip, same speed after rounding, NaN", () => {
    const p = main3([audio("i5", "t3", 0, 60), text("i6", "t5", 0, 60), media("i7", "t2", 0, 60, "zzz", 100)], lock(["t4"]));
    expect(setSpeed(p, ctx, "i5", 2)).toBe(p);
    expect(setSpeed(p, ctx, "i6", 2)).toBe(p);
    expect(setSpeed(p, ctx, "i7", 2)).toBe(p);
    expect(setSpeed(p, ctx, "i1", 1.01)).toBe(p);
    expect(setSpeed(p, ctx, "i1", Number.NaN)).toBe(p);
    const locked = main3([], lock(["t1"]));
    expect(setSpeed(locked, ctx, "i1", 2)).toBe(locked);
  });
});

describe("setItemProps", () => {
  it("media / audio: volume clamped to 0 … 2, muted", () => {
    const p = main3([audio("i5", "t3", 0, 60)]);
    expect((get(setItemProps(p, "i1", { volume: 1.5 }), "i1") as MediaItem).volume).toBe(1.5);
    expect((get(setItemProps(p, "i1", { volume: 5 }), "i1") as MediaItem).volume).toBe(2);
    expect((get(setItemProps(p, "i5", { volume: -1 }), "i5") as AudioItem).volume).toBe(0);
    expect((get(setItemProps(p, "i5", { muted: true }), "i5") as AudioItem).muted).toBe(true);
  });

  it("text: words (max 500), style merge, position 0 … 1", () => {
    const p = proj([text("i5", "t5", 0, 90)]);
    const words = setItemProps(p, "i5", { text: "مرحبا بكم" });
    expect((get(words, "i5") as TextItem).text).toBe("مرحبا بكم");
    expect((get(setItemProps(p, "i5", { text: "y".repeat(600) }), "i5") as TextItem).text).toHaveLength(500);
    const styled = get(setItemProps(p, "i5", { style: { size: 1, color: "#abcdef", weight: 700 } }), "i5") as TextItem;
    expect(styled.style).toEqual({ ...DEFAULT_TEXT_STYLE, size: 8, color: "#ABCDEF", weight: 700 });
    expect(get(setItemProps(p, "i5", { x: 2, y: -3 }), "i5")).toMatchObject({ x: 1, y: 0 });
  });

  it("ignores keys of another kind, unknown keys and wrong types (same object)", () => {
    const p = main3([text("i5", "t5", 0, 90)]);
    expect(setItemProps(p, "i1", { text: "x", x: 0.2 })).toBe(p);
    expect(setItemProps(p, "i5", { volume: 0.5, muted: true })).toBe(p);
    expect(setItemProps(p, "i5", { foo: 1 } as never)).toBe(p);
    expect(setItemProps(p, "i1", { volume: Number.NaN, muted: "yes" as never })).toBe(p);
    expect(setItemProps(p, "i1", { volume: 1 })).toBe(p);
    expect(setItemProps(p, "i5", { style: { color: "blue" } })).toBe(p);
    expect(setItemProps(p, "nope", { volume: 0.5 })).toBe(p);
    expect(setItemProps(p, "i1", null as never)).toBe(p);
  });

  it("locked track → no change", () => {
    const p = main3([], lock(["t1"]));
    expect(setItemProps(p, "i1", { volume: 0.5 })).toBe(p);
  });
});

describe("detachSound", () => {
  it("mutes the media item and adds its sound on AUDIO 1 with the same span", () => {
    const p = main3([], stdTracks());
    const loud = setItemProps(p, "i1", { volume: 1.5 });
    const r = detachSound(loud, ctx, "i1");
    expect(r.newId).toBe("i100");
    expect((get(r.project, "i1") as MediaItem).muted).toBe(true);
    expect(get(r.project, "i100")).toEqual(audio("i100", "t3", 0, 300, "a", 100, { volume: 1.5 }));
    expect(r.project.nextId).toBe(101);
    ok(r.project);
  });

  it("a muted item has no sound to detach: detaching twice gives one sound, not two (LOGIC-4)", () => {
    const p = main3([], stdTracks());
    const once = detachSound(p, ctx, "i2");
    expect(once.newId).toBe("i100");
    const twice = detachSound(once.project, ctx, "i2");
    expect(twice).toEqual({ project: once.project, newId: null });
    expect(once.project.items.filter((it) => it.kind === "audio")).toHaveLength(1);
    const muted = setItemProps(p, "i2", { muted: true });
    expect(detachSound(muted, ctx, "i2")).toEqual({ project: muted, newId: null });
  });

  it("first unlocked audio track where the span is free, else a new audio track", () => {
    const busy = main3([audio("i5", "t3", 100, 60)]);
    expect(get(detachSound(busy, ctx, "i1").project, "i100").trackId).toBe("t4");
    const full = main3([audio("i5", "t3", 100, 60)], lock(["t4"]));
    const r = detachSound(full, ctx, "i1");
    const added = r.project.tracks.find((t) => t.id === "t100");
    expect(added).toEqual(track("t100", "audio", 3));
    expect(r.project.tracks.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t100", "t5", "t6"]);
    expect(r.newId).toBe("i101");
    expect(get(r.project, "i101")).toMatchObject({ trackId: "t100", start: 0, dur: 300 });
    expect(r.project.nextId).toBe(102);
    ok(r.project);
  });

  it("a slowed clip's sound (speed 1) is cut to the source window", () => {
    // 0.5×: 600 frames show 10 s (110 … 120); at 1× the window has only 300 frames left.
    const p = proj([media("i5", "t2", 0, 600, "a", 110, { speed: 0.5 })]);
    const r = detachSound(p, ctx, "i5");
    expect(get(r.project, "i100")).toMatchObject({ speed: 1, dur: 300, srcIn: 110 });
    ok(r.project);
  });

  it("no change: audio / text item, locked track, unknown clip", () => {
    const p = main3([audio("i5", "t3", 0, 60), text("i6", "t5", 0, 60), media("i7", "t2", 0, 60, "zzz", 100)]);
    for (const id of ["i5", "i6", "i7", "nope"]) expect(detachSound(p, ctx, id).project).toBe(p);
    const locked = main3([], lock(["t1"]));
    expect(detachSound(locked, ctx, "i1")).toEqual({ project: locked, newId: null });
  });
});

describe("addText", () => {
  it("3 s on TEXT 1 at the frame, centred at x 0.5, y 0.25, default style", () => {
    const p = proj([]);
    const r = addText(p, 100, "GG");
    expect(r.id).toBe("i100");
    const it = get(r.project, "i100") as TextItem;
    expect(it).toEqual(text("i100", "t5", 100, 90, { text: "GG" }));
    expect(it.style).not.toBe(DEFAULT_TEXT_STYLE);
    ok(r.project);
  });

  it("goes to the next text track when TEXT 1 is taken or locked, else a new track", () => {
    const busy = proj([text("i5", "t5", 150, 90)]);
    expect(get(addText(busy, 100, "a").project, "i100").trackId).toBe("t6");
    expect(get(addText(proj([], lock(["t5"])), 100, "a").project, "i100").trackId).toBe("t6");
    const full = proj([text("i5", "t5", 150, 90), text("i6", "t6", 0, 120)]);
    const r = addText(full, 100, "a");
    expect(r.project.tracks[r.project.tracks.length - 1]).toEqual(track("t100", "text", 3));
    expect(r.id).toBe("i101");
    expect(get(r.project, "i101").trackId).toBe("t100");
    ok(r.project);
  });

  it("clamps the frame, the words and the style", () => {
    const r = addText(proj([]), -50, "z".repeat(700), { ...DEFAULT_TEXT_STYLE, size: 1000, color: "#ffffff" });
    const it = get(r.project, "i100") as TextItem;
    expect(it.start).toBe(0);
    expect(it.text).toHaveLength(500);
    expect(it.style).toMatchObject({ size: 400, color: "#FFFFFF" });
  });
});

describe("tracks", () => {
  it("addTrack: next number of its kind, at the end of its group", () => {
    const p = proj([]);
    const m = addTrack(p, "media");
    expect(m.id).toBe("t100");
    expect(m.project.nextId).toBe(101);
    expect(m.project.tracks.map((t) => `${t.kind}${t.n}`)).toEqual(["media1", "media2", "media3", "audio1", "audio2", "text1", "text2"]);
    expect(addTrack(p, "audio").project.tracks.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t100", "t5", "t6"]);
    expect(addTrack(p, "text").project.tracks.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t100"]);
    const gap = proj([], [track("t1", "media", 1, { main: true }), track("t2", "media", 5)]);
    expect(trackById(addTrack(gap, "media").project, "t100")?.n).toBe(6);
    const v = vod1Project().project;
    expect(addTrack(v, "media").project.tracks.map((t) => t.id)).toEqual(["t1", "t14", "t2", "t3"]);
  });

  it("removeTrack: only empty, unlocked, non-main and not the last of its kind", () => {
    const p = main3([audio("i5", "t3", 0, 60)], lock(["t6"]));
    expect(removeTrack(p, "t2").tracks.map((t) => t.id)).toEqual(["t1", "t3", "t4", "t5", "t6"]);
    expect(removeTrack(p, "t1")).toBe(p);
    expect(removeTrack(p, "t3")).toBe(p);
    expect(removeTrack(p, "t6")).toBe(p);
    expect(removeTrack(p, "t99")).toBe(p);
    const v = vod1Project().project;
    expect(removeTrack(v, "t2")).toBe(v);
    expect(removeTrack(v, "t3")).toBe(v);
  });

  it("setTrackFlag hides / locks; same value → same object", () => {
    const p = proj([]);
    const hidden = setTrackFlag(p, "t2", "hidden", true);
    expect(trackById(hidden, "t2")).toMatchObject({ hidden: true, locked: false });
    expect(trackById(setTrackFlag(p, "t2", "locked", true), "t2")).toMatchObject({ hidden: false, locked: true });
    expect(setTrackFlag(p, "t2", "hidden", false)).toBe(p);
    expect(setTrackFlag(p, "t99", "hidden", true)).toBe(p);
  });

  it("setAspect switches 16:9 ↔ 9:16; same or unknown → same object", () => {
    const p = proj([]);
    expect(setAspect(p, "9x16").aspect).toBe("9x16");
    expect(setAspect(p, "16x9")).toBe(p);
    expect(setAspect(p, "4x3" as never)).toBe(p);
  });
});

describe("immutability and invariants", () => {
  it("operations never mutate their input", () => {
    const p = main3([media("i5", "t2", 0, 60), text("i6", "t5", 0, 90), audio("i7", "t3", 0, 60)]);
    const before = JSON.stringify(p);
    moveItems(p, ctx, ["i1", "i5"], 200);
    trimItem(p, ctx, "i2", "start", 30);
    splitItems(p, null, 30);
    deleteItems(p, ["i2", "i5"], true);
    duplicateItems(p, ctx, ["i1", "i6"]);
    pasteItems(p, ctx, [get(p, "i5")], 10);
    setSpeed(p, ctx, "i1", 2);
    setItemProps(p, "i6", { style: { size: 20 } });
    detachSound(p, ctx, "i1");
    addText(p, 0, "x");
    addTrack(p, "audio");
    expect(JSON.stringify(p)).toBe(before);
  });

  it.each([1, 7, 99, 12345])("a long seeded run of mixed operations on VOD #1 keeps every rule (seed %i)", (seed) => {
    const { project, ctx: vctx } = vod1Project();
    let p = addTrack(addTrack(project, "media").project, "audio").project;
    // mulberry32: a small deterministic PRNG with good low bits.
    let a = seed;
    const rnd = (n: number) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const clipIds = Object.keys(vctx.sources);
    const anyItem = () => (p.items.length ? p.items[rnd(p.items.length)].id : "none");
    const anyTrack = () => p.tracks[rnd(p.tracks.length)].id;
    let clipboard: Item[] = [];
    let changes = 0;
    for (let step = 0; step < 500; step++) {
      const total = Math.max(1, projectFrames(p));
      const before = p;
      switch (rnd(14)) {
        case 0:
          p = insertClip(p, vctx, clipIds[rnd(clipIds.length)], anyTrack(), rnd(2) ? "end" : rnd(total)).project;
          break;
        case 1:
          p = moveItems(p, vctx, [anyItem()], rnd(600) - 300, rnd(2) ? anyTrack() : undefined);
          break;
        case 2:
          p = moveItems(p, vctx, [anyItem(), anyItem(), anyItem()], rnd(900) - 450);
          break;
        case 3:
          p = trimItem(p, vctx, anyItem(), rnd(2) ? "start" : "end", rnd(2000) - 1000);
          break;
        case 4:
          p = splitItems(p, rnd(2) ? null : [anyItem()], rnd(total)).project;
          break;
        case 5:
          p = deleteItems(p, [anyItem()], rnd(2) === 1);
          break;
        case 6:
          p = duplicateItems(p, vctx, [anyItem(), anyItem()]).project;
          break;
        case 7:
          clipboard = p.items.filter(() => rnd(4) === 0);
          break;
        case 8:
          p = pasteItems(p, vctx, clipboard, rnd(total), anyTrack()).project;
          break;
        case 9:
          p = setSpeed(p, vctx, anyItem(), [0.25, 0.5, 0.75, 1, 1.5, 2, 4][rnd(7)]);
          break;
        case 10:
          p = detachSound(p, vctx, anyItem()).project;
          break;
        case 11:
          p = addText(p, rnd(total), "GG").project;
          break;
        case 12:
          p = setTrackFlag(p, anyTrack(), "locked", rnd(3) === 0);
          break;
        default:
          p = removeTrack(p, anyTrack());
      }
      if (p !== before) changes++;
      expect(problems(p, vctx), `step ${step}`).toEqual([]);
      // Keep the project small enough for a fast test.
      if (p.items.length > 120) p = deleteItems(p, p.items.filter((_, i) => i % 2 === 0).map((it) => it.id));
    }
    expect(changes).toBeGreaterThan(200);
  });
});

describe("T2 review regressions", () => {
  it("speed and back gives the clip back its length: 100 → 3× → 1× is 100, not 99 (LOGIC-1)", () => {
    let p = proj([media("i1", "t2", 0, 100, "a", 90)]);
    p = setSpeed(p, ctx, "i1", 3);
    expect(get(p, "i1").dur).toBe(33);
    p = setSpeed(p, ctx, "i1", 1);
    expect(get(p, "i1")).toMatchObject({ dur: 100, srcLen: 3.333333 }); // VOD seconds, to the microsecond
  });

  it("1× → 4× → 1× and a slider drag out and back keep every length from 60 to 600 frames (LOGIC-1)", () => {
    const drag: number[] = [];
    for (let k = 21; k <= 80; k++) drag.push(k / 20);
    for (let k = 79; k >= 20; k--) drag.push(k / 20);
    const changed: number[] = [];
    for (let d = 60; d <= 600; d++) {
      let p = proj([media("i1", "t2", 0, d, "a", 90)]); // window 90 … 120: 900 frames at 1×
      p = setSpeed(setSpeed(p, ctx, "i1", 4), ctx, "i1", 1);
      let q = proj([media("i1", "t2", 0, d, "a", 90)]);
      for (const v of drag) q = setSpeed(q, ctx, "i1", v);
      if (get(p, "i1").dur !== d || get(q, "i1").dur !== d) changed.push(d);
      expect(problems(q, ctx)).toEqual([]);
    }
    expect(changed).toEqual([]);
  });

  it("a trim sets the source length from what the clip then shows (LOGIC-1)", () => {
    let p = proj([media("i1", "t2", 0, 90, "a", 100)]);
    p = setSpeed(p, ctx, "i1", 2); // 45 frames of 3 s
    p = trimItem(p, ctx, "i1", "end", -15); // 30 frames at 2× = 2 s
    expect(get(p, "i1")).toMatchObject({ dur: 30, srcLen: 2 });
    p = setSpeed(p, ctx, "i1", 1);
    expect(get(p, "i1").dur).toBe(60);
  });

  it("new sounds and texts go to a visible track, or a new one, never a hidden one (LOGIC-5)", () => {
    const tracks = [track("t1", "media", 1, { main: true }), track("t3", "audio", 1, { hidden: true }), track("t5", "text", 1, { hidden: true })];
    let p = proj([media("i1", "t1", 0, 60)], tracks);
    const d = detachSound(p, ctx, "i1");
    p = d.project;
    const sound = get(p, d.newId as string);
    expect(trackById(p, sound.trackId)).toMatchObject({ kind: "audio", n: 2, hidden: false });
    expect(resolveFrame(p, 10).sounds.map((x) => x.item.id)).toEqual([d.newId]); // the clip stays audible
    const t = addText(p, 0, "GG");
    p = t.project;
    expect(trackById(p, get(p, t.id).trackId)).toMatchObject({ kind: "text", n: 2, hidden: false });
    expect(resolveFrame(p, 0).texts.map((x) => x.id)).toEqual([t.id]); // drawn
    expect(problems(p, ctx)).toEqual([]);
  });

  it("a visible track keeps getting new items while a hidden one is skipped (LOGIC-5)", () => {
    const tracks = [...stdTracks().map((t) => (t.id === "t3" || t.id === "t5" ? { ...t, hidden: true } : t))];
    let p = proj([media("i1", "t1", 0, 60)], tracks);
    const d = detachSound(p, ctx, "i1");
    expect(get(d.project, d.newId as string).trackId).toBe("t4"); // AUDIO 2, visible
    p = addText(d.project, 0, "GG").project;
    expect(p.items.find((it) => it.kind === "text")?.trackId).toBe("t6"); // TEXT 2, visible
    expect(p.tracks).toHaveLength(6);
  });

  it("text copied at 60 fps keeps its seconds when pasted at 30 fps (LOGIC-8)", () => {
    const copied = [text("i9", "t5", 600, 180), text("i10", "t5", 900, 60)]; // 3 s and 1 s, 5 s apart at 60 fps
    const r = pasteItems(proj([]), ctx, copied, 0, undefined, 60);
    expect(r.newIds.map((id) => [get(r.project, id).start, get(r.project, id).dur])).toEqual([
      [0, 90],
      [150, 30],
    ]);
  });

  it("a clip copied at 60 fps keeps its source seconds when pasted at 30 fps (LOGIC-8)", () => {
    const copied = media("i9", "t2", 0, 120, "a", 100, { srcLen: 2 }); // 2 s at 60 fps
    const r = pasteItems(proj([]), ctx, [copied], 30, "t2", 60);
    expect(get(r.project, r.newIds[0])).toMatchObject({ start: 30, dur: 60, srcIn: 100, srcLen: 2 });
    expect(problems(r.project, ctx)).toEqual([]);
  });

  it("a nudge that reaches no new place keeps a split main-track selection in order (LOGIC-11)", () => {
    const p = proj([media("A", "t1", 0, 100, "a", 100), media("B", "t1", 100, 100, "b", 200), media("C", "t1", 200, 60, "c", 5)]);
    for (const delta of [1, -1, 10]) expect(moveItems(p, ctx, ["A", "C"], delta)).toBe(p);
    const far = moveItems(p, ctx, ["A", "C"], 150); // past B's middle: the block goes after B
    expect(lane(far, "t1").map(([id]) => id)).toEqual(["B", "A", "C"]);
  });
});
