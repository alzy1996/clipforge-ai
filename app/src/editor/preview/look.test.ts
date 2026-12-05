import { describe, expect, it } from "vitest";
import { DEFAULT_TEXT_STYLE } from "../model/types";
import {
  AUTO_LINE_HEIGHT,
  COVER_PX,
  FONT_STACK,
  HANDLE_ROOM,
  GRAB_H_PX,
  GRAB_W_PX,
  GRIP_GAP_PX,
  GRIP_H,
  GRIP_W,
  PILL_GUARD_PX,
  TEXT_REACH_PX,
  boxShare,
  clampCentre,
  covering,
  covers,
  coversText,
  exposed,
  firstPillMemo,
  frameRect,
  gripFor,
  inBox,
  inRounded,
  isArabic,
  overlap,
  pillVisibility,
  rgba,
  textCss,
  touches,
  type PillMemo,
  type PillScene,
  type PillText,
  type Rect,
} from "./look";

describe("frameRect", () => {
  it("16 : 9 fits inside the panel, centred, so nothing of the export is cut", () => {
    // 560 × 324 (a panel a little taller than 16 : 9): 560 × 315, 4.5 px of ground above and below.
    expect(frameRect(560, 324, "16x9")).toEqual({ left: 0, top: 4.5, width: 560, height: 315 });
    // A panel wider than 16 : 9: panel-high, centred, ground at the sides.
    expect(frameRect(800, 288, "16x9")).toEqual({ left: 144, top: 0, width: 512, height: 288 });
  });

  it("16 : 9 never reaches outside the panel (the 1280 × 800 window's 549.45 × 324 panel)", () => {
    const r = frameRect(549.45, 324, "16x9");
    expect(r.left).toBeGreaterThanOrEqual(0);
    expect(r.top).toBeGreaterThanOrEqual(0);
    expect(r.left + r.width).toBeLessThanOrEqual(549.45 + 1e-9);
    expect(r.top + r.height).toBeLessThanOrEqual(324 + 1e-9);
    expect(r.width / r.height).toBeCloseTo(16 / 9, 9);
  });

  it("9 : 16 is a centred tall frame, panel-high (narrower panels: panel-wide, centred)", () => {
    expect(frameRect(549, 320, "9x16")).toEqual({ left: 184.5, top: 0, width: 180, height: 320 });
    expect(frameRect(90, 320, "9x16")).toEqual({ left: 0, top: 80, width: 90, height: 160 });
  });

  it("an unmeasured panel is an empty frame", () => {
    expect(frameRect(0, 0, "16x9")).toEqual({ left: 0, top: 0, width: 0, height: 0 });
    expect(frameRect(-5, 0, "9x16")).toEqual({ left: 0, top: 0, width: 0, height: 0 });
  });
});

describe("text look", () => {
  it("scales sizes from a 1080-px frame and keeps the T1 card's fields", () => {
    const css = textCss({ ...DEFAULT_TEXT_STYLE, size: 72, letterSpacing: 1.5, align: "left" }, 540, "Hi");
    expect(css).toMatchObject({
      fontFamily: FONT_STACK.Nunito,
      fontSize: "36px",
      fontWeight: 900,
      fontStyle: "normal",
      textDecoration: "none",
      lineHeight: AUTO_LINE_HEIGHT,
      letterSpacing: "0.015em",
      textAlign: "left",
      color: "rgba(91, 255, 147, 1)",
    });
    expect(css.WebkitTextStroke).toBeUndefined();
  });

  it("italic, underline, line height, colour opacity and the border", () => {
    const css = textCss(
      { ...DEFAULT_TEXT_STYLE, italic: true, underline: true, lineHeight: 1.5, colorOpacity: 0.5, border: "#FF0000", borderOpacity: 0.25 },
      1080,
      "Hi",
    );
    expect(css).toMatchObject({ fontStyle: "italic", textDecoration: "underline", lineHeight: 1.5, color: "rgba(91, 255, 147, 0.5)" });
    expect(css.WebkitTextStroke).toBe("0.08em rgba(255, 0, 0, 0.25)");
    expect(css.paintOrder).toBe("stroke fill");
  });

  it("never spaces Arabic letters", () => {
    expect(isArabic("عينة نادرة")).toBe(true);
    expect(isArabic("GG 123")).toBe(false);
    expect(textCss({ ...DEFAULT_TEXT_STYLE, letterSpacing: 10 }, 1080, "قتل ثلاثي").letterSpacing).toBe(0);
    expect(textCss({ ...DEFAULT_TEXT_STYLE, letterSpacing: 10 }, 1080, "Triple").letterSpacing).toBe("0.1em");
  });

  it("rgba reads #RRGGBB and clamps the opacity", () => {
    expect(rgba("#000000", 2)).toBe("rgba(0, 0, 0, 1)");
    expect(rgba("1d9bc1", -1)).toBe("rgba(29, 155, 193, 0)");
    expect(rgba("bad", 1)).toBe("rgba(255, 255, 255, 1)");
  });
});

describe("clampCentre", () => {
  it("keeps a box inside the frame; a box wider than the frame is centred", () => {
    expect(clampCentre(0.5, 0.2)).toBe(0.5);
    expect(clampCentre(0.02, 0.2)).toBe(0.1);
    expect(clampCentre(0.97, 0.2)).toBeCloseTo(0.9, 9);
    expect(clampCentre(0.1, 1.4)).toBe(0.5);
    expect(clampCentre(Number.NaN, 0.2)).toBe(0.5);
  });
});

