/** Transition chips on the timeline and the Transitions pane's drop / click rules (docs/05 §8.7). */
import { describe, expect, it } from "vitest";
import { TRANSITION_TILES } from "../model/catalog";
import { media, proj, testCtx, trans } from "../model/testkit";
import { EDGE_IN, EDGE_OUT, addTransition } from "../model/transitions";
import type { Project } from "../model/types";
import {
  TRANS_MIME,
  clickTarget,
  mainEnd,
  readTransDrag,
  hasTransDrag,
  startTransDrag,
  draggingTrans,
  endTransDrag,
  targetClips,
  tileKind,
  transDropTarget,
} from "./dnd";
import {
  CHIP_BAND_H,
  CHIP_HIT_PX,
  CHIP_MIN_PX,
  CHIP_TOP,
  EDGE_CHIP_MIN_PX,
  LANE_H,
  STRETCH_MIN_PX_PER_FRAME,
  chipBox,
  edgeChipBox,
  stretchDur,
} from "./geometry";

/** MEDIA 1: i1 0 … 300 ("a"), i2 300 … 450 ("b"), i3 450 … 540 ("c"); one text on TEXT 1. */
function three(more: Partial<Project> = {}): Project {
  return proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200), media("i3", "t1", 450, 90, "c", 5)], undefined, 100, more);
}

/** A DataTransfer stand-in (node has none). */
function fakeDt(): DataTransfer {
  const data = new Map<string, string>();
  return {
    setData: (k: string, v: string) => void data.set(k, v),
    getData: (k: string) => data.get(k) ?? "",
    get types() {
      return [...data.keys()];
    },
    effectAllowed: "none",
  } as unknown as DataTransfer;
}

describe("chip geometry", () => {
  it("puts the band at the bottom 22 px of the 62 px lane (end tabs keep the top 40 px)", () => {
    expect(CHIP_BAND_H).toBe(22);
    expect(CHIP_TOP).toBe(40);
    expect(CHIP_TOP + CHIP_BAND_H).toBe(LANE_H);
  });

  it("draws a short window at 24 px and presses it over at least 32 px, both centred", () => {
    const b = chipBox(100, 104);
    expect(b.width).toBe(CHIP_MIN_PX);
    expect(b.left + b.width / 2).toBe(102);
    expect(b.hitWidth).toBe(CHIP_HIT_PX);
    expect(b.hitLeft + b.hitWidth / 2).toBe(102);
  });

  it("draws a long window at its own width", () => {
    const b = chipBox(100, 220);
    expect(b).toEqual({ left: 100, width: 120, hitLeft: 100, hitWidth: 120 });
  });

  it("edge half-chips start at frame 0 or end at MEDIA 1's end, pressed inward", () => {
    const a = edgeChipBox("in", 0, 3);
    expect(a.left).toBe(0);
    expect(a.width).toBe(EDGE_CHIP_MIN_PX);
    expect(a.hitLeft).toBe(0);
    expect(a.hitWidth).toBe(CHIP_HIT_PX);
    const b = edgeChipBox("out", 500, 60);
    expect(b.left + b.width).toBe(500);
    expect(b.width).toBe(60);
    expect(b.hitLeft + b.hitWidth).toBe(500);
  });
});

describe("stretch", () => {
  const lim = { min: 3, max: 90 };

  it("moves 2 frames per s px for a transition (both halves), snapped to the step", () => {
    // 4 px per frame (the floor at low zoom): 6 px = 3 frames.
    expect(stretchDur(15, 6, 0.1, 3, lim).dur).toBe(18);
    expect(stretchDur(15, 6, 0.1, 1, lim).dur).toBe(18);
    // 5 px = 2.5 frames → 17.5 → 18 with 3-frame steps; single frames → 18 (round half up).
    expect(stretchDur(15, 5, 0.1, 3, lim).dur).toBe(18);
    // At 10 px per frame the zoom is used.
    expect(stretchDur(15, 10, 10, 1, lim).dur).toBe(17);
    expect(STRETCH_MIN_PX_PER_FRAME).toBe(4);
  });

  it("clamps at the limits and keeps the handle where the limit stops it", () => {
    const r = stretchDur(15, 1000, 0.1, 3, lim);
    expect(r.dur).toBe(90);
    // (90 − 15) frames × 4 px / 2 sides = 150 px.
    expect(r.grow).toBe(150);
    const s = stretchDur(15, -1000, 0.1, 3, lim);
    expect(s.dur).toBe(3);
    expect(s.grow).toBe(-24);
    // Inside the limits the handle follows the pointer exactly.
    expect(stretchDur(15, 7, 0.1, 3, lim).grow).toBe(7);
  });

  it("moves 1 frame per s px for an edge fade (one side)", () => {
    expect(stretchDur(15, 12, 0.1, 1, lim, 1).dur).toBe(18);
  });
});

describe("transition tile drag data", () => {
  it("round-trips a kind or an edge id; refuses anything else", () => {
    const dt = fakeDt();
    startTransDrag(dt, { kind: "wipeL" });
    expect(hasTransDrag(dt)).toBe(true);
    expect(draggingTrans()).toEqual({ kind: "wipeL" });
    expect(readTransDrag(dt)).toEqual({ kind: "wipeL" });
    endTransDrag();
    expect(draggingTrans()).toBeNull();
    const e = fakeDt();
    e.setData(TRANS_MIME, JSON.stringify({ kind: EDGE_OUT }));
    expect(readTransDrag(e)).toEqual({ kind: EDGE_OUT });
    const bad = fakeDt();
    bad.setData(TRANS_MIME, JSON.stringify({ kind: "dissolve" }));
    expect(readTransDrag(bad)).toBeNull();
    bad.setData(TRANS_MIME, "{");
    expect(readTransDrag(bad)).toBeNull();
    expect(hasTransDrag(null)).toBe(false);
  });
});

