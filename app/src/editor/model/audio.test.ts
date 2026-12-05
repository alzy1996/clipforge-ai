/** T5 audio model (docs/05 §9.2): gainAt, the duck envelope, fades, volume lines, split / trim, missing assets, duck default. */
import { describe, expect, it } from "vitest";
import type { VodRow } from "../../engine/types";
import {
  DUCK,
  MUSIC,
  addAsset,
  catalogSfx,
  dbToGain,
  defaultMusicDb,
  defaultSfxDb,
  duckEnvelope,
  duckFromSpeech,
  envDbAt,
  fitFades,
  gainAt,
  gainEnvelope,
  isMissing,
  missingIds,
  moveVolPoint,
  normVol,
  removeVolPoint,
  setAudio,
  setVolLine,
  setVolPoint,
  speechFrames,
  splitVol,
  volDbAt,
} from "./audio";
import { validateProject, vodInfoOf } from "./build";
import { setSpeed, splitItems, trimItem } from "./ops";
import { audio, get, media, problems, proj, src, testCtx, trans, vod1, withAssets } from "./testkit";
import { settle } from "./transitions";
import type { AudioItem, Ctx, Project } from "./types";

const Q = Math.SQRT1_2; // sin(π/4) = cos(π/4)
const song = (more: Partial<AudioItem> = {}) => audio("i10", "t3", 0, 300, "song", 0, { origin: "file", ...more });

/** MEDIA 1: "a" 10 s (0 … 300) at speed 1; AUDIO 1: the song. Speech at VOD 102 … 104 s = frames 60 … 120. */
function scene(more: Partial<AudioItem> = {}, ctxMore: Partial<Ctx> = {}): { p: Project; ctx: Ctx } {
  const ctx: Ctx = { ...withAssets(testCtx()), speech: [{ t0: 102, t1: 104 }], ...ctxMore };
  return { p: proj([media("i1", "t1", 0, 300, "a", 100), song(more)]), ctx };
}

describe("catalog", () => {
  it("music bed −12 LU (−30 … +6 dB), duck −12 dB, attack 0.15 s, release 0.4 s, 4 SFX × 3", () => {
    expect(MUSIC).toMatchObject({ bedLu: -12, gain_min_db: -30, gain_max_db: 6 });
    expect(DUCK).toMatchObject({ db: -12, attack_s: 0.15, release_s: 0.4 });
    expect(catalogSfx().map((a) => a.id)).toEqual(["whoosh", "hit", "riser", "boom"].flatMap((k) => [1, 2, 3].map((v) => `${k}_${v}`)));
    expect(catalogSfx().find((a) => a.id === "riser_2")).toMatchObject({ kind: "sfx", media: "audio", duration: 2 });
  });
});

describe("default music level", () => {
  it("gain = clamp((L_game − 12) − L_music, −30, +6) dB; unknown loudness → 0 dB", () => {
    expect(defaultMusicDb(-20, -14)).toBe(-18);
    expect(defaultMusicDb(-10, -40)).toBe(6);
    expect(defaultMusicDb(-50, -5)).toBe(-30);
    expect(defaultMusicDb(null, -14)).toBe(0);
    expect(defaultMusicDb(-20, undefined)).toBe(0);
  });
});

describe("default SFX level", () => {
  it("gain = clamp((L_game + relLu 0) − L_sfx, −30, +6) dB; unknown loudness → volume 1", () => {
    expect(defaultSfxDb(-31.8, -15)).toBeCloseTo(-16.8, 9); // VOD #1's quiet game: the SFX lands at its level
    expect(defaultSfxDb(-10, -40)).toBe(6);
    expect(defaultSfxDb(-60, -10)).toBe(-30);
    expect(defaultSfxDb(null, -15)).toBe(0);
    expect(defaultSfxDb(-20, null)).toBe(0);
    const p = proj([media("i1", "t1", 0, 300)]);
    const sfx = catalogSfx().map((a) => (a.id === "whoosh_1" ? { ...a, lufs: -15 } : a));
    const ctx: Ctx = { ...withAssets(testCtx(), sfx), loudness: -31.8 };
    const r = addAsset(p, ctx, "whoosh_1", 0);
    expect((get(r.project, r.id!) as AudioItem).volume).toBeCloseTo(dbToGain(-16.8), 6);
    const u = addAsset(p, { ...ctx, loudness: null }, "whoosh_1", 0);
    expect((get(u.project, u.id!) as AudioItem).volume).toBe(1);
  });
});

