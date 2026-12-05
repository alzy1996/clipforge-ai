/**
 * The T5 fuzz (docs/05 §9.2), on the T4 fuzz's pattern: 4,500 random operations on VOD #1 (3 seeds ×
 * 1,500), each settled the way state.apply settles it, mixing T2–T4 edits (trim, split, move, delete,
 * duplicate, paste across rates, speed, detach sound) with imported songs, videos, images and SFX,
 * fades, duck, volume points and lines, and ctx refreshes that remove an asset (its items stay, marked
 * missing) or bring it back. After every step: 0 rule breaks (testkit problems, incl. the v4 audio
 * rules), settling again gives the same object, gainAt is finite and ≥ 0 at random frames, and a
 * save / load round trip (validateProject) keeps every audio item as it is. Undo / redo exact.
 */
import { describe, expect, it } from "vitest";
import { addAsset, gainAt, missingIds, moveVolPoint, removeVolPoint, setAudio, setVolLine, setVolPoint } from "./audio";
import { validateProject } from "./build";
import { emptyHistory, record, redo, undo, type History } from "./history";
import {
  addTrack,
  deleteItems,
  detachSound,
  duplicateItems,
  insertClip,
  moveItems,
  pasteItems,
  projectFrames,
  setSpeed,
  setTrackFlag,
  splitItems,
  trimItem,
} from "./ops";
import { problems, testAssets, vod1Project, withAssets } from "./testkit";
import { settle } from "./transitions";
import type { AssetInfo, AudioItem, Ctx, Item, Project } from "./types";

