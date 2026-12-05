import { describe, expect, it } from "vitest";
import type { ClipRow } from "../engine/types";
import { FADE_BOTTOM_PX, FADE_TOP_PX, addSoundAt, fmtNumber, libraryClips, parseHex, parseNumber, revealBy, scrollEdges, soundTrack, soundTracks, usedClips, wordsToCommit } from "./panels";
import { audio, media, proj, stdTracks, testCtx, track, vod1 } from "./model/testkit";

/** A clips.list row with only what the library reads changed. */
function row(id: string, rank: number | null, status: ClipRow["status"]): ClipRow {
  return { ...vod1().clips[0], id, rank, status };
}

describe("libraryClips", () => {
  it("lists kept clips first, then the rest, each by rank; deleted clips are left out", () => {
    const clips = [
      row("c5", 5, "candidate"),
      row("c3", 3, "kept"),
      row("c1", 1, "deleted"),
      row("c9", null, "candidate"),
      row("c2", 2, "exported"),
      row("c4", 4, "candidate"),
    ];
    expect(libraryClips(clips).map((c) => c.id)).toEqual(["c2", "c3", "c4", "c5", "c9"]);
  });

  it("does not change the list it was given", () => {
    const clips = [row("b", 2, "kept"), row("a", 1, "kept")];
    libraryClips(clips);
    expect(clips.map((c) => c.id)).toEqual(["b", "a"]);
  });
});

describe("usedClips / soundTrack / addSoundAt", () => {
  it("names the clips that have a media or a sound item on the timeline", () => {
    const p = proj([media("i1", "t1", 0, 30, "a"), audio("i2", "t3", 0, 30, "b"), media("i3", "t2", 60, 30, "c")]);
    expect([...usedClips(p, "media")].sort()).toEqual(["a", "c"]);
    expect([...usedClips(p, "audio")]).toEqual(["b"]);
  });

  it("puts a sound on AUDIO 1 at the playhead, or the next unlocked audio track", () => {
    const ctx = testCtx();
    const r = addSoundAt(proj([]), ctx, "b", 45.4);
    expect(r.id).toBe("i100");
    expect(r.project.items).toEqual([audio("i100", "t3", 45, 150, "b", 200)]);
    const locked = stdTracks().map((t) => (t.id === "t3" ? { ...t, locked: true } : t));
    expect(soundTrack(proj([], locked))?.id).toBe("t4");
    expect(addSoundAt(proj([], locked), ctx, "b", 0).project.items[0].trackId).toBe("t4");
  });

  it("never picks a hidden audio track: the sound goes to a visible one, or a new track (LOGIC-5)", () => {
    const ctx = testCtx();
    const hidden = stdTracks().map((t) => (t.id === "t3" ? { ...t, hidden: true } : t));
    expect(soundTrack(proj([], hidden))?.id).toBe("t4");
    expect(addSoundAt(proj([], hidden), ctx, "b", 0).project.items[0].trackId).toBe("t4");
    const allHidden = stdTracks().map((t) => (t.kind === "audio" ? { ...t, hidden: true } : t));
    expect(soundTracks(proj([], allHidden))).toEqual([]);
    const r = addSoundAt(proj([], allHidden), ctx, "b", 0);
    const added = r.project.tracks.find((t) => t.id === r.project.items[0].trackId);
    expect(added).toMatchObject({ kind: "audio", hidden: false, locked: false });
    expect(r.project.tracks).toHaveLength(stdTracks().length + 1);
  });

  it("starts the sound at the playhead: a busy AUDIO 1 there sends it to the next free track (LOGIC-5)", () => {
    const ctx = testCtx();
    // AUDIO 1 (t3) holds a sound over frames 0 to 300; the new one is asked at frame 45.
    const busy = proj([audio("i1", "t3", 0, 300, "a")]);
    const r = addSoundAt(busy, ctx, "b", 45);
    const it = r.project.items.find((x) => x.id === r.id);
    expect(it).toMatchObject({ trackId: "t4", start: 45 });
    // Both audio tracks busy there: a new AUDIO track, still at frame 45.
    const full = proj([audio("i1", "t3", 0, 300, "a"), audio("i2", "t4", 0, 300, "c")]);
    const r2 = addSoundAt(full, ctx, "b", 45);
    const it2 = r2.project.items.find((x) => x.id === r2.id);
    expect(it2?.start).toBe(45);
    expect(["t3", "t4"]).not.toContain(it2?.trackId);
    expect(r2.project.tracks.filter((t) => t.kind === "audio")).toHaveLength(3);
  });

  it("adds an audio track when there is none, in the same change", () => {
    const p = proj([], [track("t1", "media", 1, { main: true })]);
    const r = addSoundAt(p, testCtx(), "a", 0);
    expect(r.project.tracks.map((t) => t.kind)).toEqual(["media", "audio"]);
    expect(r.project.items).toHaveLength(1);
  });

  it("changes nothing for an unknown clip", () => {
    const p = proj([]);
    expect(addSoundAt(p, testCtx(), "nope", 0)).toEqual({ project: p, id: null });
  });
});

