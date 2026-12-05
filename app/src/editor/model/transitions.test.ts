/** Transitions and edge fades (docs/05 §8.2): window, room, operations and settle. */
import { describe, expect, it } from "vitest";
import { deleteItems, duplicateItems, moveItems, setSpeed, setTrackFlag, splitItems, trimItem } from "./ops";
import { get, media, problems, proj, testCtx, text, trans } from "./testkit";
import {
  EDGE_IN,
  EDGE_OUT,
  addTransition,
  cutAtPointer,
  cutNear,
  cuts,
  edgeFades,
  edgeWindows,
  entityById,
  headRoom,
  mainOrder,
  maxDur,
  post,
  pre,
  removeTransitions,
  setEdgeFade,
  setTransition,
  settle,
  tailRoom,
  transitionAt,
  transitionLimits,
  transitionWindow,
  useOnEveryCut,
} from "./transitions";
import type { MediaItem, Project } from "./types";

const ctx = testCtx();
/**
 * MEDIA 1: i1 = "a" 300 frames from 100 s (window 90 … 120: head 300, tail 300), i2 = "b" 150 frames
 * from 200 s (window 190 … 215: head 300, tail 300), i3 = "c" 90 frames from 5 s (0 … 18: head 150, tail 300).
 */
function three(more: Partial<Project> = {}): Project {
  return proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5)], undefined, 100, more);
}
const ok = (p: Project) => expect(problems(p, ctx)).toEqual([]);
const added = (r: ReturnType<typeof addTransition>) => {
  if (!("id" in r)) throw new Error(`refused: ${r.why}`);
  return r;
};

describe("window and room", () => {
  it("pre = floor(dur / 2), post = the rest; maxDur by the tighter side", () => {
    expect([pre(15), post(15), pre(16), post(16), pre(3), post(3)]).toEqual([7, 8, 8, 8, 1, 2]);
    expect(maxDur(3, 3)).toBe(6);
    expect(maxDur(3, 10)).toBe(6);
    expect(maxDur(10, 3)).toBe(7);
    expect(maxDur(0, 10)).toBe(0);
    expect(maxDur(-1, 10)).toBe(0);
    for (let X = 0; X < 12; X++) {
      for (let Y = 0; Y < 12; Y++) {
        const d = maxDur(X, Y);
        if (d > 0) expect(post(d) <= X && pre(d) <= Y).toBe(true);
        expect(post(d + 1) <= X && pre(d + 1) <= Y).toBe(false);
      }
    }
  });

  it("handles come from the proxy window, at the item's speed", () => {
    const p = three();
    const [i1, i2, i3] = mainOrder(p);
    expect([headRoom(i1, ctx, 30), tailRoom(i1, ctx, 30)]).toEqual([300, 300]);
    expect([headRoom(i2, ctx, 30), tailRoom(i2, ctx, 30)]).toEqual([300, 300]);
    expect([headRoom(i3, ctx, 30), tailRoom(i3, ctx, 30)]).toEqual([150, 300]);
    const fast = setSpeed(p, ctx, "i2", 2);
    const f2 = mainOrder(fast)[1];
    expect(headRoom(f2, ctx, 30)).toBe(150); // 10 s before at 2× = 5 s of timeline
  });

  it("cuts, the cut nearest a frame (any distance, ties earlier), and the cut a drop reaches", () => {
    const p = three({ transitions: [trans("x50", "i2")], nextId: 100 });
    expect(cuts(p).map((c) => [c.a, c.b, c.frame, c.transition?.id ?? null])).toEqual([
      ["i1", "i2", 300, null],
      ["i2", "i3", 450, "x50"],
    ]);
    expect(cutNear(p, 0)).toEqual({ a: "i1", frame: 300 });
    expect(cutNear(p, 375)).toEqual({ a: "i1", frame: 300 });
    expect(cutNear(p, 376)).toEqual({ a: "i2", frame: 450 });
    expect(cutNear(p, 9999)).toEqual({ a: "i2", frame: 450 });
    expect(cutNear(proj([media("i1", "t1", 0, 300)]), 10)).toBeNull();
    // 2 px per frame: the cut at 300 is at 600 px; 24 px of reach.
    expect(cutAtPointer(p, 624, 2)).toEqual({ a: "i1", frame: 300 });
    expect(cutAtPointer(p, 625, 2)).toBeNull();
    expect(cutAtPointer(p, 600, 0)).toBeNull();
  });

  it("a window is centred on its cut; edge fades sit at frame 0 and the end", () => {
    const p = three({ transitions: [trans("x50", "i1", 15)], fadeIn: 15, fadeOut: 30 });
    expect(transitionWindow(p, p.transitions[0])).toEqual({ cut: 300, w0: 293, w1: 308, pre: 7, post: 8 });
    expect(edgeWindows(p)).toEqual({ in: { f0: 0, f1: 15 }, out: { f0: 510, f1: 540 } });
    expect(edgeFades({ ...p, fadeIn: 2 })).toEqual({ in: 0, out: 30 }); // under the minimum: inert
  });
});