describe("duck envelope", () => {
  it("one long span: down 12 dB over 0.15 s from the onset, back over 0.4 s after it (30 fps: 4.5 / 12 frames)", () => {
    expect(duckFromSpeech([[60, 120]], 30)).toEqual([
      { f: 60, db: 0 },
      { f: 64.5, db: -12 },
      { f: 120, db: -12 },
      { f: 132, db: 0 },
    ]);
  });

  it("a span shorter than the attack only gets part way; a gap shorter than the release does not reach 0", () => {
    expect(duckFromSpeech([[60, 63]], 30)).toEqual([
      { f: 60, db: 0 },
      { f: 63, db: -8 },
      { f: 71, db: 0 },
    ]);
    expect(duckFromSpeech([[60, 120], [126, 200]], 30)).toEqual([
      { f: 60, db: 0 },
      { f: 64.5, db: -12 },
      { f: 120, db: -12 },
      { f: 126, db: -6 },
      { f: 128.25, db: -12 },
      { f: 200, db: -12 },
      { f: 212, db: 0 },
    ]);
    expect(duckFromSpeech([], 30)).toEqual([]);
  });

  it("linear in dB between breakpoints, 0 dB outside", () => {
    const env = duckFromSpeech([[60, 120]], 30);
    expect(envDbAt(env, 0)).toBe(0);
    expect(envDbAt(env, 62.25)).toBeCloseTo(-6, 12);
    expect(envDbAt(env, 126)).toBeCloseTo(-6, 12);
    expect(envDbAt(env, 500)).toBe(0);
  });

  it("speech is mapped through the heard clip sounds; a sped, muted or hidden clip carries no voice", () => {
    const { p, ctx } = scene();
    expect(speechFrames(p, ctx)).toEqual([[60, 120]]);
    expect(duckEnvelope(p, ctx)).toEqual(duckFromSpeech([[60, 120]], 30));
    const sped = setSpeed(p, ctx, "i1", 2);
    expect(speechFrames(sped, ctx)).toEqual([]);
    const muted = { ...p, items: p.items.map((it) => (it.id === "i1" ? { ...it, muted: true } : it)) };
    expect(speechFrames(muted, ctx)).toEqual([]);
    const hidden = { ...p, tracks: p.tracks.map((t) => (t.id === "t1" ? { ...t, hidden: true } : t)) };
    expect(speechFrames(hidden, ctx)).toEqual([]);
    // A music file's own sound is never "voice".
    expect(speechFrames(p, { ...ctx, speech: [{ t0: 0, t1: 5 }] })).toEqual([]);
  });
});

