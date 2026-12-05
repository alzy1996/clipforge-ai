import { describe, expect, it } from "vitest";
import type { ClipRow } from "../../engine/types";
import { buildProject, buildSources, sourceName, validateProject } from "./build";
import { addText, duplicateItems, projectFrames, srcLenOf } from "./ops";
import { secToFrames } from "./time";
import { get, lane, media, problems, proj, stdTracks, testCtx, text, track, vod1, vod1Project } from "./testkit";
import { DEFAULT_TEXT_STYLE, MIN_ITEM_FRAMES, SOURCE_PAD_S, type MediaItem, type Project, type TextItem } from "./types";

const finalIn = (c: ClipRow) => c.user_in_s ?? c.in_s;
const finalOut = (c: ClipRow) => c.user_out_s ?? c.out_s;

describe("sourceName", () => {
  it("is kind + two-digit rank, like the reference's file names", () => {
    expect(sourceName("funny", 1)).toBe("Funny_01");
    expect(sourceName("skill", 2)).toBe("Skill_02");
    expect(sourceName("mark", 3)).toBe("Mark_03");
    expect(sourceName("skill", 12)).toBe("Skill_12");
    expect(sourceName("funny", 100)).toBe("Funny_100");
    expect(sourceName("funny", null)).toBe("Funny");
  });
});

describe("buildSources", () => {
  it("VOD #1: every clip, final span, window padded by 10 s", () => {
    const { vod, clips } = vod1();
    const s = buildSources(clips, vod.duration_s);
    expect(Object.keys(s)).toHaveLength(clips.length);
    for (const c of clips) {
      expect(s[c.id]).toEqual({
        clipId: c.id,
        name: sourceName(c.kind, c.rank),
        kind: "clip",
        clipKind: c.kind,
        rank: c.rank,
        inS: c.in_s,
        outS: c.out_s,
        min: Math.max(0, c.in_s - SOURCE_PAD_S),
        max: Math.min(vod.duration_s, c.out_s + SOURCE_PAD_S),
      });
    }
    // Rank 7 (funny, 16.0 → 36.0 s) is "Funny_07" with window 6 … 46.
    const r7 = clips.find((c) => c.rank === 7);
    expect(r7 && s[r7.id]).toMatchObject({ name: "Funny_07", min: 6, max: 46 });
  });

  it("uses the user's trims first and clamps the window to [0, vod duration]", () => {
    const { vod, clips } = vod1();
    const [a, b, c] = clips;
    a.user_in_s = 2005;
    a.user_out_s = 2010.5;
    b.in_s = 4;
    b.user_in_s = null;
    c.out_s = vod.duration_s - 3;
    c.user_out_s = null;
    const s = buildSources([a, b, c], vod.duration_s);
    expect(s[a.id]).toMatchObject({ inS: 2005, outS: 2010.5, min: 1995, max: 2020.5 });
    expect(s[b.id].min).toBe(0);
    expect(s[c.id].max).toBe(vod.duration_s);
  });

  it("an unknown VOD duration only pads (no cap)", () => {
    const { clips } = vod1();
    for (const d of [0, Number.NaN, -1]) {
      const s = buildSources(clips.slice(0, 1), d);
      expect(s[clips[0].id].max).toBe(finalOut(clips[0]) + SOURCE_PAD_S);
    }
  });
});