describe("addTransition", () => {
  it("adds the kind's default, owned by the outgoing clip, with the next id", () => {
    const p = three();
    const r = added(addTransition(p, ctx, "i1", "fade"));
    expect(r.id).toBe("x100");
    expect(r.project.transitions).toEqual([{ id: "x100", a: "i1", kind: "fade", dur: 15 }]);
    expect(r.project.nextId).toBe(101);
    expect(r.project.items).toBe(p.items); // the timeline never changes length
    ok(r.project);
    const r2 = added(addTransition(r.project, ctx, "i2", "pushL"));
    expect(r2.project.transitions.map((t) => [t.id, t.a, t.dur])).toEqual([
      ["x100", "i1", 15],
      ["x101", "i2", 12],
    ]);
  });

  it("refuses: unknown kind, locked MEDIA 1, the last clip, an item not on MEDIA 1", () => {
    const p = three({ items: [...three().items, media("i4", "t2", 0, 60)] });
    expect(addTransition(p, ctx, "i1", "custom")).toMatchObject({ why: "badKind", project: p });
    expect(addTransition(setTrackFlag(p, "t1", "locked", true), ctx, "i1", "fade")).toMatchObject({ why: "locked" });
    expect(addTransition(p, ctx, "i3", "fade")).toMatchObject({ why: "noCut", project: p });
    expect(addTransition(p, ctx, "i4", "fade")).toMatchObject({ why: "noCut" });
  });

  it("clamps the default to the room and says so; refuses a hand-set length that does not fit", () => {
    // i2 ends at its window's end (215 s): no tail handle → no room for a fade; Flash needs none.
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 210), media("i3", "t1", 450, 90, "c", 5)]);
    expect(addTransition(p, ctx, "i2", "fade")).toMatchObject({ why: "noRoom" });
    expect(added(addTransition(p, ctx, "i2", "flash")).project.transitions[0]).toMatchObject({ kind: "flash", dur: 9 });
    // A 6-frame clip after the cut limits post to 6: at most 12 frames.
    const q = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 6, "b", 200), media("i3", "t1", 306, 90, "c", 5)]);
    expect(transitionLimits(q, ctx, "i1", "fade")).toEqual({ min: 3, max: 12 });
    const r = added(addTransition(q, ctx, "i1", "fade"));
    expect(r.project.transitions[0].dur).toBe(transitionLimits(q, ctx, "i1", "fade").max);
    expect(r.clamped).toEqual({ want: 15, got: r.project.transitions[0].dur });
    expect(addTransition(q, ctx, "i1", "fade", 60)).toMatchObject({ why: "short", fits: r.project.transitions[0].dur });
    ok(r.project);
  });

  it("on a cut that has one: swaps the kind; a hand-set length stays (clamped), else the new default", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade")).project;
    const auto = added(addTransition(p, ctx, "i1", "pushL"));
    expect(auto.id).toBe("x100");
    expect(auto.project.transitions).toEqual([{ id: "x100", a: "i1", kind: "pushL", dur: 12 }]);
    const manual = added(addTransition(p, ctx, "i1", "fade", 40));
    expect(manual.project.transitions[0]).toEqual({ id: "x100", a: "i1", kind: "fade", dur: 40, manual: true });
    const swapped = added(addTransition(manual.project, ctx, "i1", "zoomOut"));
    expect(swapped.project.transitions[0]).toEqual({ id: "x100", a: "i1", kind: "zoomOut", dur: 30, manual: true }); // Zoom out max 1 s
    expect(added(addTransition(p, ctx, "i1", "fade")).project).toBe(p); // same kind: nothing to do
  });
});