describe("gainAt = volume × line × fades × duck × crossfade", () => {
  it("volume and duck: −12 dB under speech, half way down mid-attack", () => {
    const { p, ctx } = scene({ volume: 0.5, duck: true });
    const it = get(p, "i10");
    expect(gainAt(p, ctx, it, 10)).toBeCloseTo(0.5, 12);
    expect(gainAt(p, ctx, it, 90)).toBeCloseTo(0.5 * dbToGain(-12), 12);
    expect(gainAt(p, ctx, it, 62.25)).toBeCloseTo(0.5 * dbToGain(-6), 12);
    // Not ducked: the voice does not change it.
    const { p: q } = scene({ volume: 0.5 });
    expect(gainAt(q, ctx, get(q, "i10"), 90)).toBeCloseTo(0.5, 12);
  });

  it("fades are equal power over the item's own frames", () => {
    const { p, ctx } = scene({ fadeIn: 30, fadeOut: 60 });
    const it = get(p, "i10");
    expect(gainAt(p, ctx, it, 0)).toBe(0);
    expect(gainAt(p, ctx, it, 15)).toBeCloseTo(Q, 12);
    expect(gainAt(p, ctx, it, 100)).toBeCloseTo(1, 12);
    expect(gainAt(p, ctx, it, 270)).toBeCloseTo(Q, 12);
    expect(gainAt(p, ctx, it, 300)).toBe(0); // past its end
  });

  it("the volume line is linear in dB and held outside its points", () => {
    const { p, ctx } = scene({ vol: [{ at: 0, gainDb: 0 }, { at: 100, gainDb: -20 }] });
    const it = get(p, "i10");
    expect(gainAt(p, ctx, it, 50)).toBeCloseTo(dbToGain(-10), 12);
    expect(gainAt(p, ctx, it, 250)).toBeCloseTo(dbToGain(-20), 12);
    expect(volDbAt(undefined, 5)).toBe(0);
  });

  it("all parts multiply", () => {
    const { p, ctx } = scene({ volume: 0.8, duck: true, fadeIn: 30, vol: [{ at: 0, gainDb: -6 }] });
    expect(gainAt(p, ctx, get(p, "i10"), 15)).toBeCloseTo(0.8 * dbToGain(-6) * Q, 12);
    expect(gainAt(p, ctx, get(p, "i10"), 90)).toBeCloseTo(0.8 * dbToGain(-18), 12);
  });

  it("transition crossfade: a fades out, b fades in, both heard over the window", () => {
    const ctx = testCtx();
    const p = proj([media("i1", "t1", 0, 300, "a", 100), media("i2", "t1", 300, 150, "b", 200)], undefined, 100, { transitions: [trans("x5", "i1", 15)] });
    expect(settle(p, ctx).dropped).toEqual([]);
    // Window 293 … 308.
    expect(gainAt(p, ctx, get(p, "i1"), 300.5)).toBeCloseTo(Q, 12);
    expect(gainAt(p, ctx, get(p, "i2"), 300.5)).toBeCloseTo(Q, 12);
    expect(gainAt(p, ctx, get(p, "i1"), 305)).toBeCloseTo(Math.cos(0.4 * Math.PI), 12);
    expect(gainAt(p, ctx, get(p, "i1"), 308)).toBe(0);
    expect(gainAt(p, ctx, get(p, "i2"), 292)).toBe(0);
    expect(gainAt(p, ctx, get(p, "i1"), 100)).toBe(1);
    // An edge fade in from black: the first item's sound comes in with the picture.
    const e = { ...p, fadeIn: 30 };
    expect(gainAt(e, ctx, get(e, "i1"), 15)).toBeCloseTo(Q, 12);
  });

  it("silent: muted, hidden track, missing file, not a sound", () => {
    const { p, ctx } = scene({ muted: true });
    expect(gainAt(p, ctx, get(p, "i10"), 10)).toBe(0);
    const { p: h } = scene();
    const hidden = { ...h, tracks: h.tracks.map((t) => (t.id === "t3" ? { ...t, hidden: true } : t)) };
    expect(gainAt(hidden, ctx, get(hidden, "i10"), 10)).toBe(0);
    const gone = proj([audio("i10", "t3", 0, 300, "gone", 0, { origin: "file" })]);
    expect(gainAt(gone, ctx, get(gone, "i10"), 10)).toBe(0);
  });

  it("gainEnvelope (line + duck, dB) equals gainAt over volume × fades at every frame", () => {
    const { p, ctx } = scene({ volume: 0.7, duck: true, fadeIn: 10, vol: [{ at: 40, gainDb: -3 }, { at: 75, gainDb: 4 }, { at: 140, gainDb: -30 }] });
    const it = get(p, "i10") as AudioItem;
    const env = gainEnvelope(p, ctx, it);
    expect(env[0].f).toBe(0);
    expect(env[env.length - 1].f).toBe(300);
    for (let f = 10; f < 300; f += 0.5) {
      expect(20 * Math.log10(gainAt(p, ctx, it, f) / 0.7), `f ${f}`).toBeCloseTo(envDbAt(env, f), 5);
    }
    expect(gainEnvelope(p, ctx, get(p, "i1"))).toEqual([]);
    const { p: flat } = scene();
    expect(gainEnvelope(flat, ctx, get(flat, "i10"))).toEqual([]);
  });
});

