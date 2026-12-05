/** Project v3 operations (docs/05 §9.1): keys on edits, setPropAt, K, zoom punch, stills, stickers, effects, crop, colour, PiP, load. */
import { describe, expect, it } from "vitest";
import { validateProject } from "./build";
import { evalProp, keysOf } from "./keys";
import { moveItems, setSpeed, splitItems, trimItem } from "./ops";
import { audio, get, media, proj, problems, stdTracks, testCtx, text, track } from "./testkit";
import { settle } from "./transitions";
import type { EffectItem, Key, MediaItem, Project, StickerItem, StillItem } from "./types";
import {
  addEffect,
  addSticker,
  clearKeys,
  facecamPip,
  freezeFrame,
  normCrop,
  setColor,
  setCrop,
  setEffect,
  setFit9x16,
  setPropAt,
  setSticker,
  setTransform,
  toggleKeysAt,
  zoomPunch,
} from "./visual";

const ctx = testCtx();
const k = (at: number, v: number, e: Key["ease"] = "linear"): Key => ({ at, v, ease: e });
const keyed = (more: Partial<MediaItem> = {}) => proj([media("i1", "t1", 0, 150, "a", 100, { kf: { x: [k(0, 0.2), k(100, 0.8)] }, ...more }), media("i2", "t1", 150, 60, "b", 200)]);

describe("keys follow the content", () => {
  it("a start trim moves keys by −d; an end trim keeps them", () => {
    const p = trimItem(keyed(), ctx, "i1", "start", 30);
    expect(keysOf(get(p, "i1"), "x")).toEqual([k(-30, 0.2), k(70, 0.8)]);
    const q = trimItem(keyed(), ctx, "i1", "end", -90);
    expect(keysOf(get(q, "i1"), "x")).toEqual([k(0, 0.2), k(100, 0.8)]);
    expect(problems(p, ctx)).toEqual([]);
  });

  it("a split gives each part a boundary key with the value at the cut", () => {
    const { project: p, newIds } = splitItems(keyed(), ["i1"], 50);
    expect(keysOf(get(p, "i1"), "x")).toEqual([k(0, 0.2), k(50, 0.5), k(100, 0.8)]);
    expect(keysOf(get(p, newIds[0]), "x")).toEqual([k(-50, 0.2), k(0, 0.5), k(50, 0.8)]);
  });

  it("a speed change scales `at` by old / new", () => {
    const p = setSpeed(keyed(), ctx, "i1", 2);
    expect(get(p, "i1").dur).toBe(75);
    expect(keysOf(get(p, "i1"), "x")).toEqual([k(0, 0.2), k(50, 0.8)]);
    expect(problems(p, ctx)).toEqual([]);
  });
});