describe("setTransition, removeTransitions, useOnEveryCut, setEdgeFade", () => {
  const base = () => added(addTransition(three(), ctx, "i1", "fade")).project;

  it("a length is clamped and marks it hand-set; a kind alone takes the new default unless hand-set", () => {
    const p = base();
    const q = setTransition(p, ctx, "x100", { dur: 999 });
    expect(q.transitions[0]).toEqual({ id: "x100", a: "i1", kind: "fade", dur: 90, manual: true });
    expect(setTransition(q, ctx, "x100", { dur: 1 }).transitions[0].dur).toBe(3);
    expect(setTransition(p, ctx, "x100", { kind: "wipeL" }).transitions[0]).toEqual({ id: "x100", a: "i1", kind: "wipeL", dur: 12 });
    expect(setTransition(p, ctx, "x100", { kind: "nope" })).toBe(p);
    expect(setTransition(p, ctx, "x999", { dur: 20 })).toBe(p);
    expect(setTransition(p, ctx, "x100", { dur: Number.NaN })).toBe(p);
    expect(setTransition(setTrackFlag(p, "t1", "locked", true), ctx, "x100", { dur: 20 }).transitions[0].dur).toBe(15);
  });

  it("removes transitions and edge fades by id", () => {
    const p = setEdgeFade(setEdgeFade(base(), "in", 15), "out", 30);
    const q = removeTransitions(p, ["x100", EDGE_IN]);
    expect(q.transitions).toEqual([]);
    expect([q.fadeIn, q.fadeOut]).toEqual([null, 30]);
    expect(removeTransitions(q, ["x7"])).toBe(q);
    expect(removeTransitions(q, [EDGE_OUT]).fadeOut).toBeNull();
  });

  it("use on every cut copies kind, length and the hand-set mark, keeping ids; no-room cuts are counted", () => {
    const p = setTransition(base(), ctx, "x100", { dur: 21 });
    const r = useOnEveryCut(p, ctx, "x100");
    expect(r.skipped).toBe(0);
    expect(r.project.transitions).toEqual([
      { id: "x100", a: "i1", kind: "fade", dur: 21, manual: true },
      { id: "x101", a: "i2", kind: "fade", dur: 21, manual: true },
    ]);
    ok(r.project);
    expect(useOnEveryCut(r.project, ctx, "x100").project).toBe(r.project);
    // i2 at its window's end: no tail handle, so the second cut is skipped.
    const tight = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 210), media("i3", "t1", 450, 90, "c", 5)]);
    const t2 = added(addTransition(tight, ctx, "i1", "fade")).project;
    expect(useOnEveryCut(t2, ctx, "x100")).toEqual({ project: t2, skipped: 1 });
  });

  it("edge fades: clamped to 0.1 … 3 s, null removes, a locked MEDIA 1 refuses", () => {
    const p = three();
    expect(setEdgeFade(p, "in", 1).fadeIn).toBe(3);
    expect(setEdgeFade(p, "out", 500).fadeOut).toBe(90);
    expect(setEdgeFade(p, "in", 15.4).fadeIn).toBe(15);
    expect(setEdgeFade(setEdgeFade(p, "in", 15), "in", null).fadeIn).toBeNull();
    expect(setEdgeFade(p, "in", null)).toBe(p);
    expect(setEdgeFade(p, "in", Number.NaN)).toBe(p);
    expect(setEdgeFade(setTrackFlag(p, "t1", "locked", true), "in", 15).fadeIn).toBeNull();
  });

  it("entityById: items, transitions and set edge fades", () => {
    const p = setEdgeFade(base(), "in", 15);
    expect(entityById(p, "i1")).toMatchObject({ type: "item" });
    expect(entityById(p, "x100")).toMatchObject({ type: "transition", transition: { id: "x100" } });
    expect(entityById(p, EDGE_IN)).toEqual({ type: "edge", side: "in", frames: 15 });
    expect(entityById(p, EDGE_OUT)).toBeUndefined();
    expect(entityById(p, "x1")).toBeUndefined();
    expect(transitionAt(p, "i1")?.id).toBe("x100");
    expect(transitionAt(p, { a: "i2" })).toBeUndefined();
  });
});

describe("edge fades take priority", () => {
  it("the first cut's transition gets only the body the fade in leaves", () => {
    const p = proj([media("i1", "t1", 0, 40, "a", 100), media("i2", "t1", 40, 150, "b", 200)], undefined, 100, { fadeIn: 30 });
    // a has 40 − 30 = 10 frames for pre: maxDur(tail 300, 10) = 21.
    expect(transitionLimits(p, ctx, "i1", "fade")).toEqual({ min: 3, max: 21 });
    const r = added(addTransition(p, ctx, "i1", "fade", 21));
    ok(r.project);
    // A longer fade in after the fact: settle shortens the transition, then drops it.
    expect(settle({ ...r.project, fadeIn: 36 }, ctx).project.transitions[0].dur).toBe(9);
    const gone = settle({ ...r.project, fadeIn: 40 }, ctx);
    expect(gone.project.transitions).toEqual([]);
    expect(gone.dropped).toEqual([r.id]);
  });

  it("one clip holding both fades: out gets what in leaves", () => {
    const p = proj([media("i1", "t1", 0, 60)], undefined, 100, { fadeIn: 40, fadeOut: 40 });
    expect(edgeFades(p)).toEqual({ in: 40, out: 20 });
    ok(p);
  });
});