describe("parseNumber / parseHex / fmtNumber", () => {
  it("reads typed numbers in both languages", () => {
    expect(parseNumber("1.5")).toBe(1.5);
    expect(parseNumber(" 1,5 ")).toBe(1.5);
    expect(parseNumber("٢٫٥")).toBe(2.5);
    expect(parseNumber("۱۲")).toBe(12);
    expect(parseNumber("100%")).toBe(100);
    expect(parseNumber("2×")).toBe(2);
    expect(parseNumber("−3")).toBe(-3);
    expect(parseNumber(".5")).toBe(0.5);
    for (const bad of ["", "-", "1.2.3", "abc", "1e3", "Infinity"]) expect(parseNumber(bad), bad).toBeNull();
  });

  it("reads hex colours with or without #", () => {
    expect(parseHex("5bff93")).toBe("#5BFF93");
    expect(parseHex("#000000")).toBe("#000000");
    expect(parseHex("#fff")).toBeNull();
    expect(parseHex("zzzzzz")).toBeNull();
  });

  it("writes numbers without trailing zeros", () => {
    expect(fmtNumber(1.5)).toBe("1.5");
    expect(fmtNumber(100)).toBe("100");
    expect(fmtNumber(0.333333)).toBe("0.33");
    expect(fmtNumber(1.25, 1)).toBe("1.3");
  });
});

describe("wordsToCommit", () => {
  it("keeps typed words as they are, line breaks and spaces included", () => {
    expect(wordsToCommit("GG EZ")).toBe("GG EZ");
    expect(wordsToCommit(" two\nlines ")).toBe(" two\nlines ");
    expect(wordsToCommit("لا تستسلم")).toBe("لا تستسلم");
  });

  it("refuses an emptied text: nothing, spaces or only line breaks (BROWSER-7)", () => {
    expect(wordsToCommit("")).toBeNull();
    expect(wordsToCommit("   ")).toBeNull();
    expect(wordsToCommit("\n")).toBeNull();
    expect(wordsToCommit(" \n\t ")).toBeNull();
  });
});

describe("scrollEdges (DESIGN-6)", () => {
  it("says there is more below when the Text Setting runs past the inspector (1280 × 800: 303 in 256)", () => {
    expect(scrollEdges(0, 303, 256)).toEqual({ above: false, below: true });
    expect(scrollEdges(20, 303, 256)).toEqual({ above: true, below: true });
    expect(scrollEdges(47, 303, 256)).toEqual({ above: true, below: false });
  });

  it("everything fits: neither; a fractional pixel is not more", () => {
    expect(scrollEdges(0, 240, 256)).toEqual({ above: false, below: false });
    expect(scrollEdges(0, 256.6, 256)).toEqual({ above: false, below: false });
    expect(scrollEdges(0.5, 300, 299.5)).toEqual({ above: false, below: false });
  });

  it("an unmeasured box has neither", () => {
    expect(scrollEdges(0, 0, 0)).toEqual({ above: false, below: false });
    expect(scrollEdges(0, 300, 0)).toEqual({ above: false, below: false });
    expect(scrollEdges(Number.NaN, 300, Number.NaN)).toEqual({ above: false, below: false });
  });
});

describe("revealBy (V2-D1)", () => {
  it("scrolls a field reached by Tab out of the bottom fade, clear of it", () => {
    // The 1280 × 800 Clip Setting's Volume field, 30 px tall, its bottom 10 px into a 245-px box's fade.
    const h = 245;
    const top = h - FADE_BOTTOM_PX - 20;
    expect(revealBy(top, top + 30, h)).toBe(14);
    // Then it sits clear: nothing more to do.
    expect(revealBy(top - 14, top + 16, h)).toBe(0);
  });

  it("scrolls a field under the top fade down into view", () => {
    expect(revealBy(5, 35, 245)).toBe(5 - (FADE_TOP_PX + 2));
    expect(revealBy(-40, -10, 245)).toBe(-40 - (FADE_TOP_PX + 2));
  });

  it("a field already clear of both fades stays put", () => {
    expect(revealBy(FADE_TOP_PX + 2, 120, 245)).toBe(0);
    expect(revealBy(150, 245 - FADE_BOTTOM_PX - 4, 245)).toBe(0);
  });

  it("a field taller than the room between the fades gets its top shown", () => {
    expect(revealBy(100, 400, 245)).toBe(100 - (FADE_TOP_PX + 2));
  });
});