describe("setPropAt and K", () => {
  it("no keys: sets the base (tf); with keys: keys the playhead", () => {
    const p = proj([media("i1", "t1", 30, 150)]);
    const a = setPropAt(p, "i1", "scale", 60, 1.5);
    expect(a.keyed).toBe(false);
    expect((get(a.project, "i1") as MediaItem).tf).toEqual({ x: 0.5, y: 0.5, scale: 1.5, rotation: 0, opacity: 1 });
    const b = setPropAt(keyed(), "i1", "x", 40, 0.9);
    expect(b.keyed).toBe(true);
    expect(keysOf(get(b.project, "i1"), "x")).toEqual([k(0, 0.2), k(40, 0.9), k(100, 0.8)]);
    // Back to the identity: the tf goes away.
    expect("tf" in get(setTransform(a.project, "i1", { scale: 1 }), "i1")).toBe(false);
  });

  it("text writes its own fields; locked tracks refuse", () => {
    const p = proj([text("i1", "t5", 0, 90)]);
    const q = setPropAt(p, "i1", "rotation", 10, 45).project;
    expect(get(q, "i1")).toMatchObject({ rotation: 45, x: 0.5 });
    const locked = proj([text("i1", "t5", 0, 90)], [...stdTracks().slice(0, 4), track("t5", "text", 1, { locked: true }), track("t6", "text", 2)]);
    expect(setPropAt(locked, "i1", "x", 0, 0.1).project).toBe(locked);
  });

  it("K keys every prop at the playhead with its value there; K again removes them", () => {
    const p = keyed();
    const q = toggleKeysAt(p, "i1", 50);
    const it = get(q, "i1");
    for (const prop of ["y", "scale", "rotation", "opacity"] as const) expect(keysOf(it, prop)).toEqual([k(50, evalProp(get(p, "i1"), prop, 50))]);
    expect(keysOf(it, "x").map((x) => x.at)).toEqual([0, 50, 100]);
    const r = toggleKeysAt(q, "i1", 50);
    expect(keysOf(get(r, "i1"), "x")).toEqual([k(0, 0.2), k(100, 0.8)]);
    expect("kf" in get(clearKeys(r, "i1", undefined, 50), "i1")).toBe(false);
    // The value at the playhead (0.5) becomes the base: the identity, so no tf is left.
    expect((get(clearKeys(r, "i1", undefined, 50), "i1") as MediaItem).tf).toBeUndefined();
    expect((get(clearKeys(r, "i1", undefined, 25), "i1") as MediaItem).tf?.x).toBeCloseTo(0.35, 12);
  });

  it("zoom punch: 1 → 1.25 at +4 (out) → 1 at +12 (inOut) at 30 fps; refused near the end", () => {
    const p = proj([media("i1", "t1", 0, 150)]);
    const q = zoomPunch(p, "i1", 20);
    expect(keysOf(get(q, "i1"), "scale")).toEqual([k(20, 1, "out"), k(24, 1.25, "inOut"), k(32, 1, "inOut")]);
    expect(zoomPunch(p, "i1", 140)).toBe(p);
    expect(zoomPunch(proj([audio("i1", "t3", 0, 90)]), "i1", 0)).toEqual(proj([audio("i1", "t3", 0, 90)]));
  });
});

describe("freeze frame", () => {
  it("MEDIA 1: split + a 1 s still between the parts + ripple, picture at the playhead", () => {
    const p = proj([media("i1", "t1", 0, 150, "a", 100), media("i2", "t1", 150, 60, "b", 200)]);
    const r = freezeFrame(p, ctx, null, 60);
    const still = get(r.project, r.id!) as StillItem;
    expect(still).toMatchObject({ kind: "still", trackId: "t1", start: 60, dur: 30, clipId: "a", srcAt: 102 });
    const right = r.project.items.find((x) => x.id !== "i1" && x.id !== "i2" && x.id !== r.id)!;
    expect([get(r.project, "i1").dur, right.start, get(r.project, "i2").start]).toEqual([60, 90, 180]);
    expect(problems(settle(r.project, ctx).project, ctx)).toEqual([]);
  });

  it("near the start the still goes before the clip; a free track pushes later items", () => {
    const p = proj([media("i1", "t1", 0, 60), media("i3", "t2", 100, 60, "a", 100), media("i4", "t2", 200, 30, "b", 200)]);
    const r = freezeFrame(p, ctx, "i3", 102);
    expect(get(r.project, r.id!).start).toBe(100);
    expect([get(r.project, "i3").start, get(r.project, "i4").start]).toEqual([130, 230]);
    expect(problems(r.project, ctx)).toEqual([]);
  });
});

describe("stickers, effects, hosts", () => {
  it("a sticker goes on a TEXT track, a kill badge starts at 1; it cannot move to a media track", () => {
    const r = addSticker(proj([]), "killBadge", 30);
    const s = get(r.project, r.id!) as StickerItem;
    expect(s).toMatchObject({ kind: "sticker", trackId: "t5", start: 30, dur: 60, color: "#FFFFFF", counts: [{ at: 0, n: 1 }] });
    expect(moveItems(r.project, ctx, [r.id!], 0, "t2")).toBe(r.project);
    const q = setSticker(r.project, r.id!, { counts: [{ at: 20, n: 3 }, { at: 0, n: 1 }, { at: 20, n: 2 }] });
    expect((get(q, r.id!) as StickerItem).counts).toEqual([{ at: 0, n: 1 }, { at: 20, n: 2 }]);
    // Split: the right part starts with the step in force at the cut.
    const sp = splitItems(q, [r.id!], 70);
    expect((get(sp.project, sp.newIds[0]) as StickerItem).counts).toEqual([{ at: 0, n: 2 }]);
    expect(problems(sp.project, ctx)).toEqual([]);
  });

  it("an effect makes the FX track (last) and keeps its params legal", () => {
    const r = addEffect(proj([]), "shake", 0);
    expect(r.project.tracks[r.project.tracks.length - 1]).toMatchObject({ kind: "fx", n: 1 });
    const e = get(r.project, r.id!) as EffectItem;
    expect(e).toMatchObject({ fx: "shake", amount: 0.5, params: { freq: 8, seed: 1 }, dur: 30 });
    const q = setEffect(r.project, r.id!, { amount: 3, params: { freq: 99, junk: 1 } });
    expect(get(q, r.id!)).toMatchObject({ amount: 1, params: { freq: 30, seed: 1 } });
    expect(setEffect(q, r.id!, { fx: "blur" })).not.toBe(q);
    expect(addEffect(proj([]), "nope", 0).id).toBeNull();
    expect(problems(q, ctx)).toEqual([]);
  });
});