describe("buildProject", () => {
  it("VOD #1: the 10 kept clips in rank order, packed on MEDIA 1", () => {
    const { vod, clips } = vod1();
    const { project: p, ctx } = vod1Project();
    const kept = clips.filter((c) => c.status === "kept" || c.status === "exported").sort((x, y) => (x.rank ?? 0) - (y.rank ?? 0));
    expect(kept).toHaveLength(10);

    expect(p).toMatchObject({ v: 4, jobId: "j_4968e5f1a9ef", vodId: vod.id, fps: 30, aspect: "16x9" });
    expect(p.tracks).toEqual([
      { id: "t1", kind: "media", n: 1, main: true, hidden: false, locked: false },
      { id: "t2", kind: "audio", n: 1, main: false, hidden: false, locked: false },
      { id: "t3", kind: "text", n: 1, main: false, hidden: false, locked: false },
    ]);
    expect(p.items.map((it) => it.id)).toEqual(kept.map((_, i) => `i${i + 4}`));
    expect(p.nextId).toBe(14);

    let t = 0;
    p.items.forEach((it, i) => {
      const c = kept[i];
      const dur = secToFrames(finalOut(c) - finalIn(c), 30);
      expect(it).toEqual({
        id: `i${i + 4}`,
        kind: "media",
        trackId: "t1",
        start: t,
        dur,
        clipId: c.id,
        srcIn: finalIn(c),
        srcLen: srcLenOf(dur, 30, 1),
        speed: 1,
        volume: 1,
        muted: false,
      });
      t += dur;
    });
    // Total length: the sum of the fixture's spans (7661 frames ≈ 255.4 s).
    const totalS = kept.reduce((s, c) => s + finalOut(c) - finalIn(c), 0);
    expect(projectFrames(p)).toBe(t);
    expect(Math.abs(projectFrames(p) / 30 - totalS)).toBeLessThan(10 / 30);
    expect(projectFrames(p)).toBe(7661);
    expect(problems(p, ctx)).toEqual([]);
  });

  it("skips candidates and deleted clips, keeps exported ones, puts unranked last", () => {
    const { vod, clips } = vod1();
    clips[0].status = "candidate";
    clips[1].status = "deleted";
    clips[2].status = "exported";
    clips[3].rank = null;
    const sources = buildSources(clips, vod.duration_s);
    const p = buildProject({ jobId: "j", vodId: vod.id, fps: 30, clips, sources });
    const order = p.items.map((it) => (it as MediaItem).clipId);
    expect(order).toHaveLength(8);
    expect(order).not.toContain(clips[0].id);
    expect(order).not.toContain(clips[1].id);
    expect(order[0]).toBe(clips[2].id);
    expect(order[order.length - 1]).toBe(clips[3].id);
    expect(problems(p, { sources })).toEqual([]);
  });

  it("a kept clip missing from the sources is left out; no clips → empty MEDIA 1", () => {
    const { vod, clips } = vod1();
    const sources = buildSources(clips.slice(1), vod.duration_s);
    const p = buildProject({ jobId: "j", vodId: vod.id, fps: 30, clips, sources });
    expect(p.items).toHaveLength(9);
    const empty = buildProject({ jobId: "j", vodId: vod.id, fps: 30, clips: [], sources: {} });
    expect(empty.items).toEqual([]);
    expect(empty.tracks).toHaveLength(3);
    expect(empty.nextId).toBe(4);
  });

  it("is deterministic", () => {
    expect(vod1Project().project).toEqual(vod1Project().project);
  });
});