function prng(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

describe("T5 fuzz: 4,500 settled random operations with sounds", () => {
  it.each([5, 1999, 424242])("1,500 steps keep every rule, settle is idempotent, saves reopen, undo / redo are exact (seed %i)", (seed) => {
    const rnd = prng(seed);
    const base = vod1Project();
    const all = testAssets().filter((a) => a.id !== "gone");
    let assets: AssetInfo[] = all;
    const speech = Array.from({ length: 200 }, (_, k) => ({ t0: 10 * k + (k % 7), t1: 10 * k + (k % 7) + 1 + (k % 3) }));
    let ctx: Ctx = { ...withAssets(base.ctx, assets), speech, loudness: -19 };
    let p = settle(addTrack(base.project, "audio").project, ctx).project;
    let history: History<Project> = emptyHistory<Project>(10_000);
    const recorded: Project[] = [];
    const clipIds = Object.keys(base.ctx.sources);
    const assetIds = all.map((a) => a.id);
    const pick = <T,>(xs: readonly T[]) => xs[rnd(xs.length)];
    const anyItem = () => (p.items.length ? p.items[rnd(p.items.length)] : undefined);
    const anyId = () => anyItem()?.id ?? "none";
    const anyAudio = (): AudioItem | undefined => {
      const a = p.items.filter((it): it is AudioItem => it.kind === "audio");
      return a.length ? a[rnd(a.length)] : undefined;
    };
    const anyTrack = () => p.tracks[rnd(p.tracks.length)].id;
    let clipboard: Item[] = [];
    let changes = 0;
    const counts = { music: 0, sfx: 0, fades: 0, lines: 0, ducked: 0, missing: 0 };
    const seen = new Set<number>();

    for (let step = 0; step < 1500; step++) {
      const total = Math.max(1, projectFrames(p));
      const before = p;
      let next = p;
      const op = rnd(24);
      seen.add(op);
      switch (op) {
        case 0:
        case 1:
        case 2:
          next = addAsset(p, ctx, pick(assetIds), rnd(4) ? rnd(total) : "end", rnd(3) ? undefined : anyTrack()).project;
          break;
        case 3:
          next = insertClip(p, ctx, pick(clipIds), anyTrack(), rnd(2) ? "end" : rnd(total)).project;
          break;
        case 4:
          next = moveItems(p, ctx, [anyId()], rnd(600) - 300, rnd(3) ? undefined : anyTrack());
          break;
        case 5:
        case 6:
          next = trimItem(p, ctx, anyId(), rnd(2) ? "start" : "end", rnd(400) - 200);
          break;
        case 7:
          next = splitItems(p, rnd(2) ? null : [anyId()], rnd(total)).project;
          break;
        case 8:
          next = deleteItems(p, [anyId()], rnd(2) === 1);
          break;
        case 9:
          next = duplicateItems(p, ctx, [anyId(), anyId()]).project;
          break;
        case 10:
          clipboard = p.items.filter(() => rnd(5) === 0);
          next = pasteItems(p, ctx, clipboard, rnd(total), anyTrack(), rnd(4) ? undefined : 60).project;
          break;
        case 11:
          next = setSpeed(p, ctx, anyId(), pick([0.5, 1, 2]));
          break;
        case 12:
        case 13: {
          const a = anyAudio();
          if (a) next = setAudio(p, a.id, { fadeIn: rnd(400) - 20, ...(rnd(2) ? { fadeOut: rnd(400) } : {}), ...(rnd(2) ? { duck: rnd(2) === 0 } : {}), ...(rnd(3) ? {} : { volume: rnd(300) / 100 }) });
          break;
        }
        case 14:
        case 15: {
          const a = anyAudio();
          if (a) next = setVolPoint(p, a.id, rnd(a.dur + 40) - 20, rnd(90) - 75);
          break;
        }
        case 16: {
          const a = anyAudio();
          const v = a?.vol?.length ? pick(a.vol) : undefined;
          if (a && v) next = rnd(2) ? removeVolPoint(p, a.id, v.at) : moveVolPoint(p, a.id, v.at, rnd(a.dur), rnd(2) ? rnd(70) - 60 : undefined);
          break;
        }
        case 17: {
          const a = anyAudio();
          if (a) next = setVolLine(p, a.id, rnd(2) === 0);
          break;
        }
        case 18:
          next = detachSound(p, ctx, anyId()).project;
          break;
        case 19:
          next = setTrackFlag(p, anyTrack(), rnd(2) ? "locked" : "hidden", rnd(4) === 0);
          break;
        case 20: {
          const a = anyAudio();
          if (a) next = setAudio(p, a.id, { muted: rnd(3) === 0 });
          break;
        }
        default: {
          // Refresh: an asset removed (its items stay, missing) or every asset back.
          assets = rnd(2) ? all.filter((a) => a.id !== pick(assetIds)) : all;
          ctx = { ...withAssets(base.ctx, assets), speech, loudness: -19 };
          p = settle(p, ctx).project;
          expect(problems(p, ctx), `step ${step} (refresh)`).toEqual([]);
          continue;
        }
      }
      if (next === p) continue;
      const r = settle(next, ctx);
      expect(problems(r.project, ctx), `step ${step} op ${op}`).toEqual([]);
      expect(settle(r.project, ctx).project, `step ${step}: settle twice`).toBe(r.project);
      history = record(history, before);
      recorded.push(before);
      p = r.project;
      changes++;
      // Gains are finite and never negative; a save reopens with every sound as it was.
      for (const it of p.items) {
        const g = gainAt(p, ctx, it, rnd(total + 30) - 10 + rnd(100) / 100);
        expect(Number.isFinite(g) && g >= 0, `step ${step}: gain ${g} of ${it.id}`).toBe(true);
      }
      if (step % 25 === 0) {
        const back = validateProject(JSON.parse(JSON.stringify(p)), ctx);
        expect(back, `step ${step}: reopen`).not.toBeNull();
        expect(back!.items.filter((it) => it.kind === "audio"), `step ${step}: sounds reopen`).toEqual(p.items.filter((it) => it.kind === "audio"));
      }
      const audios = p.items.filter((it): it is AudioItem => it.kind === "audio");
      if (audios.some((a) => a.origin === "file")) counts.music++;
      if (audios.some((a) => a.origin === "sfx")) counts.sfx++;
      if (audios.some((a) => a.fadeIn || a.fadeOut)) counts.fades++;
      if (audios.some((a) => a.vol)) counts.lines++;
      if (audios.some((a) => a.duck)) counts.ducked++;
      if (missingIds(p, ctx).length) counts.missing++;
      if (p.items.length > 50) {
        const big = p;
        p = settle(deleteItems(p, p.items.filter((_, i) => i % 2 === 0).map((it) => it.id)), ctx).project;
        if (p !== big) {
          history = record(history, big);
          recorded.push(big);
        }
      }
    }
    expect(seen.size).toBe(24);
    expect(changes).toBeGreaterThan(600);
    for (const [what, n] of Object.entries(counts)) expect(n, what).toBeGreaterThan(changes / 20);

    const last = p;
    let cur = p;
    for (let k = recorded.length - 1; k >= 0; k--) {
      const u = undo(history, cur);
      history = u!.history;
      cur = u!.value;
      expect(cur).toBe(recorded[k]);
    }
    expect(undo(history, cur)).toBeNull();
    for (let k = 1; k <= recorded.length; k++) {
      const r = redo(history, cur);
      history = r!.history;
      cur = r!.value;
      expect(cur).toBe(k < recorded.length ? recorded[k] : last);
    }
  });
});