describe("audio fields", () => {
  it("fades fit: each whole ≥ 0, in + out ≤ dur, shared in proportion", () => {
    expect(fitFades(30, 60, 300)).toEqual({ fadeIn: 30, fadeOut: 60 });
    expect(fitFades(30, 60, 50)).toEqual({ fadeIn: 16, fadeOut: 33 });
    expect(fitFades(-4, 2.6, 10)).toEqual({ fadeIn: 0, fadeOut: 3 });
  });

  it("volume line: whole at, sorted, unique (last wins), −60 … +6 dB, ≤ 64 points", () => {
    expect(normVol([{ at: 5.4, gainDb: 9 }, { at: 1, gainDb: -100 }, { at: 5, gainDb: -3 }, { at: 2, gainDb: "x" }])).toEqual([
      { at: 1, gainDb: -60 },
      { at: 5, gainDb: -3 },
    ]);
    const ok = [{ at: 0, gainDb: 0 }];
    expect(normVol(ok)).toBe(ok);
    expect(normVol([])).toBeUndefined();
    expect(normVol(Array.from({ length: 80 }, (_, i) => ({ at: i, gainDb: 0 })))).toHaveLength(64);
  });

  it("split: the left part keeps the fade in, the right the fade out; the line splits with a boundary point", () => {
    const ctx = withAssets(testCtx());
    const p = proj([song({ fadeIn: 30, fadeOut: 60, vol: [{ at: 0, gainDb: 0 }, { at: 100, gainDb: -20 }, { at: 200, gainDb: 0 }] })]);
    const r = splitItems(p, null, 150);
    const [left, right] = [get(r.project, "i10") as AudioItem, get(r.project, r.newIds[0]) as AudioItem];
    expect(left).toMatchObject({ dur: 150, fadeIn: 30, vol: [{ at: 0, gainDb: 0 }, { at: 100, gainDb: -20 }, { at: 150, gainDb: -10 }] });
    expect("fadeOut" in left).toBe(false);
    expect(right).toMatchObject({ start: 150, dur: 150, srcIn: 5, fadeOut: 60, origin: "file", vol: [{ at: 0, gainDb: -10 }, { at: 50, gainDb: 0 }] });
    expect("fadeIn" in right).toBe(false);
    expect(problems(r.project, ctx)).toEqual([]);
    // The line sounds the same across the cut.
    for (const f of [50, 120, 149, 150, 180, 260]) {
      const part = f < 150 ? left : right;
      expect(volDbAt(part.vol, f - part.start)).toBeCloseTo(volDbAt(get(p, "i10").kind === "audio" ? (get(p, "i10") as AudioItem).vol : [], f), 12);
    }
    expect(splitVol(undefined, 10)).toEqual({ left: undefined, right: undefined });
  });

  it("a start trim moves the line with the content; an end trim keeps the fades fitting", () => {
    const ctx = withAssets(testCtx());
    const p = proj([song({ fadeIn: 30, fadeOut: 60, vol: [{ at: 0, gainDb: 0 }, { at: 100, gainDb: -20 }] })]);
    const t = trimItem(p, ctx, "i10", "start", 30);
    expect(get(t, "i10")).toMatchObject({ start: 30, dur: 270, srcIn: 1, vol: [{ at: -30, gainDb: 0 }, { at: 70, gainDb: -20 }] });
    const e = get(trimItem(p, ctx, "i10", "end", -250), "i10") as AudioItem;
    expect(e.dur).toBe(50);
    expect((e.fadeIn ?? 0) + (e.fadeOut ?? 0)).toBeLessThanOrEqual(50);
    expect(e.fadeIn).toBeGreaterThan(0);
    expect(e.fadeOut).toBeGreaterThan(0);
  });

  it("setAudio, volume points and the line switch; a locked track changes nothing", () => {
    const ctx = withAssets(testCtx());
    let p = proj([song()]);
    p = setAudio(p, "i10", { fadeIn: 400, duck: true, volume: 5 });
    expect(get(p, "i10")).toMatchObject({ fadeIn: 300, duck: true, volume: 2 });
    p = setAudio(p, "i10", { fadeOut: 90 });
    expect(get(p, "i10")).toMatchObject({ fadeIn: 300 });
    expect("fadeOut" in get(p, "i10")).toBe(false); // no room left
    p = setAudio(p, "i10", { fadeIn: 0, fadeOut: 90, duck: false });
    expect("fadeIn" in get(p, "i10") || "duck" in get(p, "i10")).toBe(false);
    p = setVolLine(p, "i10", true);
    expect((get(p, "i10") as AudioItem).vol).toEqual([{ at: 0, gainDb: 0 }]);
    p = setVolPoint(p, "i10", 120.4, -80);
    p = setVolPoint(p, "i10", 60, 3);
    expect((get(p, "i10") as AudioItem).vol).toEqual([{ at: 0, gainDb: 0 }, { at: 60, gainDb: 3 }, { at: 120, gainDb: -60 }]);
    expect(moveVolPoint(p, "i10", 60, 120)).toBe(p); // onto another point
    p = moveVolPoint(p, "i10", 60, 90, -6);
    p = removeVolPoint(p, "i10", 0);
    expect((get(p, "i10") as AudioItem).vol).toEqual([{ at: 90, gainDb: -6 }, { at: 120, gainDb: -60 }]);
    p = setVolLine(p, "i10", false);
    expect("vol" in get(p, "i10")).toBe(false);
    expect(problems(p, ctx)).toEqual([]);
    const locked = { ...p, tracks: p.tracks.map((t) => (t.id === "t3" ? { ...t, locked: true } : t)) };
    expect(setAudio(locked, "i10", { fadeIn: 3 })).toBe(locked);
    expect(setVolPoint(locked, "i10", 3, 0)).toBe(locked);
  });
});