describe("validateProject", () => {
  const ctx = testCtx();
  const good = (): Project =>
    proj([
      media("i1", "t1", 0, 300, "a", 100),
      media("i2", "t1", 300, 150, "b", 200),
      media("i3", "t2", 30, 60, "a", 102),
      text("i4", "t5", 0, 90),
    ]);
  const roundTrip = (p: unknown) => validateProject(JSON.parse(JSON.stringify(p)), ctx);

  it("a legal project comes back equal", () => {
    expect(roundTrip(good())).toEqual(good());
    const { project, ctx: vctx } = vod1Project();
    expect(validateProject(JSON.parse(JSON.stringify(project)), vctx)).toEqual(project);
  });

  it("garbage is null and never throws", () => {
    const bad: unknown[] = [null, undefined, 0, 42, "project", [], true, () => 1, { v: 1 }];
    for (const x of bad) expect(validateProject(x, ctx)).toBeNull();
    const hostile = {
      get v(): number {
        throw new Error("boom");
      },
    };
    expect(() => validateProject(hostile, ctx)).not.toThrow();
    expect(validateProject(hostile, ctx)).toBeNull();
  });

  it("wrong version, job, fps or aspect → null", () => {
    const g = good();
    expect(roundTrip({ ...g, v: 5 })).toBeNull();
    expect(roundTrip({ ...g, v: 2.5 })).toBeNull();
    expect(roundTrip({ ...g, v: 0 })).toBeNull();
    expect(roundTrip({ ...g, v: "1" })).toBeNull();
    expect(roundTrip({ ...g, jobId: "" })).toBeNull();
    expect(roundTrip({ ...g, jobId: 7 })).toBeNull();
    expect(roundTrip({ ...g, vodId: null })).toBeNull();
    expect(roundTrip({ ...g, fps: 0 })).toBeNull();
    expect(roundTrip({ ...g, fps: -30 })).toBeNull();
    expect(validateProject({ ...g, fps: Number.NaN }, ctx)).toBeNull();
    expect(roundTrip({ ...g, fps: "30" })).toBeNull();
    expect(roundTrip({ ...g, aspect: "4x3" })).toBeNull();
    expect(roundTrip({ ...g, tracks: {} })).toBeNull();
    expect(roundTrip({ ...g, items: null })).toBeNull();
  });

  it("bad tracks → null: field types, repeated ids or numbers, main count, main kind", () => {
    const g = good();
    const withTracks = (tracks: unknown[]) => roundTrip({ ...g, tracks });
    const ok = stdTracks();
    expect(withTracks([...ok.slice(1), { ...ok[0], hidden: "no" }])).toBeNull();
    expect(withTracks([{ ...ok[0], kind: "video" }, ...ok.slice(1)])).toBeNull();
    expect(withTracks([{ ...ok[0], n: 0 }, ...ok.slice(1)])).toBeNull();
    expect(withTracks([{ ...ok[0], n: 1.5 }, ...ok.slice(1)])).toBeNull();
    expect(withTracks([{ ...ok[0], id: "" }, ...ok.slice(1)])).toBeNull();
    expect(withTracks([...ok, track("t1", "text", 3)])).toBeNull();
    expect(withTracks([...ok, track("t9", "audio", 1)])).toBeNull();
    expect(withTracks([{ ...ok[0], main: false }, ...ok.slice(1)])).toBeNull();
    expect(withTracks([...ok, track("t9", "media", 3, { main: true })])).toBeNull();
    expect(withTracks([track("t1", "media", 1), track("t3", "audio", 1, { main: true })])).toBeNull();
    expect(withTracks(["t1"])).toBeNull();
  });

  it("sorts tracks into display order (media, audio, text; by number)", () => {
    const g = good();
    const shuffled = [...g.tracks].reverse();
    expect(roundTrip({ ...g, tracks: shuffled })?.tracks.map((t) => t.id)).toEqual(g.tracks.map((t) => t.id));
  });

  it("drops items with an unknown clip or track, a wrong kind, a bad shape or NaN position", () => {
    const g = good();
    const extra = [
      media("i10", "t2", 500, 30, "zzz", 100),
      media("i11", "t404", 500, 30),
      media("i12", "t3", 500, 30),
      text("i13", "t2", 500, 30),
      { ...media("i14", "t2", 500, 30), start: Number.NaN },
      { ...media("i15", "t2", 500, 30), dur: "30" },
      { ...media("i16", "t2", 500, 30), srcIn: null },
      { ...text("i17", "t5", 500, 30), text: 5 },
      { ...media("i18", "t2", 500, 30), id: 18 },
      { ...media("i19", "t2", 500, 30), kind: "video" },
      media("i1", "t2", 700, 30),
      media("t5", "t2", 800, 30),
      "item",
      null,
    ];
    const p = validateProject({ ...g, items: [...g.items, ...extra] }, ctx);
    expect(p?.items.map((it) => it.id)).toEqual(["i1", "i2", "i3", "i4"]);
    expect(p && problems(p, ctx)).toEqual([]);
  });

  it("clamps numbers into legal ranges", () => {
    const g = good();
    const items = [
      media("i1", "t1", 0, 300, "a", 50, { speed: 9, volume: 7, muted: "yes" as unknown as boolean }),
      media("i2", "t2", -40, 3.4, "b", 214.99),
      { ...media("i3", "t2", 600, 9000, "a", 119, { speed: 0.01 }), volume: Number.NaN },
      { ...media("i5", "t3", 0, 30, "a", 100), kind: "audio", speed: 3 },
      text("i4", "t5", 12.6, 90, {
        x: 4,
        y: -1,
        text: "x".repeat(800),
        style: { ...DEFAULT_TEXT_STYLE, size: 9999, color: "red", border: "#abcdef", lineHeight: 0.1, weight: 500 as 400 },
      }),
    ];
    const p = validateProject({ ...g, items }, ctx);
    expect(p).not.toBeNull();
    if (!p) return;
    expect(problems(p, ctx)).toEqual([]);
    const i1 = get(p, "i1") as MediaItem;
    // srcIn 50 is before window "a" (90 … 120) → 90; speed 9 → 4; volume 7 → 2; muted only if true.
    expect(i1).toMatchObject({ srcIn: 90, speed: 4, volume: 2, muted: false });
    expect(i1.dur).toBe(225); // 30 s of window left at 4× = 7.5 s → 225 frames
    const i2 = get(p, "i2") as MediaItem;
    // start ≥ 0, dur ≥ 6, srcIn ≤ window max − 6 frames.
    expect(i2).toMatchObject({ start: 0, dur: MIN_ITEM_FRAMES, srcIn: 214.8 });
    const i3 = get(p, "i3") as MediaItem;
    expect(i3).toMatchObject({ speed: 0.25, volume: 1, srcIn: 119 });
    expect(i3.dur).toBe(120); // 1 s left at 0.25× = 4 s
    expect(get(p, "i5")).toMatchObject({ kind: "audio", speed: 1 });
    const i4 = get(p, "i4") as TextItem;
    expect(i4).toMatchObject({ start: 13, x: 1, y: 0 });
    expect(i4.text).toHaveLength(500);
    expect(i4.style).toEqual({ ...DEFAULT_TEXT_STYLE, size: 400, border: "#ABCDEF", lineHeight: 0.6 });
  });

  it("a text item with no style gets the default style and position", () => {
    const g = good();
    const raw = { id: "i4", kind: "text", trackId: "t5", start: 0, dur: 90, text: "مرحبا" };
    const p = validateProject({ ...g, items: [raw] }, ctx);
    expect(p?.items[0]).toEqual({ ...raw, style: DEFAULT_TEXT_STYLE, x: 0.5, y: 0.25, animIn: null, animOut: null, wordAt: null, at916: null });
  });

  it("pushes overlapping items on free tracks apart and repacks the main track", () => {
    const g = good();
    const items = [
      media("i1", "t1", 900, 300, "a", 100),
      media("i2", "t1", 50, 150, "b", 200),
      media("i3", "t2", 0, 60, "a", 100),
      media("i5", "t2", 30, 60, "a", 100),
      media("i6", "t2", 40, 60, "b", 200),
      text("i4", "t5", 0, 90),
      text("i7", "t5", 89, 90),
    ];
    const p = validateProject({ ...g, items }, ctx);
    expect(p).not.toBeNull();
    if (!p) return;
    expect(lane(p, "t1")).toEqual([
      ["i2", 0, 150],
      ["i1", 150, 300],
    ]);
    expect(lane(p, "t2")).toEqual([
      ["i3", 0, 60],
      ["i5", 60, 60],
      ["i6", 120, 60],
    ]);
    expect(lane(p, "t5")).toEqual([
      ["i4", 0, 90],
      ["i7", 90, 90],
    ]);
    expect(problems(p, ctx)).toEqual([]);
  });

  it("moves nextId past every id in use", () => {
    const g = good();
    expect(roundTrip({ ...g, nextId: 2 })?.nextId).toBe(7);
    expect(roundTrip({ ...g, nextId: "x" })?.nextId).toBe(7);
    expect(roundTrip({ ...g, nextId: 250 })?.nextId).toBe(250);
  });

  it("ids and nextId stay safe integers: a damaged id is dropped, a huge nextId is not kept (PERSIST-4)", () => {
    const g = good();
    const huge = roundTrip({ ...g, items: [...g.items, { ...text("i99999999999999999999", "t6", 0, 90) }] });
    expect(huge?.items.map((it) => it.id)).toEqual(["i1", "i2", "i3", "i4"]);
    expect(huge?.nextId).toBe(100);
    for (const nextId of [1e308, 1e21, 2 ** 53, 1_000_000_001]) {
      const p = roundTrip({ ...g, nextId });
      expect(p?.nextId, String(nextId)).toBe(7); // past the ids in use
      expect(p && problems(p, ctx), String(nextId)).toEqual([]);
      // New ids stay unique after adds and a duplicate (1e308 once gave two items "i1e+308").
      let q = p as Project;
      q = addText(q, 0, "a").project;
      q = addText(q, 0, "b").project;
      q = duplicateItems(q, ctx, q.items.map((it) => it.id)).project;
      expect(new Set(q.items.map((it) => it.id)).size).toBe(q.items.length);
      expect(problems(q, ctx)).toEqual([]);
    }
    expect(roundTrip({ ...g, nextId: 1_000_000_000 })?.nextId).toBe(1_000_000_000); // the most a project may use
    // A track whose id or number is that big makes the shape wrong.
    expect(roundTrip({ ...g, tracks: [...g.tracks, track("t99999999999999999999", "audio", 3)] })).toBeNull();
    expect(roundTrip({ ...g, tracks: [...g.tracks, track("t7", "audio", 2 ** 53)] })).toBeNull();
  });

  it("items on a locked or hidden track are kept as they are", () => {
    const g = good();
    const tracks = g.tracks.map((t) => (t.id === "t2" ? { ...t, locked: true, hidden: true } : t));
    const p = roundTrip({ ...g, tracks });
    expect(p?.tracks.find((t) => t.id === "t2")).toMatchObject({ locked: true, hidden: true });
    expect(p && get(p, "i3")).toEqual(get(g, "i3"));
  });
});
