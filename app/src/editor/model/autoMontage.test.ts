/** Auto Montage (docs/05 §9.3): order, both paces, both lengths, beat-snap limits, transitions, title, music, captions, never VFX. */
import { describe, expect, it } from "vitest";
import type { ClipRow } from "../../engine/types";
import { STRINGS } from "../../i18n/i18n";
import { defaultMusicVolume } from "./audio";
import { autoMontage, isCrossfadeCut, MONTAGE, montageOrder, montageTitle, type MontageInput, type MontageOpts } from "./autoMontage";
import { buildSources, validateProject } from "./build";
import { placementFor } from "./captions";
import { projectFrames } from "./ops";
import { mainOrder } from "./transitions";
import { problems, testAssets, vod1, vodInfo, withAssets } from "./testkit";
import type { AssetInfo, AudioItem, Ctx, MediaItem, Project, TextItem, Word } from "./types";

const R = 30;
const RATE = { num: 30, den: 1 };
const CALM_ALL: MontageOpts = { music: null, pace: "calm", length: "all" };

/** A kept clip row (a copy of a real VOD #1 row with these numbers). */
function row(id: string, s_final: number, in_s: number, out_s: number, anchor_s: number, more: Partial<ClipRow> = {}): ClipRow {
  const base = vod1().clips[0];
  return { ...base, id, s_final, in_s, out_s, anchor_s, user_in_s: null, user_out_s: null, status: "kept", rank: null, kind: "skill", ...more };
}

/** Input over these clips at 30 fps (VOD 3600 s unless given), with the test assets (song: 120 s, −14 LUFS). */
function inputOf(clips: ClipRow[], more: Partial<MontageInput> = {}, vodEnd = 3600, assets: AssetInfo[] = testAssets()): MontageInput {
  const ctx: Ctx = withAssets({ sources: buildSources(clips, vodEnd) }, assets);
  return { jobId: "j1", vodId: "v1", fps: 30, rate: RATE, clips, ctx, title: "Helldivers 2 highlights", ...more };
}

/** VOD #1's real rows, sources and recording, plus the test song. */
function vod1Input(more: Partial<MontageInput> = {}): MontageInput {
  const { vod, jobId, clips } = vod1();
  const ctx: Ctx = withAssets({ sources: buildSources(clips, vod.duration_s), vod: vodInfo(vod) });
  return { jobId, vodId: vod.id, fps: 30, rate: RATE, clips, ctx, title: montageTitle("en", "helldivers2"), ...more };
}

const mediaOf = (p: Project) => mainOrder(p) as MediaItem[];
const titleOf = (p: Project) => p.items.find((it): it is TextItem => it.kind === "text" && p.tracks.find((t) => t.id === it.trackId)?.role === undefined);
const musicOf = (p: Project) => p.items.find((it): it is AudioItem => it.kind === "audio");
const ends = (p: Project) => {
  let f = 0;
  return mediaOf(p).map((m) => (f += m.dur));
};

describe("catalog montage section", () => {
  it("holds the §9.3 numbers", () => {
    expect(MONTAGE.paces.fast.window).toEqual({ before_s: 2.5, after_s: 1.5 });
    expect(MONTAGE.paces.calm.window).toBeNull();
    expect(MONTAGE.transition).toEqual({ kind: "fade", every: 3, dur_s: 0.5 });
    expect([MONTAGE.fade_in_s, MONTAGE.fade_out_s, MONTAGE.music.fade_out_s]).toEqual([0.5, 1.0, 2.0]);
    expect([MONTAGE.title.y_169, MONTAGE.title.at916_y]).toEqual([0.33, 0.4]);
    expect(MONTAGE.beat_snap).toEqual({ reach_s: 0.5, min_clip_s: 3, min_after_anchor_s: 1 });
  });

  it("the title is typed from strings.json in EN and AR", () => {
    expect(STRINGS.en[MONTAGE.title.key]).toBe("{game} highlights");
    expect(montageTitle("en", "helldivers2")).toBe("Helldivers 2 highlights");
    expect(montageTitle("ar", "helldivers2")).toBe("أبرز لقطات Helldivers 2");
  });
});