describe("crop, colour, 9:16, facecam", () => {
  it("crop: l + r and t + b at most 0.9; zero removes it", () => {
    const c = normCrop({ l: 0.6, r: 0.6, t: 0.1, b: 0 })!;
    expect([c.l, c.r, c.t, c.b].map((x) => Math.round(x * 1e9) / 1e9)).toEqual([0.45, 0.45, 0.1, 0]);
    const p = setCrop(proj([media("i1", "t1", 0, 90)]), "i1", { l: 0.2 });
    expect((get(p, "i1") as MediaItem).crop).toEqual({ l: 0.2, t: 0, r: 0, b: 0 });
    expect("crop" in get(setCrop(p, "i1", { l: 0 }), "i1")).toBe(false);
  });

  it("colour merges, clamps, and a neutral result is removed; fit9x16 defaults to crop", () => {
    const p = setColor(proj([media("i1", "t1", 0, 90)]), "i1", { look: "warm", exposure: 5 });
    expect((get(p, "i1") as MediaItem).color).toEqual({ look: "warm", strength: 1, exposure: 2, contrast: 1, saturation: 1 });
    expect(setColor(p, "i1", { look: "unknown" })).not.toBe(p);
    expect("color" in get(setColor(p, "i1", null), "i1")).toBe(false);
    const base = proj([]);
    expect(setFit9x16(base, "crop")).toBe(base);
    expect(setFit9x16(base, "blurFit").fit9x16).toBe("blurFit");
  });

  it("facecam PiP: a muted copy on MEDIA 2, top-right at 25 %, cropped, rounded", () => {
    const p = proj([media("i1", "t1", 0, 90)]);
    const r = facecamPip(p, ctx, "i1", { l: 0.7, b: 0.6 });
    const c = get(r.project, r.id!) as MediaItem;
    expect(c).toMatchObject({ trackId: "t2", start: 0, dur: 90, muted: true, crop: { l: 0.7, t: 0, r: 0, b: 0.6 }, radius: 0.12 });
    expect(c.tf).toEqual({ x: 0.86, y: 0.18, scale: 0.25, rotation: 0, opacity: 1 });
    expect(problems(r.project, ctx)).toEqual([]);
  });
});

describe("v3 projects load as saved", () => {
  it("every v3 field round-trips through validateProject; broken fields drop alone", () => {
    let p: Project = proj([media("i1", "t1", 0, 150, "a", 100, { kf: { x: [k(0, 0.2), k(100, 0.8, "bounce")] } })], [...stdTracks(), track("t7", "fx", 1)]);
    p = setCrop(p, "i1", { t: 0.1 });
    p = setColor(p, "i1", { look: "noir", strength: 0.5 });
    p = freezeFrame(p, ctx, "i1", 60).project;
    p = addSticker(p, "arrow", 10).project;
    p = addEffect(p, "glow", 10).project;
    p = setFit9x16(p, "blurFit");
    p = settle(p, ctx).project;
    expect(problems(p, ctx)).toEqual([]);
    const back = validateProject(JSON.parse(JSON.stringify(p)), ctx);
    expect(back).toEqual(p);
    const broken = JSON.parse(JSON.stringify(p));
    broken.items[0].kf = { x: "no", amount: [k(0, 1)] };
    broken.items[0].crop = 7;
    const b = validateProject(broken, ctx) as Project;
    expect("kf" in get(b, "i1")).toBe(false);
    expect("crop" in get(b, "i1")).toBe(false);
    expect((get(b, "i1") as MediaItem).color?.look).toBe("noir");
  });
});