describe("settle", () => {
  it("is the same object for a settled project, and twice is once", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade")).project;
    expect(settle(p, ctx)).toEqual({ project: p, dropped: [] });
    const messy = { ...p, transitions: [trans("x7", "i2", 200), trans("x8", "i9"), trans("x9", "i1", 15, "custom"), trans("x10", "i3")], nextId: 100 };
    const once = settle(messy, ctx);
    expect(once.dropped.sort()).toEqual(["x10", "x8", "x9"]);
    expect(once.project.transitions).toEqual([trans("x7", "i2", 90)]);
    expect(settle(once.project, ctx).project).toBe(once.project);
    ok(once.project);
  });

  it("a transition follows its clip to its new end cut when the clips are reordered", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade")).project;
    const moved = settle(moveItems(p, ctx, ["i1"], 600), ctx).project; // i1 to the end: now last
    expect(mainOrder(moved).map((x) => x.id)).toEqual(["i2", "i3", "i1"]);
    expect(moved.transitions).toEqual([]);
    const q = settle(moveItems(p, ctx, ["i3"], -450), ctx); // i3 first: i1 still owns its end cut (i1 → i2)
    expect(mainOrder(q.project).map((x) => x.id)).toEqual(["i3", "i1", "i2"]);
    expect(q.project.transitions).toEqual(p.transitions);
    ok(q.project);
  });

  it("delete of the clip after a cut re-homes the transition; delete of the owner drops it", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade")).project;
    const a = settle(deleteItems(p, ["i2"]), ctx);
    expect(a.project.transitions).toEqual([{ id: "x100", a: "i1", kind: "fade", dur: 15 }]);
    expect(cuts(a.project)[0]).toMatchObject({ a: "i1", b: "i3" });
    const b = settle(deleteItems(p, ["i1"]), ctx);
    expect(b.dropped).toEqual(["x100"]);
  });

  it("a trim that takes the room shortens the transition and keeps it", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade", 60)).project;
    const q = settle(trimItem(p, ctx, "i2", "end", -140), ctx).project; // i2 down to 10 frames
    expect(q.transitions[0].dur).toBe(20); // post ≤ 10
    ok(q);
  });

  it("two cuts competing for a short clip: the earlier one wins", () => {
    let p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 20, "b", 200), media("i3", "t1", 320, 90, "c", 5)]);
    p = { ...p, transitions: [trans("x1", "i1", 30), trans("x2", "i2", 30)], nextId: 100 };
    const r = settle(p, ctx);
    expect(r.project.transitions.map((t) => t.dur)).toEqual([30, 11]); // i2: 15 for x1's post, 5 left → pre ≤ 5
    ok(r.project);
  });

  it("split moves a transition to the right part; duplicate hands it to the copy", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade")).project;
    const s = splitItems(p, ["i1"], 100);
    expect(s.project.transitions[0].a).toBe(s.newIds[0]);
    ok(settle(s.project, ctx).project);
    const d = duplicateItems(p, ctx, ["i1"]);
    expect(d.project.transitions[0].a).toBe(d.newIds[0]);
    expect(cuts(d.project).find((c) => c.a === d.newIds[0])?.b).toBe("i2");
  });

  it("text animations and word-by-word frames are settled too", () => {
    const p = three({
      items: [...three().items, text("i9", "t5", 0, 30, { text: "a b c", animIn: { kind: "pop", dur: 20 }, animOut: { kind: "fade", dur: 20 }, wordAt: [0, 40, 10] })],
    });
    const q = settle(p, ctx).project;
    expect(get(q, "i9")).toMatchObject({ animIn: { kind: "pop", dur: 20 }, animOut: { kind: "fade", dur: 10 }, wordAt: [0, 29, 29] });
    ok(q);
  });

  it("the speed of a's media changes its tail room", () => {
    const p = added(addTransition(three(), ctx, "i1", "fade", 90)).project;
    const q = settle(setSpeed(p, ctx, "i1", 4), ctx).project;
    expect((get(q, "i1") as MediaItem).speed).toBe(4);
    ok(q);
  });
});
