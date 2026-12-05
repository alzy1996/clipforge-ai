/**
 * The T5 mixer contract (docs/05 §9.2, package C): an app-built plan with music, SFX, item fades, a
 * volume line and the duck goes through the export wire into fixtures/plan_t5_mix.json, together with
 * the gains audio.gainAt gives at sample-exact frames. engine/tests/unit/test_mixer_t5.py loads that
 * file through timeline.check_plan and mixes it; the mixer must match these gains within ±0.05 dB.
 *
 * Here: the plan's own per-span gain (plan.soundGain, what the preview plays) equals gainAt, missing
 * files are left out, and the wired plan equals the committed fixture. Rewrite it with
 * UPDATE_PLAN_FIXTURE=1 npx vitest run src/editor/export/planMix.t5.test.ts
 */
import { describe, expect, it } from "vitest";
import { addAsset, duckEnvelope, gainAt, setAudio, setVolPoint } from "../model/audio";
import { setSpeed, trimItem } from "../model/ops";
import { PLAN_OUT, renderPlan, soundGain, type ASpan } from "../model/plan";
import { vod1Project, withAssets } from "../model/testkit";
import { addTransition, mainOrder, settle } from "../model/transitions";
import type { AudioItem, Ctx, Project } from "../model/types";
import { toEngine } from "./wire";

const FIXTURE = new URL("./fixtures/plan_t5_mix.json", import.meta.url);

type NodeFs = { readFileSync(p: URL, enc: "utf-8"): string; writeFileSync(p: URL, s: string): void; existsSync(p: URL): boolean };
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

function build(): { p: Project; ctx: Ctx; ids: Record<string, string> } {
  const base = vod1Project();
  const keep = new Set(mainOrder(base.project).slice(0, 3).map((it) => it.id));
  let ctx: Ctx = withAssets(base.ctx);
  let p: Project = settle({ ...base.project, items: base.project.items.filter((it) => keep.has(it.id)) }, ctx).project;
  const [a, b, c] = mainOrder(p);
  // Speech inside the first two clips (VOD seconds), so the duck has something to follow.
  const sa = a.kind === "media" ? a.srcIn : 0;
  const sb = b.kind === "media" ? b.srcIn : 0;
  ctx = { ...ctx, speech: [{ t0: sa + 2, t1: sa + 4.5 }, { t0: sa + 6, t1: sa + 6.2 }, { t0: sb + 3, t1: sb + 5 }], loudness: -20 };
  p = addTransition(p, ctx, a.id, "fade").project;
  p = setSpeed(p, ctx, c.id, 2); // voice never sped up: this clip's sound is silent on VOD #1
  const song = addAsset(p, ctx, "song", 0);
  p = song.project;
  const music = song.id!;
  const m = p.items.find((x) => x.id === music)!;
  p = trimItem(p, ctx, music, "end", 900 - m.dur);
  p = setAudio(p, music, { fadeIn: 30, fadeOut: 45, duck: true });
  p = setVolPoint(setVolPoint(setVolPoint(p, music, 0, 0), music, 300, -6), music, 600, -2);
  const w = addAsset(p, ctx, "whoosh_1", 120);
  p = w.project;
  const bo = addAsset(p, ctx, "boom_2", 400);
  p = bo.project;
  p = setAudio(p, bo.id!, { fadeOut: 20 });
  // A file gone from disk: kept on the timeline, left out of the plan.
  const gone: AudioItem = { ...(p.items.find((x) => x.id === w.id) as AudioItem), id: `i${p.nextId}`, clipId: "gone", origin: "file", start: 700 };
  p = { ...p, items: [...p.items, gone], nextId: p.nextId + 1 };
  p = settle(p, ctx).project;
  return { p, ctx, ids: { music, whoosh: w.id!, boom: bo.id!, gone: gone.id, a: a.id, b: b.id, c: c.id } };
}

/** Frames at which a sample of a 30 fps, 44.1 kHz mix lies exactly (k + 0.5 → 735 samples in). */
function probeFrames(s: ASpan): number[] {
  const out: number[] = [];
  const step = Math.max(1, Math.floor((s.f1 - s.f0) / 40));
  for (let f = s.f0 + 1; f < s.f1 - 1; f += step) out.push(f + 0.5);
  for (const f of [s.f0 + 3, s.f0 + 7, s.f1 - 4, s.f1 - 9]) if (f > s.f0 && f < s.f1 - 1) out.push(f + 0.5);
  return [...new Set(out)].sort((x, y) => x - y);
}

describe("T5 mixer contract: plan with music, SFX, fades, volume line and duck", () => {
  it("each span's gain is gainAt; missing files are left out; origin and env go over the wire", () => {
    const { p, ctx, ids } = build();
    const plan = renderPlan(p, ctx, PLAN_OUT["16x9"], { rev: 1 });
    expect(plan.rate).toEqual({ num: 30, den: 1 });
    const byItem = new Map(plan.audio.map((s) => [s.item, s]));
    expect(byItem.has(ids.gone)).toBe(false);
    const music = byItem.get(ids.music)!;
    expect(music.origin).toBe("file");
    expect(music.clip).toBe("song");
    expect(music.fadeIn).toBe(30);
    expect(music.fadeOut).toBe(45);
    expect(music.env!.length).toBeGreaterThan(4);
    expect(duckEnvelope(p, ctx).some((q) => q.db < -11.9)).toBe(true);
    expect(byItem.get(ids.whoosh)!.origin).toBe("sfx");
    expect(byItem.get(ids.c)!.src).toBe("game");
    for (const s of plan.audio) {
      if (s.src !== "mix") continue;
      const it = p.items.find((x) => x.id === s.item)!;
      for (const f of probeFrames(s)) expect(soundGain(s, f)).toBeCloseTo(gainAt(p, ctx, it, f), 9);
    }
    const wired = toEngine(plan).plan;
    const wm = (wired.audio as Record<string, unknown>[]).find((x) => x.item === ids.music)!;
    expect(wm.origin).toBe("file");
    expect(wm.src).toBeUndefined();
    expect(wm.env).toEqual(music.env);
  });

  it("the wired plan + gainAt samples equal the committed fixture (rewrite it with UPDATE_PLAN_FIXTURE=1)", async () => {
    const { p, ctx, ids } = build();
    const plan = renderPlan(p, ctx, PLAN_OUT["16x9"], { rev: 1 });
    const gains: { item: string; f: number; gain: number }[] = [];
    for (const s of plan.audio) {
      const it = p.items.find((x) => x.id === s.item)!;
      for (const f of probeFrames(s)) gains.push({ item: s.item, f, gain: Math.round(gainAt(p, ctx, it, f) * 1e12) / 1e12 });
    }
    const assets = Object.fromEntries(Object.values(ctx.assets ?? {}).filter((a) => a.media === "audio").map((a) => [a.id, a.duration]));
    const doc = { plan: toEngine(plan).plan, assets, gains, ids };
    const text = JSON.stringify(doc, null, 1) + "\n";
    const fsName = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
    if (env.UPDATE_PLAN_FIXTURE === "1" || !fs.existsSync(FIXTURE)) fs.writeFileSync(FIXTURE, text);
    expect(JSON.parse(fs.readFileSync(FIXTURE, "utf-8"))).toEqual(JSON.parse(text));
  });
});