describe("transDropTarget", () => {
  const p = three();
  // 1 px per frame: cuts at 300 and 450 px, MEDIA 1 ends at 540 px.
  it("lands on the cut within 24 px of the pointer", () => {
    expect(transDropTarget(p, 310, 1, "fade")).toEqual({ type: "cut", a: "i1", frame: 300 });
    expect(transDropTarget(p, 430, 1, "fade")).toEqual({ type: "cut", a: "i2", frame: 450 });
    expect(transDropTarget(p, 380, 1, "fade")).toBeNull();
  });

  it("turns any kind dropped near frame 0 or MEDIA 1's end into that edge fade", () => {
    expect(transDropTarget(p, 10, 1, "wipeL")).toEqual({ type: "edge", side: "in", frame: 0, became: true });
    expect(transDropTarget(p, 530, 1, "fade")).toEqual({ type: "edge", side: "out", frame: 540, became: true });
    expect(mainEnd(p)).toBe(540);
  });

  it("sends the Fade in / out tiles to frame 0 / the end wherever they drop", () => {
    expect(transDropTarget(p, 310, 1, EDGE_IN)).toEqual({ type: "edge", side: "in", frame: 0, became: false });
    expect(transDropTarget(p, 10, 1, EDGE_OUT)).toEqual({ type: "edge", side: "out", frame: 540, became: false });
  });

  it("gives a tie to the cut, and nothing on an empty MEDIA 1", () => {
    const short = proj([media("i1", "t1", 0, 20, "a", 100), media("i2", "t1", 20, 300, "b", 200)]);
    // Pointer at 10 px: frame 0 and the cut at 20 are both 10 px away.
    expect(transDropTarget(short, 10, 1, "fade")).toEqual({ type: "cut", a: "i1", frame: 20 });
    expect(transDropTarget(proj([]), 0, 1, "fade")).toBeNull();
    expect(transDropTarget(proj([]), 0, 1, EDGE_IN)).toBeNull();
  });
});

describe("clickTarget (the Transitions pane's click rule)", () => {
  it("a selected transition: swap its kind", () => {
    const p = three({ transitions: [trans("x7", "i2")] });
    expect(clickTarget(p, ["i1", "x7"], 0)).toEqual({ type: "swap", id: "x7" });
  });

  it("one selected MEDIA 1 clip: its end cut, or its start cut when it is the last", () => {
    const p = three();
    expect(clickTarget(p, ["i1"], 500)).toEqual({ type: "cut", a: "i1" });
    expect(clickTarget(p, ["i2"], 0)).toEqual({ type: "cut", a: "i2" });
    expect(clickTarget(p, ["i3"], 0)).toEqual({ type: "cut", a: "i2" });
  });

  it("otherwise the cut nearest the playhead at any distance", () => {
    const p = three();
    expect(clickTarget(p, [], 0)).toEqual({ type: "cut", a: "i1" });
    expect(clickTarget(p, [], 10_000)).toEqual({ type: "cut", a: "i2" });
    expect(clickTarget(p, ["i1", "i2"], 440)).toEqual({ type: "cut", a: "i2" });
    expect(clickTarget(p, [EDGE_IN], 0)).toEqual({ type: "cut", a: "i1" });
  });

  it("no cut: null", () => {
    expect(clickTarget(proj([media("i1", "t1", 0, 30)]), ["i1"], 0)).toBeNull();
  });

  it("names the clips on both sides (their posters draw the tiles)", () => {
    const p = three({ transitions: [trans("x7", "i2")] });
    expect(targetClips(p, { type: "swap", id: "x7" })).toEqual({ a: "b", b: "c" });
    expect(targetClips(p, { type: "cut", a: "i1" })).toEqual({ a: "a", b: "b" });
    expect(targetClips(p, null)).toEqual({ a: null, b: null });
  });

  it("the click adds on the cut the rule names (the store's addTransition there succeeds)", () => {
    const p = three();
    const t = clickTarget(p, ["i3"], 0);
    expect(t?.type).toBe("cut");
    const r = addTransition(p, testCtx(), (t as { a: string }).a, "fade");
    expect("id" in r).toBe(true);
  });
});

describe("tileKind", () => {
  const tile = (family: string) => TRANSITION_TILES.find((x) => x.family === family)!;
  it("keeps the selected transition's direction inside its family, else the tile's default", () => {
    expect(tileKind(tile("wipe"))).toBe("wipeL");
    expect(tileKind(tile("wipe"), trans("x1", "i1", 12, "wipeU"))).toBe("wipeU");
    expect(tileKind(tile("push"), trans("x1", "i1", 12, "wipeU"))).toBe("pushL");
    expect(tileKind(tile("edgeIn"))).toBe(EDGE_IN);
    expect(tileKind(tile("edgeOut"))).toBe(EDGE_OUT);
  });

  it("covers the 17 tiles, most used first", () => {
    expect(TRANSITION_TILES.map((x) => x.family)).toEqual([
      "fade",
      "dipBlack",
      "edgeIn",
      "edgeOut",
      "dipWhite",
      "fadegrays",
      "whip",
      "zoom",
      "flash",
      "wipe",
      "push",
      "slide",
      "softWipe",
      "circle",
      "clock",
      "pixelate",
      "blur",
    ]);
  });
});