/** The 1280 × 800 window's pills and a bottom-centre caption, as measured in the browser. */
const r = (left: number, right: number, top: number, bottom: number): Rect => ({ left, top, width: right - left, height: bottom - top });
type Pill = "aspect" | "play" | "tools" | "volume";
const PILLS: readonly { name: Pill; rect: Rect }[] = [
  { name: "aspect", rect: r(403, 486, 362, 400) },
  { name: "play", rect: r(483, 764, 362, 400) },
  { name: "tools", rect: r(777, 874, 362, 400) },
  { name: "volume", rect: r(875, 920, 276, 400) },
];
/** The long Arabic caption at the bottom centre on two lines: wider than the play pill, its lower line under it. */
const CAPTION = r(490, 770, 346, 396);
const cap = (selected: boolean, rect = CAPTION): PillText => ({ id: "x1", rect, selected });

describe("which pills cover a text (rule 1)", () => {
  it("finds the pills that cover a caption, and only those", () => {
    expect(covering(PILLS, [r(608, 716, 370, 400)])).toEqual(["play"]);
    // Bottom right: under the preview tools and the volume pill.
    expect(covering(PILLS, [r(822, 930, 370, 400)])).toEqual(["tools", "volume"]);
    // Bottom left, across the aspect and play pills.
    expect(covering(PILLS, [r(393, 501, 370, 400)])).toEqual(["aspect", "play"]);
    // A text in the middle of the picture, or no text: no pill covers anything.
    expect(covering(PILLS, [r(600, 720, 200, 230)])).toEqual([]);
    expect(covering(PILLS, [])).toEqual([]);
  });

  it("covers only by 8 px or more both ways: a graze is not covering", () => {
    expect(COVER_PX).toBe(8);
    expect(overlap(r(0, 10, 0, 10), r(8, 20, 2, 10))).toEqual({ w: 2, h: 8 });
    expect(covers(r(0, 20, 0, 20), r(12, 40, 12, 40))).toBe(true);
    expect(covers(r(0, 20, 0, 20), r(13, 40, 0, 20))).toBe(false);
    expect(covers(r(0, 20, 0, 20), r(0, 20, 13, 40))).toBe(false);
    // The caption's top edge 1 px into the play pill: a graze.
    expect(covering(PILLS, [r(600, 700, 330, 363)])).toEqual([]);
    // 7 px in: still a graze; 8 px in: covering.
    expect(covering(PILLS, [r(600, 700, 330, 369)])).toEqual([]);
    expect(covering(PILLS, [r(600, 700, 330, 370)])).toEqual(["play"]);
    // Boxes that only touch do not overlap.
    expect(overlap(r(0, 10, 0, 10), r(10, 20, 0, 10)).w).toBe(0);
  });

  it("a point is in a box, or within the margin of it", () => {
    const play = PILLS[1].rect;
    expect(inBox(500, 380, play)).toBe(true);
    expect(inBox(600, 355, play)).toBe(false);
    expect(inBox(600, 355, play, 8)).toBe(true);
    expect(inBox(773, 380, play, 8)).toBe(false);
  });
});

/** Runs looks in turn (the memo carried), returning the hidden pills of each. */
function run(scenes: Partial<PillScene<Pill>>[], memo: PillMemo<Pill> = firstPillMemo()) {
  const out: Pill[][] = [];
  let m = memo;
  for (const sc of scenes) {
    const res = pillVisibility({ pills: PILLS, texts: [], pointer: null, held: [], resting: false, active: null, ...sc }, m);
    out.push(res.hidden);
    m = res.memo;
  }
  return { out, memo: m };
}
const at = (x: number, y: number) => ({ x, y });
/** A point on the picture above the caption, off every pill and text. */
const ABOVE = at(620, 250);
/** A point on the caption's upper line, above every pill. */
const ON_CAPTION_OFF_PILLS = at(600, 354);
/** The play button, the bar and the volume slider (inside their pills, as measured). */
const PLAY_BTN = at(527, 381);
const BAR = at(700, 381);
const VOL_SLIDER = at(897, 330);
/** How many times the hidden set changes over a run. */
const changes = (out: Pill[][]) => out.slice(1).filter((h, i) => h.join() !== out[i].join()).length;
/** The pointer moving in a straight line from a to b in steps of `step` px, both ends included. */
const path = (a: { x: number; y: number }, b: { x: number; y: number }, step = 2) => {
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
  return Array.from({ length: n + 1 }, (_, i) => at(a.x + ((b.x - a.x) * i) / n, a.y + ((b.y - a.y) * i) / n));
};