describe("imports and SFX", () => {
  it("a song comes in at the default level, not ducked without a mic track (VOD #1), ducked with one", () => {
    const base = withAssets(testCtx());
    const ctx: Ctx = { ...base, loudness: -20 };
    const p = proj([media("i1", "t1", 0, 300)]);
    const r = addAsset(p, ctx, "song", 30);
    const it = get(r.project, r.id!) as AudioItem;
    expect(it).toMatchObject({ kind: "audio", trackId: "t3", start: 30, dur: 3600, origin: "file", srcIn: 0, speed: 1 });
    expect(it.volume).toBeCloseTo(dbToGain(-18), 6);
    expect("duck" in it).toBe(false);
    const mic: Ctx = { ...ctx, vod: { w: 1920, h: 1080, rateNum: 30, rateDen: 1, duration: 3000, isVfr: false, hasMic: true } };
    expect(get(addAsset(p, mic, "song", 30).project, r.id!)).toMatchObject({ duck: true });
    // An SFX: volume 1, never ducked by default.
    const s = addAsset(p, mic, "whoosh_2", 50);
    expect(get(s.project, s.id!)).toMatchObject({ kind: "audio", origin: "sfx", clipId: "whoosh_2", dur: 18, volume: 1 });
    expect("duck" in get(s.project, s.id!)).toBe(false);
    expect(problems(s.project, mic)).toEqual([]);
  });

  it("the mic track comes from the recording (vod.list mic_track)", () => {
    const vod = vod1().vod;
    expect(vodInfoOf({ ...vod, mic_track: null } as VodRow)?.hasMic).toBe(false);
    expect(vodInfoOf({ ...vod, mic_track: 2 } as VodRow)?.hasMic).toBe(true);
  });

  it("a video becomes a media item, an image a still (3 s), both on MEDIA 1; audio finds a free audio track", () => {
    const ctx = withAssets(testCtx());
    const p = proj([media("i1", "t1", 0, 300), audio("i2", "t3", 0, 900, "a", 90)]);
    const v = addAsset(p, ctx, "vid", "end");
    expect(get(v.project, v.id!)).toMatchObject({ kind: "media", trackId: "t1", start: 300, dur: 600, origin: "file", srcIn: 0 });
    const im = addAsset(v.project, ctx, "img", 0);
    expect(get(im.project, im.id!)).toMatchObject({ kind: "still", trackId: "t1", start: 0, dur: 90, srcAt: 0, origin: "file" });
    expect(get(im.project, "i1").start).toBe(90); // later items ripple
    const s = addAsset(im.project, ctx, "hit_1", 100);
    expect(get(s.project, s.id!)).toMatchObject({ trackId: "t4", start: 100 }); // AUDIO 1 is taken there
    expect(problems(s.project, ctx)).toEqual([]);
    // Unknown, missing on disk, or a track of the wrong kind: no change.
    expect(addAsset(p, ctx, "nope", 0).id).toBeNull();
    expect(addAsset(p, ctx, "gone", 0).id).toBeNull();
    expect(addAsset(p, ctx, "song", 0, "t5").id).toBeNull();
    expect(addAsset(p, ctx, "song", 0, "t3").id).toBeNull(); // AUDIO 1 is not free there
  });
});