describe("1. order", () => {
  it("VOD #1: the 5 skill clips come first, by s_final high → low", () => {
    const p = autoMontage(vod1Input(), CALM_ALL);
    const { clips } = vod1();
    const kinds = mediaOf(p).map((m) => clips.find((c) => c.id === m.clipId)?.kind);
    expect(kinds).toEqual(["skill", "skill", "skill", "skill", "skill", "funny", "funny", "funny", "funny", "funny"]);
    const scores = mediaOf(p).map((m) => clips.find((c) => c.id === m.clipId)!.s_final);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it("ties go by rank; deleted clips are left out; rank and interleave orders", () => {
    const clips = [row("c", 0.5, 300, 310, 305, { rank: 3 }), row("a", 0.5, 100, 110, 105, { rank: 1 }), row("x", 0.9, 0, 10, 5, { status: "deleted" }), row("f", 0.4, 500, 510, 505, { kind: "funny", rank: 2 })];
    expect(montageOrder(clips).map((c) => c.id)).toEqual(["a", "c", "f"]);
    expect(montageOrder(clips, "rank").map((c) => c.id)).toEqual(["a", "f", "c"]);
    expect(montageOrder(clips, "interleave").map((c) => c.id)).toEqual(["a", "f", "c"]);
  });
});

describe("2. spans (both paces)", () => {
  it("Calm keeps each clip's full kept span", () => {
    const input = vod1Input();
    const p = autoMontage(input, CALM_ALL);
    for (const m of mediaOf(p)) {
      const s = input.ctx.sources[m.clipId];
      expect(m.srcIn).toBeCloseTo(s.inS, 3);
      expect(m.dur).toBe(Math.round((s.outS - s.inS) * R));
      expect(m.speed).toBe(1);
    }
  });

  it("Fast cuts each clip to [anchor − 2.5 s, anchor + 1.5 s] inside its kept span", () => {
    const input = vod1Input();
    const p = autoMontage(input, { ...CALM_ALL, pace: "fast" });
    const { clips } = vod1();
    expect(mediaOf(p)).toHaveLength(10);
    for (const m of mediaOf(p)) {
      const c = clips.find((x) => x.id === m.clipId)!;
      const s = input.ctx.sources[m.clipId];
      const s0 = Math.max(s.inS, c.anchor_s - 2.5);
      const s1 = Math.min(s.outS, c.anchor_s + 1.5);
      expect(m.srcIn).toBeCloseTo(s0, 3);
      expect(m.dur).toBe(Math.round((s1 - s0) * R));
      expect(m.dur).toBeLessThanOrEqual(4 * R);
    }
    // An anchor at the span's end: the window stops at the kept out.
    const q = autoMontage(inputOf([row("a", 0.9, 100, 110, 109.5)]), { ...CALM_ALL, pace: "fast" });
    expect(mediaOf(q)[0]).toMatchObject({ srcIn: 107, dur: 90 });
  });
});

describe("3. length (both lengths)", () => {
  const clips = [row("c1", 0.9, 100, 150, 120), row("c2", 0.8, 200, 240, 220), row("c3", 0.7, 300, 360, 330), row("c4", 0.6, 400, 420, 410)];

  it("All clips: every clip, even past the song", () => {
    const p = autoMontage(inputOf(clips), { music: "song", pace: "calm", length: "all" });
    expect(mediaOf(p).map((m) => m.clipId)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("Fit to the song: clips in score order while they fit; one that does not is left out whole", () => {
    const p = autoMontage(inputOf(clips), { music: "song", pace: "calm", length: "fit" });
    expect(mediaOf(p).map((m) => [m.clipId, m.dur])).toEqual([
      ["c1", 1500],
      ["c2", 1200],
      ["c4", 600],
    ]);
    expect(projectFrames(p)).toBeLessThanOrEqual(120 * R);
    // Without a song "fit" is all clips.
    expect(mediaOf(autoMontage(inputOf(clips), { music: null, pace: "calm", length: "fit" }))).toHaveLength(4);
    // The first clip always goes in, even when longer than the song.
    const long = autoMontage(inputOf([row("L", 0.9, 0, 200, 100), row("s", 0.1, 500, 510, 505)]), { music: "song", pace: "calm", length: "fit" });
    expect(mediaOf(long).map((m) => m.clipId)).toEqual(["L"]);
  });
});

describe("4. beat snap", () => {
  const three = () => [row("A", 0.9, 100, 110, 105), row("B", 0.8, 200, 210, 205), row("C", 0.7, 300, 310, 305)];
  const snap = (clips: ClipRow[], beats: number[], vodEnd = 3600) => autoMontage(inputOf(clips, { beats }, vodEnd), { music: "song", pace: "calm", length: "all" });

  it("each cut moves to the nearest beat within ±0.5 s: extending into the tail handle or shortening", () => {
    // Cut 1 at 300 → beat 10.3 s (309, extend); cut 2 then at 609 → beat 20.0 s (600, shorten).
    expect(ends(snap(three(), [10.3, 20.0, 40]))).toEqual([309, 600, 900]);
    // Nearest wins.
    expect(ends(snap(three(), [9.7, 10.1]))).toEqual([303, 603, 903]);
  });

  it("no beat in reach (> 0.5 s) or no beats: the cut stays", () => {
    expect(ends(snap(three(), [10.6, 19.4]))).toEqual([300, 600, 900]);
    expect(ends(snap(three(), []))).toEqual([300, 600, 900]);
    // Beats without a song do nothing.
    expect(ends(autoMontage(inputOf(three(), { beats: [10.3] }), CALM_ALL))).toEqual([300, 600, 900]);
  });

  it("a clip never drops under 3 s", () => {
    const clips = [row("A", 0.9, 100, 103.2, 100.5), row("B", 0.8, 200, 210, 205)];
    // 96 frames; the beat at 2.9 s would leave 87 < 90: stays.
    expect(ends(snap(clips, [2.9]))).toEqual([96, 396]);
    // 3.0 s exactly is allowed.
    expect(ends(snap(clips, [3.0]))).toEqual([90, 390]);
  });

  it("a clip never ends before anchor + 1 s (an extension is still fine)", () => {
    const clips = [row("A", 0.9, 100, 110, 109.5), row("B", 0.8, 200, 210, 205)];
    expect(ends(snap(clips, [9.8]))).toEqual([300, 600]);
    expect(ends(snap(clips, [10.2]))).toEqual([306, 606]);
  });

  it("an extension stays inside the tail handle the proxy holds", () => {
    // A ends at the VOD's end: no tail handle, so the later beat is out of reach; an earlier one works.
    const clips = [row("A", 0.9, 3590, 3600, 3595), row("B", 0.8, 200, 210, 205)];
    expect(ends(snap(clips, [10.3], 3600))).toEqual([300, 600]);
    expect(ends(snap(clips, [9.8], 3600))).toEqual([294, 594]);
  });
});

describe("5. transitions", () => {
  it("Crossfade 0.5 s on every 3rd cut, the others clean; fade in 0.5 s, out 1.0 s (both paces)", () => {
    for (const pace of ["calm", "fast"] as const) {
      const p = autoMontage(vod1Input(), { ...CALM_ALL, pace });
      const order = mediaOf(p);
      expect(p.transitions.map((t) => [order.findIndex((m) => m.id === t.a), t.kind, t.dur])).toEqual([
        [2, "fade", 15],
        [5, "fade", 15],
        [8, "fade", 15],
      ]);
      expect([p.fadeIn, p.fadeOut]).toEqual([15, 30]);
    }
    expect([0, 1, 2, 3, 4, 5].map(isCrossfadeCut)).toEqual([false, false, true, false, false, true]);
  });
});

describe("6. title", () => {
  it("TEXT 1, 0–3 s, Pop in, Fade out; y 0.33 in 16:9, 0.40 in 9:16", () => {
    for (const aspect of ["16x9", "9x16"] as const) {
      const p = autoMontage(vod1Input({ aspect }), CALM_ALL);
      expect(p.aspect).toBe(aspect);
      const t = titleOf(p)!;
      const track = p.tracks.find((x) => x.id === t.trackId)!;
      expect([track.kind, track.n]).toEqual(["text", 1]);
      expect(t).toMatchObject({ text: "Helldivers 2 highlights", start: 0, dur: 90, animIn: { kind: "pop" }, animOut: { kind: "fade" } });
      expect(placementFor(t, "16x9").y).toBe(0.33);
      expect(placementFor(t, "9x16").y).toBe(0.4);
      expect(placementFor(t, aspect).y).toBe(aspect === "16x9" ? 0.33 : 0.4);
    }
  });

  it("an Arabic title uses an Arabic face; an empty title adds none", () => {
    const ar = autoMontage(vod1Input({ title: montageTitle("ar", "helldivers2") }), CALM_ALL);
    expect(titleOf(ar)).toMatchObject({ text: "أبرز لقطات Helldivers 2", style: { font: "Cairo" } });
    expect(titleOf(autoMontage(vod1Input({ title: "  " }), CALM_ALL))).toBeUndefined();
  });
});

describe("7. music", () => {
  it("AUDIO 2 from frame 0 at the relative default level, 2 s fade-out, no duck without a mic track", () => {
    const input = vod1Input();
    input.ctx = { ...input.ctx, loudness: -20 };
    const p = autoMontage(input, { music: "song", pace: "calm", length: "all" });
    const m = musicOf(p)!;
    const track = p.tracks.find((x) => x.id === m.trackId)!;
    expect([track.kind, track.n]).toEqual(["audio", 2]);
    expect(m).toMatchObject({ start: 0, srcIn: 0, speed: 1, origin: "file", clipId: "song", fadeOut: 60 });
    expect(m.volume).toBeCloseTo(defaultMusicVolume(-20, -14), 9);
    expect("duck" in m).toBe(false);
    // Calm VOD #1 (≈ 4 min) is longer than the 120 s song: it ends at its own end, and the note says when.
    expect(m.dur).toBe(3600);
    expect(p.montage).toEqual({ pace: "calm", length: "all", music: "song", songEnd: 3600 });
  });

  it("a song longer than the montage stops with it (no note); with a mic track it is ducked", () => {
    const input = vod1Input();
    input.ctx = { ...input.ctx, vod: { ...input.ctx.vod!, hasMic: true } };
    const p = autoMontage(input, { music: "song", pace: "fast", length: "all" });
    expect(musicOf(p)).toMatchObject({ dur: projectFrames(p), fadeOut: 60, duck: true });
    expect(p.montage?.songEnd).toBeNull();
  });

  it("None, an unknown or missing song: no music", () => {
    for (const music of [null, "nope", "gone", "whoosh_1"]) {
      const p = autoMontage(vod1Input(), { music, pace: "calm", length: "all" });
      expect(musicOf(p)).toBeUndefined();
      expect(p.montage?.music).toBeNull();
    }
  });
});

describe("8. captions", () => {
  it("word-by-word captions on a Captions track for the clips that have words, none otherwise", () => {
    const clips = [row("A", 0.9, 100, 110, 105), row("B", 0.8, 200, 210, 205)];
    const words: Word[] = [
      { i: 0, t0_s: 101, t1_s: 101.4, text: "go" },
      { i: 1, t0_s: 101.5, t1_s: 102, text: "now" },
    ];
    const input = inputOf(clips);
    input.ctx = { ...input.ctx, words: { A: words, B: [] } };
    const p = autoMontage(input, CALM_ALL);
    const cap = p.tracks.find((t) => t.role === "captions");
    expect(cap).toBeDefined();
    const lines = p.items.filter((it): it is TextItem => it.trackId === cap!.id);
    expect(lines.map((l) => [l.text, l.start, l.animIn?.kind])).toEqual([["GO NOW", 30, "kinetic"]]);
    expect(autoMontage(inputOf(clips), CALM_ALL).tracks.some((t) => t.role === "captions")).toBe(false);
  });
});

describe("9. never VFX, always legal", () => {
  it("no effects, keys, transforms, ramps, crops, colour or speed changes; only crossfades; 0 rule breaks; saves and opens identical", () => {
    const input = vod1Input();
    for (const pace of ["calm", "fast"] as const) {
      for (const length of ["all", "fit"] as const) {
        const p = autoMontage(input, { music: "song", pace, length });
        expect(p.tracks.some((t) => t.kind === "fx")).toBe(false);
        for (const it of p.items) {
          expect(it.kind).not.toBe("effect");
          expect(it.kind).not.toBe("sticker");
          for (const k of ["tf", "kf", "ramp", "crop", "color", "radius"]) expect(k in it).toBe(false);
          if (it.kind === "media" || it.kind === "audio") expect(it.speed).toBe(1);
        }
        expect(new Set(p.transitions.map((t) => t.kind))).toEqual(new Set(["fade"]));
        expect(problems(p, input.ctx)).toEqual([]);
        expect(validateProject(JSON.parse(JSON.stringify(p)), input.ctx)).toEqual(p);
        // Pure: the same input gives the same project.
        expect(autoMontage(input, { music: "song", pace, length })).toEqual(p);
      }
    }
  });
});

describe("speed", () => {
  it("builds 50 clips (with words, a song and beats) in under 100 ms", () => {
    const clips: ClipRow[] = [];
    const words: Record<string, Word[]> = {};
    for (let k = 0; k < 50; k++) {
      const t0 = 60 + k * 60;
      clips.push(row(`c${k}`, 0.9 - k * 0.01, t0, t0 + 20, t0 + 12, { kind: k % 2 ? "funny" : "skill" }));
      words[`c${k}`] = Array.from({ length: 12 }, (_, i) => ({ i, t0_s: t0 + 1 + i * 1.5, t1_s: t0 + 1.8 + i * 1.5, text: `w${i}` }));
    }
    const song: AssetInfo = { id: "song", kind: "file", media: "audio", name: "song.mp3", duration: 600, lufs: -14, missing: false };
    const beats = Array.from({ length: 1200 }, (_, i) => 0.25 + i * 0.5);
    const input = inputOf(clips, { beats }, 3600, [song]);
    input.ctx = { ...input.ctx, words, loudness: -20 };
    autoMontage(input, { music: "song", pace: "calm", length: "all" }); // warm-up
    let best = Infinity;
    for (let n = 0; n < 3; n++) {
      const t = performance.now();
      const p = autoMontage(input, { music: "song", pace: "calm", length: "all" });
      best = Math.min(best, performance.now() - t);
      expect(mediaOf(p)).toHaveLength(50);
    }
    expect(best).toBeLessThan(100);
  });
});