describe("pill visibility (the T1 look, rules 2 to 8)", () => {
  it("with no text under a pill, every pill always shows, pointer or not", () => {
    const texts = [cap(false, r(600, 720, 200, 230))];
    expect(run([{ texts }, { texts, pointer: ABOVE }, { texts, pointer: ABOVE, resting: true }]).out).toEqual([[], [], []]);
    expect(run([{}, { pointer: ABOVE, resting: true }]).out).toEqual([[], []]);
  });

  it("rule 2: a covering pill shows while the pointer is over the preview, hides when it is outside", () => {
    const texts = [cap(false)];
    expect(run([{ texts }, { texts, pointer: ABOVE }, { texts }]).out).toEqual([["play"], [], ["play"]]);
    // The other pills cover nothing: they stay.
    expect(run([{ texts: [cap(true)] }]).out).toEqual([["play"]]);
  });

  it("rule 2: coming onto the preview straight onto a pill shows it at the first look (no wait), selected text or not", () => {
    // A caption lying inside the play pill (the review's F1 and R1-3), the pointer coming up from the timeline.
    const inside = (selected: boolean) => [cap(selected, r(517, 731, 367, 395))];
    for (const sel of [false, true]) {
      const texts = inside(sel);
      for (const pt of [PLAY_BTN, BAR, at(600, 399)]) expect(run([{ texts }, { texts, pointer: pt }]).out).toEqual([["play"], []]);
    }
    // The two-line caption selected, the pointer coming from below onto the bar: shown at once.
    expect(run([{ texts: [cap(true)] }, { texts: [cap(true)], pointer: at(700, 399) }, { texts: [cap(true)], pointer: BAR }]).out).toEqual([
      ["play"],
      [],
      [],
    ]);
  });

  it("rule 2 and 5: moving about inside a pill near or over a selected text never hides it", () => {
    // The review's F1 (B): on the bar, moving 1 px left and right for a while, the caption selected.
    const texts = [cap(true, r(517, 731, 367, 395))];
    const moves = Array.from({ length: 30 }, (_, i) => at(BAR.x + (i % 2), BAR.y));
    expect(run([{ texts }, ...moves.map((pointer) => ({ texts, pointer }))]).out.slice(1)).toEqual(moves.map(() => []));
  });

  it("rule 3: keyboard focus in a pill or its open menu always shows it", () => {
    const texts = [cap(false, r(393, 501, 370, 400))];
    expect(run([{ texts, held: ["aspect"] }]).out).toEqual([["play"]]);
    // Held wins over a selected text the pointer is on and over a gesture too.
    const sel = [cap(true, r(393, 501, 370, 400))];
    expect(run([{ texts: sel, pointer: at(420, 371), held: ["aspect"], active: "x1" }]).out).toEqual([["play"]]);
  });

  it("rule 4: while playing, covering pills hide once the pointer rests, unless it rests on a pill", () => {
    const texts = [cap(false)];
    expect(run([{ texts, pointer: ABOVE }, { texts, pointer: ABOVE, resting: true }, { texts, pointer: at(621, 250) }]).out).toEqual([
      [],
      ["play"],
      [],
    ]);
    // Resting on the pause button (inside the play pill), or on another pill: all stay.
    expect(run([{ texts, pointer: PLAY_BTN, resting: true }]).out).toEqual([[]]);
    expect(run([{ texts, pointer: VOL_SLIDER, resting: true }]).out).toEqual([[]]);
  });

  it("rule 6: over a selected text, the pills hide when the pointer goes into it off every shown pill", () => {
    const texts = [cap(true)];
    // On the picture above: shown. Into the caption through the play pill: still shown (the pill takes it).
    // Off the pill on the caption: hidden, and it stays hidden in the pill's edge band and deep in it.
    const { out } = run([
      { texts, pointer: ABOVE },
      { texts, pointer: at(600, 380) },
      { texts, pointer: ON_CAPTION_OFF_PILLS },
      { texts, pointer: at(600, 365) },
      { texts, pointer: at(600, 385) },
    ]);
    expect(out).toEqual([[], [], ["play"], ["play"], ["play"]]);
  });

  it("rule 6: while the pointer stays on the selected text the pills stay hidden however deep in one; a control under it is reached from outside the text", () => {
    // From the caption's upper line down onto Play, the bar or Next, all inside the caption's box:
    // the play pill stays hidden the whole way, so the press is the text's (the review's R2-1).
    const texts = [cap(true)];
    for (const target of [PLAY_BTN, BAR, at(560, 381)]) {
      const pts = path(ON_CAPTION_OFF_PILLS, target);
      const { out } = run([{ texts, pointer: ABOVE }, ...pts.map((pointer) => ({ texts, pointer }))]);
      expect(out.slice(1)).toEqual(out.slice(1).map(() => ["play"]));
    }
    // Out of the caption's box but within its reach, inside the pill (3 px under it, 4 px beside
    // it): still hidden, so a press there is the text's (R4-F2).
    expect(run([{ texts, pointer: ON_CAPTION_OFF_PILLS }, { texts, pointer: at(600, 399) }, { texts, pointer: at(486, 381) }]).out).toEqual([
      ["play"],
      ["play"],
      ["play"],
    ]);
    // Past its reach (into the aspect pill beside it), then onto Previous cut: the play pill is back
    // and keeps the pointer.
    expect(run([{ texts, pointer: ON_CAPTION_OFF_PILLS }, { texts, pointer: at(476, 381) }, { texts, pointer: at(496, 381) }]).out).toEqual([
      ["play"],
      [],
      [],
    ]);
    // Coming from the picture straight into the pill: shown, and on the caption inside it still shown.
    expect(run([{ texts, pointer: ABOVE }, { texts, pointer: at(600, 362) }, { texts, pointer: BAR }]).out).toEqual([[], [], []]);
  });

  it("rule 6: the handles of a selected text half under the pills can be grabbed (the review's R2-1 and R2-REAL-1)", () => {
    // A size-110 text whose centre sits on the play pill's top edge, its lower-left corner over the aspect pill.
    const big = [{ id: "x1", rect: r(470, 734, 339, 385), selected: true }];
    const { out } = run([
      { texts: big, pointer: ABOVE },
      // Onto its uncovered top, then down inside the box to the bottom-right and bottom-left handles.
      { texts: big, pointer: at(600, 350) },
      { texts: big, pointer: at(733, 384) },
      { texts: big, pointer: at(471, 384) },
      // The handles' outer halves (outside the box, inside a pill) are still the text's.
      { texts: big, pointer: at(468, 388) },
      { texts: big, pointer: at(737, 388) },
      // Out of the box into the pill away from a corner: back.
      { texts: big, pointer: at(700, 395) },
    ]);
    expect(out).toEqual([[], ["aspect", "play"], ["aspect", "play"], ["aspect", "play"], ["aspect", "play"], ["aspect", "play"], []]);
  });

  it("rule 6: they come back once the pointer leaves the text (still over the preview) or it is deselected", () => {
    const texts = [cap(true)];
    const into = { texts, pointer: ON_CAPTION_OFF_PILLS };
    expect(run([into, { texts, pointer: ABOVE }]).out).toEqual([["play"], []]);
    expect(run([into, { texts: [cap(false)], pointer: ON_CAPTION_OFF_PILLS }]).out).toEqual([["play"], []]);
    // Outside the preview a covering pill hides anyway (rule 2).
    expect(run([into, { texts }]).out).toEqual([["play"], ["play"]]);
  });

  it("rule 6: the pills hide only for a point on the text's box; its handles stay the text's once they have", () => {
    const texts = [cap(true)];
    // Just off the caption's top-left corner, or just off its left side: not on it.
    expect(run([{ texts, pointer: at(490 - 4, 346 - 4) }]).out).toEqual([[]]);
    expect(run([{ texts, pointer: at(486, 354) }]).out).toEqual([[]]);
    // In, then out onto the top-left handle (it reaches TEXT_REACH_PX out): still hidden; further out: back.
    const { out } = run([
      { texts, pointer: ON_CAPTION_OFF_PILLS },
      { texts, pointer: at(490 - 4, 346 - 4) },
      { texts, pointer: at(490 - TEXT_REACH_PX, 346 - TEXT_REACH_PX) },
      { texts, pointer: at(490 - TEXT_REACH_PX - 1, 350) },
    ]);
    expect(out).toEqual([["play"], ["play"], ["play"], []]);
  });

  it("rule 6: in a pill, the pills stay hidden within the text's reach and come back past it (the review's F2, R4-F2)", () => {
    // A selected text over the volume pill's top: going from it down onto the slider. Within
    // TEXT_REACH_PX of the box the slider stays hidden (a press there is the text's); past it, back.
    const t = [{ id: "x1", rect: r(860, 940, 300, 320), selected: true }];
    for (const below of [1, 3, 5, TEXT_REACH_PX, TEXT_REACH_PX + 1, 12]) {
      const { out } = run([
        { texts: t, pointer: ABOVE },
        { texts: t, pointer: at(865, 310) },
        { texts: t, pointer: at(897, 320 + below) },
      ]);
      expect(out).toEqual([[], ["volume"], below <= TEXT_REACH_PX ? ["volume"] : []]);
    }
    // The bottom-left caption 8 px over Previous cut, and the tools pill 2.5 px under a caption above it.
    const bl = [{ id: "x1", rect: r(440, 520, 340, 372), selected: true }];
    expect(run([{ texts: bl, pointer: at(470, 350) }, { texts: bl, pointer: at(523, 380) }]).out).toEqual([["aspect", "play"], []]);
    const tr = [{ id: "x1", rect: r(780, 870, 330, 371), selected: true }];
    expect(
      run([{ texts: tr, pointer: at(830, 340) }, { texts: tr, pointer: at(830, 373.5) }, { texts: tr, pointer: at(830, 371 + TEXT_REACH_PX + 1) }]).out,
    ).toEqual([["tools"], ["tools"], []]);
    // A path along the top edge 1 to 3 px outside the box, inside the pill, to a handle: hidden all
    // the way (R4-F2: the review aimed 3 px above the top-left handle from the right end). The tools
    // pill lies over the caption's top-right handle, so it hides too (R5-1).
    const line = [{ id: "x1", rect: r(543, 780, 370, 400), selected: true }];
    const pts = path(at(770, 380), at(540, 367));
    expect(run(pts.map((pointer) => ({ texts: line, pointer }))).out.slice(1)).toEqual(pts.slice(1).map(() => ["play", "tools"]));
    // Unselected, the tools pill only grazes the caption: it is not over it.
    expect(covering(PILLS, [r(543, 780, 370, 400)])).toEqual(["play"]);
    expect(PILLS.filter((p) => coversText(p.rect, line[0])).map((p) => p.name)).toEqual(["play", "tools"]);
    expect(coversText(r(777, 874, 362, 400), { rect: r(822, 930, 329, 360), selected: true })).toBe(false);
    // Off every pill, just past the box (on a handle): still the text's.
    expect(run([{ texts: t, pointer: at(865, 310) }, { texts: t, pointer: at(857, 310) }]).out).toEqual([["volume"], ["volume"]]);
  });

  it("rule 6: going into a pill that covers none of the selected text keeps the others hidden (it shows anyway)", () => {
    // A text over the volume pill, 2 px above the tools pill: into the tools pill within the text's
    // reach, the volume pill stays hidden and the tools pill (never hidden) takes the click; past the
    // reach the volume pill comes back.
    const t = [{ id: "x1", rect: r(822, 930, 329, 360), selected: true }];
    const { out } = run([
      { texts: t, pointer: at(850, 340) },
      { texts: t, pointer: at(870, 365) },
      { texts: t, pointer: at(870, 360 + TEXT_REACH_PX) },
      { texts: t, pointer: at(870, 360 + TEXT_REACH_PX + 1) },
      { texts: t, pointer: at(870, 365) },
    ]);
    expect(out).toEqual([["volume"], ["volume"], ["volume"], [], []]);
  });

  it("rule 5 and 6: a selected text poking out of a pill by a sliver never takes the pointer from it", () => {
    const sliver = [cap(true, r(490, 770, 346, 401))];
    expect(run([{ texts: sliver, pointer: ABOVE }, { texts: sliver, pointer: at(600, 400 + PILL_GUARD_PX - 1) }]).out).toEqual([[], []]);
    // Well inside the text's box off the pills, it is the text's.
    expect(run([{ texts: sliver, pointer: ABOVE }, { texts: sliver, pointer: ON_CAPTION_OFF_PILLS }]).out).toEqual([[], ["play"]]);
  });

  it("rule 6: a selected text lying under the pills gets a grip above them; on the grip the pills over it hide", () => {
    // A short caption inside the play pill (the review's F3 (1) and R1-4): no free spot, so a grip.
    const inside = r(517, 731, 367, 395);
    expect(gripFor(inside, PILLS.map((p) => p.rect))).toEqual({ dx: 0, dy: 362 - GRIP_GAP_PX - 367 });
    // The two-line caption can be grabbed by its upper line, and a text in the picture is under nothing: no grip.
    expect(gripFor(CAPTION, PILLS.map((p) => p.rect))).toBeNull();
    expect(gripFor(r(600, 720, 200, 230), PILLS.map((p) => p.rect))).toBeNull();
    // Under two pills at once (where the aspect and play pills meet): a grip. Seen only through the
    // 13 px slot between the play and tools pills: a grip too (R4-F1: the slot is too narrow to aim
    // into), at 1280 × 800 as at 1280 × 720.
    expect(gripFor(r(470, 500, 366, 396), PILLS.map((p) => p.rect))).toEqual({ dx: 0, dy: 362 - GRIP_GAP_PX - 366 });
    expect(gripFor(r(760, 790, 366, 396), PILLS.map((p) => p.rect))).not.toBeNull();
    const r4 = [r(403, 486, 368, 400), r(483, 763.7, 368, 400), r(776.8, 874, 368, 400), r(875, 920, 282, 400)];
    expect(gripFor(r(543, 780, 370, 400), r4)).not.toBeNull();
    // A gap of GRAB_W_PX plus the guard on both sides is a free spot; 1 px less is not.
    const gapped = [r(0, 100, 0, 40), r(100 + GRAB_W_PX + 2 * PILL_GUARD_PX + 1, 200, 0, 40)];
    expect(gripFor(r(50, 150, 10, 30), gapped)).toBeNull();
    const shut = [r(0, 100, 0, 40), r(100 + GRAB_W_PX + 2 * PILL_GUARD_PX - 1, 200, 0, 40)];
    expect(gripFor(r(50, 150, 10, 30), shut)).not.toBeNull();
    // In the bottom-right corner under the tall volume pill: over the tools pill beside it, not above
    // the volume pill 115 px up (R5-3).
    // (Inside the frame: with no frame the free spot right of the volume pill would do.)
    const frame = r(398, 931, 100, 406);
    expect(gripFor(r(890, 915, 386, 400), PILLS.map((p) => p.rect), frame)).toEqual({ dx: 858 - 902.5, dy: 362 - GRIP_GAP_PX - 386 });
    expect(gripFor(r(890, 915, 386, 400), PILLS.map((p) => p.rect))).toEqual({ dx: 937 - 902.5, dy: -GRIP_GAP_PX });
    // A free strip GRAB_H_PX high over a pill (plus the guard) is a free spot.
    expect(gripFor(r(500, 700, 360 - GRAB_H_PX - PILL_GUARD_PX - 1, 396), PILLS.map((p) => p.rect).map((p) => ({ ...p, top: 360, height: 40 })))).toBeNull();
    // The grip is part of the text for rule 6: on it the play pill hides, and leaving it brings it back.
    const grip = r(610, 638, 338, 356);
    const t = [{ id: "x1", rect: inside, selected: true, grip }];
    expect(run([{ texts: t, pointer: ABOVE }, { texts: t, pointer: at(624, 347) }, { texts: t, pointer: ABOVE }]).out).toEqual([[], ["play"], []]);
    // From the grip straight down into the text and onto its top-left handle: hidden all the way (R2-1).
    expect(
      run([
        { texts: t, pointer: at(624, 347) },
        { texts: t, pointer: at(624, 360) },
        { texts: t, pointer: at(624, 364) },
        { texts: t, pointer: at(624, 380) },
        { texts: t, pointer: at(518, 368) },
      ]).out,
    ).toEqual([["play"], ["play"], ["play"], ["play"], ["play"]]);
    // Off the grip sideways into the pill, past the text and its handles: the pill is the pointer's again.
    expect(run([{ texts: t, pointer: at(624, 347) }, { texts: t, pointer: at(500, 380) }]).out).toEqual([["play"], []]);
  });

  it("rule 6: a small caption under a pill by less than COVER_PX still gets a grip when it has no free spot (R5-REAL-1)", () => {
    const pills = PILLS.map((p) => p.rect);
    // 1280 × 720, Size 30: 13 px high, 7 px of it in the play pill (a graze), 6 px above it.
    const small = r(600, 642, 356, 369);
    expect(covers(pills[1], small)).toBe(false);
    // Above the text (it is higher than the pill's top): GRIP_GAP_PX over the text's top.
    expect(gripFor(small, pills)).toEqual({ dx: 0, dy: -GRIP_GAP_PX });
    // 1920 × 1080: 19.8 px high, 6 px in the pill; the strip above it is 11.8 px with the guard (< GRAB_H_PX): a grip.
    expect(gripFor(r(600, 667, 348.2, 368), pills)).not.toBeNull();
    // 0.4 px more strip (12.2 px): a free spot, no grip.
    expect(gripFor(r(600, 667, 347.8, 368), pills)).toBeNull();
    // A text that touches no pill never gets one, however small.
    expect(gripFor(r(600, 610, 340, 362), pills)).toBeNull();
    expect(touches(r(0, 10, 0, 10), r(10, 20, 0, 10))).toBe(false);
    expect(touches(r(0, 10, 0, 10), r(9.5, 20, 9.5, 10))).toBe(true);
    // With its grip, the graze counts as covering for the selected text (its handles under the pill
    // already did), so on the grip the play pill hides and the words under it can be seen and grabbed.
    const grip = r(606, 636, 330, 350);
    expect(coversText(pills[1], { rect: small, selected: true, grip })).toBe(true);
    expect(coversText(pills[1], { rect: small, selected: false, grip })).toBe(false);
    // A box over the grip alone covers the text that has it, and nothing without it.
    const onGrip = r(630, 700, 345, 352);
    expect(coversText(onGrip, { rect: small, selected: true, grip })).toBe(true);
    expect(coversText(onGrip, { rect: small, selected: true })).toBe(false);
    const t = [{ id: "x1", rect: small, selected: true, grip }];
    expect(run([{ texts: t, pointer: ABOVE }, { texts: t, pointer: at(621, 340) }, { texts: t, pointer: at(621, 366) }, { texts: t, pointer: ABOVE }]).out).toEqual([
      [],
      ["play"],
      ["play"],
      [],
    ]);
  });

  it("rule 6: a grip the frame's edge slid onto a pill that does not cover its text never lies under that pill (R5V-F1)", () => {
    // A caption in the play pill; its grip dragged right until the text stops, the grip sliding on over the tools pill.
    const inside = r(517, 731, 367, 395);
    const free = { id: "x1", rect: inside, selected: true, grip: r(609, 639, 336, 356) };
    const slid = { id: "x1", rect: inside, selected: true, grip: r(790, 820, 366, 386) };
    expect(covers(PILLS[2].rect, inside)).toBe(false);
    expect(coversText(PILLS[2].rect, slid)).toBe(true);
    const onSlid = at(805, 376);
    const { out } = run([
      { texts: [free], pointer: at(624, 346) },
      { texts: [slid], pointer: onSlid, active: "x1" },
      { texts: [slid], pointer: onSlid },
      { texts: [slid], pointer: at(808, 380) },
    ]);
    // During the drag and after the release the tools pill is hidden, so the grip under the pointer takes the click.
    expect(out).toEqual([["play"], ["play", "tools"], ["play", "tools"], ["play", "tools"]]);
    // Past the reach the latch lets go and the pills come back.
    expect(run([{ texts: [free], pointer: at(624, 346) }, { texts: [slid], pointer: onSlid, active: "x1" }, { texts: [slid], pointer: onSlid }, { texts: [slid], pointer: at(840, 300) }]).out.at(-1)).toEqual([]);
  });

  it("rule 6: from the grip to any part of a buried text, however far, the pills stay hidden (the review's R3-1 and R3-3)", () => {
    // A small caption low in the play pill: 24 px from the grip's bottom to the text's top.
    const low = r(560, 690, 380, 396);
    const spot = gripFor(low, PILLS.map((p) => p.rect));
    expect(spot).toEqual({ dx: 0, dy: 362 - GRIP_GAP_PX - 380 });
    const gripBox = r(625 - GRIP_W / 2, 625 + GRIP_W / 2, 356 - GRIP_H, 356);
    const t = [{ id: "x1", rect: low, selected: true, grip: gripBox }];
    // Straight down from the grip to the text's middle, a pixel at a time, then diagonally to each top handle.
    const down = Array.from({ length: 40 }, (_, i) => at(625, 346 + i));
    const { out } = run([{ texts: t, pointer: ABOVE }, ...down.map((pointer) => ({ texts: t, pointer }))]);
    expect(out.slice(1)).toEqual(down.map(() => ["play"]));
    for (const corner of [at(561, 381), at(689, 381)]) {
      const pts = path(at(625, 346), corner);
      const res = run(pts.map((pointer) => ({ texts: t, pointer }))).out;
      expect(res).toEqual(pts.map(() => ["play"]));
    }
    // Just under the text (its bottom handles' reach) still hidden; out to the side past the text and its handles: back.
    expect(run([{ texts: t, pointer: at(625, 346) }, { texts: t, pointer: at(625, 399) }]).out).toEqual([["play"], ["play"]]);
    expect(run([{ texts: t, pointer: at(625, 346) }, { texts: t, pointer: at(530, 390) }]).out).toEqual([["play"], []]);
  });

  it("rule 6: a caption under the tall volume pill gets its grip beside it over the low tools pill, not 100 px up (the review's R3-2)", () => {
    const cap2 = r(880, 915, 370, 395);
    const frame = r(398, 931, 100, 406);
    // Over the tools pill, clear of the volume pill by the guard: centre 858, bottom 6 px over the tools pill.
    const spot = gripFor(cap2, PILLS.map((p) => p.rect), frame);
    expect(spot).toEqual({ dx: 858 - 897.5, dy: 362 - GRIP_GAP_PX - 370 });
    // Without the frame, a spot right of the volume pill is nearer, but outside the frame it would be cut off.
    expect(gripFor(cap2, PILLS.map((p) => p.rect))?.dx).toBeGreaterThan(0);
    // From that grip into the caption and onto its handles: the volume pill stays hidden; out past them: back.
    const grip = r(843, 873, 336, 356);
    const t = [{ id: "x1", rect: cap2, selected: true, grip }];
    const pts = path(at(858, 346), at(914, 394));
    const { out } = run(pts.map((pointer) => ({ texts: t, pointer })));
    expect(out).toEqual(pts.map(() => ["volume"]));
    expect(run([{ texts: t, pointer: at(858, 346) }, { texts: t, pointer: at(897, 300) }]).out).toEqual([["volume"], []]);
  });

  it("gripFor keeps the grip inside the frame when it can, and nearest the text's centre on a tie", () => {
    // A caption under the play pill near the frame's left edge: the grip moves right to fit.
    const near = r(484, 520, 368, 396);
    const frame = r(495, 931, 100, 406);
    const spot = gripFor(near, PILLS.map((p) => p.rect), frame);
    expect(spot).not.toBeNull();
    expect(502 + (spot?.dx ?? 0) - GRIP_W / 2).toBeGreaterThanOrEqual(495);
    // No room in the frame at all: the nearest spot anyway.
    expect(gripFor(near, PILLS.map((p) => p.rect), r(0, 10, 0, 10))).toEqual({ dx: 0, dy: 362 - GRIP_GAP_PX - 368 });
  });

  it("exposed: whether some point of a box lies outside every other box", () => {
    expect(exposed(r(0, 10, 0, 10), [])).toBe(true);
    expect(exposed(r(0, 10, 0, 10), [r(0, 10, 0, 10)])).toBe(false);
    expect(exposed(r(0, 10, 0, 10), [r(0, 5, 0, 10), r(5, 10, 0, 10)])).toBe(false);
    expect(exposed(r(0, 10, 0, 10), [r(0, 5, 0, 10), r(6, 10, 0, 10)])).toBe(true);
    expect(exposed(r(0, 10, 0, 10), [r(0, 10, 0, 4), r(0, 10, 5, 10)])).toBe(true);
    expect(exposed(r(0, 10, 0, 10), [r(0, 10, 0, 4), r(0, 10, 5, 10)], 1)).toBe(false);
    // An empty box is its centre point.
    expect(exposed(r(5, 5, 5, 5), [r(0, 4, 0, 10)])).toBe(true);
    expect(exposed(r(5, 5, 5, 5), [r(0, 6, 0, 10)])).toBe(false);
    // Separate margins sideways and up and down.
    expect(exposed(r(0, 10, 0, 10), [r(0, 10, 0, 4), r(0, 10, 7, 10)], 0, 1)).toBe(true);
    expect(exposed(r(0, 10, 0, 10), [r(0, 10, 0, 4), r(0, 10, 7, 10)], 5, 2)).toBe(false);
  });

  it("a point in the preview's rounded corner but past its curve is outside it (R4-REAL-1)", () => {
    const panel = r(398, 936.8, 100, 414);
    // The review's release points, inside the box but outside the 18 px curve of the bottom-right corner.
    for (const [x, y] of [[936.3, 410], [934.8, 412], [932.8, 413], [926.8, 413]]) {
      expect(inBox(x, y, panel)).toBe(true);
      expect(inRounded(x, y, panel, 18)).toBe(false);
    }
    // Inside the curve, on a straight edge, and with no radius.
    expect(inRounded(930, 405, panel, 18)).toBe(true);
    expect(inRounded(936.8, 300, panel, 18)).toBe(true);
    expect(inRounded(936.3, 410, panel, 0)).toBe(true);
    expect(inRounded(940, 300, panel, 18)).toBe(false);
  });

  it("rule 6: while a text is dragged, resized or typed in, the pills that covered it stay hidden", () => {
    // Dragged up 40 px: it no longer covers the play pill, which stays hidden until the drag ends.
    const up = r(490, 770, 306, 356);
    const { out } = run([
      { texts: [cap(true)], pointer: ON_CAPTION_OFF_PILLS },
      { texts: [cap(true)], pointer: ON_CAPTION_OFF_PILLS, active: "x1" },
      { texts: [cap(true, up)], pointer: at(600, 314), active: "x1" },
      { texts: [cap(true, up)], pointer: at(600, 314) },
    ]);
    expect(out).toEqual([["play"], ["play"], ["play"], []]);
    // Typed in with the pointer away on the picture: still hidden.
    expect(run([{ texts: [cap(true)], pointer: ABOVE, active: "x1" }]).out).toEqual([["play"]]);
    // Dragged by its grip from inside the play pill: hidden for the whole drag, even over the pill.
    const inside = r(517, 731, 367, 395);
    const t = [{ id: "x1", rect: inside, selected: true, grip: r(610, 638, 338, 356) }];
    expect(run([{ texts: t, pointer: at(624, 347), active: "x1" }, { texts: t, pointer: PLAY_BTN, active: "x1" }]).out).toEqual([["play"], ["play"]]);
  });

  it("rule 7: an unselected text never hides a pill while the pointer is over the preview", () => {
    const texts = [cap(false)];
    expect(run([{ texts, pointer: ON_CAPTION_OFF_PILLS }, { texts, pointer: at(600, 380) }]).out).toEqual([[], []]);
  });

  it("rule 8: jiggling ±3 px across a text edge, a pill edge or a handle for 1.5 s toggles a pill at most twice", () => {
    const jiggle = (x: number, y: number, dx: number, dy: number) =>
      Array.from({ length: 90 }, (_, i) => at(x + (i % 2 ? dx : -dx), y + (i % 2 ? dy : -dy)));
    const sel = [cap(true)];
    const unsel = [cap(false)];
    const inside = [{ id: "x1", rect: r(517, 731, 367, 395), selected: true, grip: r(610, 638, 338, 356) }];
    const vol = [{ id: "x1", rect: r(860, 940, 300, 320), selected: true }];
    const volLow = [{ id: "x1", rect: r(822, 930, 329, 360), selected: true }];
    const cases: { texts: PillText[]; pts: { x: number; y: number }[] }[] = [
      // Across the selected caption's left edge, above the pills; the same after going into it.
      { texts: sel, pts: jiggle(490, 354, 3, 0) },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490, 354, 3, 0)] },
      // Across the line where the pointer lets go of it (its handle reach), after going into it.
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490 - TEXT_REACH_PX, 354, 3, 0)] },
      // Across its top-left corner, diagonally, before and after going into it.
      { texts: sel, pts: jiggle(490, 346, 3, 3) },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490, 346, 3, 3)] },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490 - TEXT_REACH_PX, 346 - TEXT_REACH_PX, 3, 3)] },
      // Across the play pill's top edge on the selected caption, before and after going into it, and
      // across the lines near it (the guard line above it, a few px inside it).
      ...[362 - PILL_GUARD_PX, 362, 362 + 1, 362 + 3, 362 + 4, 362 + 5].flatMap((y) => [
        { texts: sel, pts: jiggle(600, y, 0, 3) },
        { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(600, y, 0, 3)] },
      ]),
      // Across the play pill's right edge, on the caption.
      { texts: sel, pts: jiggle(764, 380, 3, 0) },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(764, 380, 3, 0)] },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(760, 380, 3, 0)] },
      // Across the edge of the bottom-left handle's room inside the play pill, after going into it.
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490 - TEXT_REACH_PX, 396, 3, 0)] },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490, 396 + TEXT_REACH_PX, 0, 3)] },
      // Across the caption's bottom edge inside the play pill, and its left edge inside it.
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(600, 396, 0, 3)] },
      { texts: sel, pts: [ON_CAPTION_OFF_PILLS, ...jiggle(490, 380, 3, 0)] },
      // Across the play pill's top edge just under a selected caption (a graze, then covering).
      { texts: [cap(true, r(490, 770, 330, 366))], pts: jiggle(600, 362, 0, 3) },
      // Across the edges of the grip of a text under the pills, and between the grip and the pill.
      { texts: inside, pts: jiggle(624, 338, 0, 3) },
      // Across the edge of the area between the grip and the text, inside the play pill.
      { texts: inside, pts: [at(624, 347), ...jiggle(517 - TEXT_REACH_PX, 364, 3, 0)] },
      { texts: inside, pts: jiggle(610, 347, 3, 0) },
      { texts: inside, pts: [at(624, 347), ...jiggle(624, 356, 0, 3)] },
      { texts: inside, pts: [at(624, 347), ...jiggle(624, 362, 0, 3)] },
      // Across a text's bottom edge just above the volume slider.
      { texts: vol, pts: [at(865, 310), ...jiggle(897, 320, 0, 3)] },
      // A text over the volume pill whose bottom edge is 2 px above the tools pill (which covers none of
      // it): across the tools pill's top edge, a line inside it and the text's reach line, after going
      // into the text (the browser battery's "tools top" case, 46 changes before).
      ...[362, 366, 360 + TEXT_REACH_PX].map((y) => ({ texts: volLow, pts: [at(850, 340), ...jiggle(870, y, 0, 3)] })),
      // The same with the caption unselected: nothing changes at all.
      { texts: unsel, pts: jiggle(490, 354, 3, 0) },
      { texts: unsel, pts: jiggle(600, 362, 0, 3) },
    ];
    for (const c of cases) {
      const { out } = run([{ texts: c.texts, pointer: ABOVE }, ...c.pts.map((pointer) => ({ texts: c.texts, pointer }))]);
      expect(changes(out)).toBeLessThanOrEqual(2);
    }
  });
});

describe("boxShare", () => {
  it("counts the handles' room on both sides, so a box pushed to the edge keeps its handles in the frame", () => {
    // A 100-px box in a 500-px frame: (100 + 12) / 500.
    expect(boxShare(100, 500)).toBeCloseTo((100 + 2 * HANDLE_ROOM) / 500, 12);
    // Pushed right: its right edge stops HANDLE_ROOM px before the frame's edge.
    const c = clampCentre(0.99, boxShare(100, 500));
    expect(c * 500 + 50).toBeCloseTo(500 - HANDLE_ROOM, 9);
  });

  it("an unmeasured frame gives 0 (no clamping)", () => {
    expect(boxShare(100, 0)).toBe(0);
  });
});