describe("missing imports are kept", () => {
  it("a saved file / SFX item whose source is unknown opens as it was and is marked; an unknown clip is dropped", () => {
    const ctx = testCtx();
    const raw = proj([
      media("i1", "t1", 0, 300),
      media("i2", "t1", 300, 120, "vidX", 2.5, { origin: "file", srcLen: 4 }),
      { id: "i3", kind: "still", trackId: "t1", start: 420, dur: 90, clipId: "imgX", srcAt: 0, origin: "file" },
      audio("i4", "t3", 0, 900, "songX", 12, { origin: "file", fadeIn: 30, vol: [{ at: 0, gainDb: -6 }], duck: true }),
      audio("i5", "t4", 0, 30, "sfxX", 0, { origin: "sfx" }),
      audio("i6", "t4", 100, 30, "zzz", 0),
    ]);
    const p = validateProject(JSON.parse(JSON.stringify(raw)), ctx) as Project;
    expect(p).not.toBeNull();
    expect(p.items.map((it) => it.id)).toEqual(["i1", "i2", "i3", "i4", "i5"]);
    for (const id of ["i2", "i3", "i4", "i5"]) expect(get(p, id)).toEqual(get(raw, id));
    expect(missingIds(p, ctx)).toEqual(["i2", "i3", "i4", "i5"]);
    expect(isMissing(ctx, get(p, "i1"))).toBe(false);
    expect(problems(p, ctx)).toEqual([]);
    // When the asset list comes back, the same items resolve.
    const back = withAssets(ctx, [{ id: "songX", kind: "file", media: "audio", name: "s.mp3", duration: 100, lufs: -14, missing: false }]);
    expect(isMissing(back, get(p, "i4"))).toBe(false);
  });

  it("a file gone from disk (asset.list missing) is marked too", () => {
    const ctx = withAssets(testCtx());
    const p = proj([audio("i1", "t3", 0, 300, "gone", 0, { origin: "file" })]);
    expect(missingIds(p, ctx)).toEqual(["i1"]);
    expect(validateProject(JSON.parse(JSON.stringify(p)), ctx)?.items).toEqual(p.items);
  });

  it("a v3 save with plain audio items opens unchanged as v4", () => {
    const ctx: Ctx = { sources: { a: src("a", 100, 110) } };
    const v3 = { ...proj([media("i1", "t1", 0, 300), audio("i2", "t3", 0, 300)]), v: 3 };
    const p = validateProject(JSON.parse(JSON.stringify(v3)), ctx) as Project;
    expect(p.v).toBe(4);
    expect(p.items).toEqual(v3.items);
  });
});
