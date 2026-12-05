/**
 * The T4 fuzz (docs/05 §9.1), on the T3 fuzz's pattern: 6,000 random operations on VOD #1 (3 seeds ×
 * 2,000), each settled the way state.apply settles it, mixing T2 / T3 edits with transforms, keys
 * (setPropAt, K, zoom punch, key moves), speed ramps and presets, freeze frames, stickers, effects,
 * crop, colour, facecam PiP and a ctx refresh that narrows a proxy window. After every step: 0 rule
 * breaks (testkit problems, which include dur = f(srcLen) through the time map), and settling again
 * gives the same object. Undo / redo walk exactly through the recorded projects.
 */
import { describe, expect, it } from "vitest";
import { TRANSITION_KINDS } from "./catalog";
import { EFFECT_KINDS, LOOKS, RAMP_PRESETS } from "./catalogT4";
import { emptyHistory, record, redo, undo, type History } from "./history";
import {
  addText,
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
import { problems, vod1Project } from "./testkit";
import { srcEndOf } from "./timeMap";
import { addTransition, cutNear, mainOrder, setEdgeFade, settle } from "./transitions";
import { EASES, type Ctx, type Item, type KeyProp, type MediaItem, type Project, type StickerShape } from "./types";
import {
  addEffect,
  addSticker,
  clearKeys,
  facecamPip,
  freezeFrame,
  moveKey,
  rampPreset,
  setColor,
  setCrop,
  setEffect,
  setKey,
  setPropAt,
  setRamp,
  setSticker,
  setTransform,
  toggleKeysAt,
  zoomPunch,
} from "./visual";

function prng(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** A refresh that narrows one clip's window, never past what the project's items of that clip show. */
function narrowed(p: Project, ctx: Ctx, rnd: (n: number) => number): Ctx {
  const ids = Object.keys(ctx.sources);
  const id = ids[rnd(ids.length)];
  const s = ctx.sources[id];
  const rate = p.rate.num / p.rate.den;
  let lo = s.inS;
  let hi = s.outS;
  for (const it of p.items) {
    if ((it.kind === "media" || it.kind === "audio") && it.clipId === id) {
      lo = Math.min(lo, it.srcIn);
      hi = Math.max(hi, srcEndOf(it, rate));
    }
    if (it.kind === "still" && it.clipId === id) {
      lo = Math.min(lo, it.srcAt);
      hi = Math.max(hi, it.srcAt);
    }
  }
  const min = s.min + ((lo - s.min) * rnd(101)) / 100;
  const max = s.max - ((s.max - hi) * rnd(101)) / 100;
  return { ...ctx, sources: { ...ctx.sources, [id]: { ...s, min: Math.min(min, lo), max: Math.max(max, hi) } } };
}

const PROPS: KeyProp[] = ["x", "y", "scale", "rotation", "opacity", "amount"];
const SHAPES: StickerShape[] = ["arrow", "circle", "ring", "box", "killBadge"];

describe("T4 fuzz: 6,000 settled random operations", () => {
  it.each([7, 2024, 31337])("2,000 steps keep every rule, settle is idempotent, undo / redo are exact (seed %i)", (seed) => {
    const rnd = prng(seed);
    const base = vod1Project();
    let ctx: Ctx = base.ctx;
    let p = settle(addTrack(addTrack(base.project, "media").project, "text").project, ctx).project;
    let history: History<Project> = emptyHistory<Project>(10_000);
    const recorded: Project[] = [];
    const clipIds = Object.keys(ctx.sources);
    const kinds = TRANSITION_KINDS.map((k) => k.id);
    const anyItem = () => (p.items.length ? p.items[rnd(p.items.length)] : undefined);
    const anyId = () => anyItem()?.id ?? "none";
    const anyMedia = (): MediaItem | undefined => {
      const m = p.items.filter((it): it is MediaItem => it.kind === "media");
      return m.length ? m[rnd(m.length)] : undefined;
    };
    const anyTrack = () => p.tracks[rnd(p.tracks.length)].id;
    const pick = <T,>(xs: readonly T[]) => xs[rnd(xs.length)];
    let clipboard: Item[] = [];
    let changes = 0;
    const counts = { ramped: 0, keyed: 0, stills: 0, stickers: 0, effects: 0 };
    const seen = new Set<number>();

    for (let step = 0; step < 2000; step++) {
      const total = Math.max(1, projectFrames(p));
      const before = p;
      let next = p;
      const op = rnd(32);
      seen.add(op);
      switch (op) {
        case 0:
          next = insertClip(p, ctx, pick(clipIds), rnd(3) ? (mainOrder(p)[0]?.trackId ?? anyTrack()) : anyTrack(), rnd(2) ? "end" : rnd(total)).project;
          break;
        case 1:
          next = moveItems(p, ctx, [anyId()], rnd(600) - 300, rnd(3) ? undefined : anyTrack());
          break;
        case 2:
        case 3:
          next = trimItem(p, ctx, anyId(), rnd(2) ? "start" : "end", rnd(300) - 150);
          break;
        case 4:
          next = splitItems(p, rnd(2) ? null : [anyId()], rnd(total)).project;
          break;
        case 5:
          next = deleteItems(p, [anyId()], rnd(2) === 1);
          break;
        case 6:
          next = duplicateItems(p, ctx, [anyId(), anyId()]).project;
          break;
        case 7:
          clipboard = p.items.filter(() => rnd(5) === 0);
          next = pasteItems(p, ctx, clipboard, rnd(total), anyTrack(), rnd(4) ? undefined : 60).project;
          break;
        case 8:
          next = setSpeed(p, ctx, anyId(), pick([0.25, 0.5, 1, 1.5, 2, 4]));
          break;
        case 9:
        case 10: {
          // A ramp of 2 … 6 points around the item's source span (some outside it), speeds 0.2 … 4.5.
          const m = anyMedia();
          if (m) {
            const n = 2 + rnd(5);
            const pts = Array.from({ length: n }, () => ({ src: m.srcIn - 1 + (rnd(1000) / 1000) * (m.srcLen + 2), speed: 0.2 + rnd(431) / 100 }));
            next = setRamp(p, ctx, m.id, rnd(8) ? pts : null);
          }
          break;
        }
        case 11: {
          const m = anyMedia();
          if (m) {
            const pts = rampPreset(m, pick(RAMP_PRESETS).id);
            if (pts) next = setRamp(p, ctx, m.id, pts);
          }
          break;
        }
        case 12:
        case 13:
          next = setPropAt(p, anyId(), pick(PROPS), rnd(total), rnd(500) / 100 - 1.5).project;
          break;
        case 14:
          next = toggleKeysAt(p, anyId(), rnd(total));
          break;
        case 15: {
          const it = anyItem();
          if (it) next = setKey(p, it.id, pick(PROPS), rnd(it.dur + 40) - 20, rnd(400) / 100 - 1, pick(EASES));
          break;
        }
        case 16: {
          const it = anyItem();
          if (it && it.kind !== "audio" && it.kf) {
            const prop = pick(Object.keys(it.kf) as KeyProp[]);
            const keys = it.kf[prop];
            if (keys?.length) next = rnd(4) ? moveKey(p, it.id, prop, pick(keys).at, rnd(it.dur)) : clearKeys(p, it.id, rnd(2) ? prop : undefined, rnd(total));
          }
          break;
        }
        case 17: {
          const it = anyItem();
          if (it) next = zoomPunch(p, it.id, it.start + rnd(it.dur));
          break;
        }
        case 18:
          next = freezeFrame(p, ctx, rnd(2) ? null : anyId(), rnd(total)).project;
          break;
        case 19:
          next = addSticker(p, pick(SHAPES), rnd(total), rnd(2) ? "#00ff00" : undefined).project;
          break;
        case 20:
          next = setSticker(p, anyId(), { shape: pick(SHAPES), counts: Array.from({ length: rnd(40) }, () => ({ at: rnd(200) - 20, n: rnd(9) })) });
          break;
        case 21:
          next = addEffect(p, pick(EFFECT_KINDS).id, rnd(total), rnd(2) ? rnd(200) : undefined).project;
          break;
        case 22:
          next = setEffect(p, anyId(), { amount: rnd(150) / 100, params: { freq: rnd(50), threshold: rnd(100) / 100 }, ...(rnd(3) ? {} : { fx: pick(EFFECT_KINDS).id }) });
          break;
        case 23:
          next = setCrop(p, anyId(), rnd(6) ? { l: rnd(80) / 100, t: rnd(80) / 100, r: rnd(80) / 100, b: rnd(80) / 100 } : null);
          break;
        case 24:
          next = setColor(p, anyId(), rnd(6) ? { look: rnd(3) ? pick(LOOKS).id : null, exposure: rnd(50) / 10 - 2.5, saturation: rnd(25) / 10 } : null);
          break;
        case 25:
          next = facecamPip(p, ctx, anyId(), { r: rnd(50) / 100, b: rnd(50) / 100 }).project;
          break;
        case 26:
          next = setTransform(p, anyId(), { x: rnd(400) / 100 - 2, scale: rnd(1200) / 100, rotation: rnd(9000) - 4500, opacity: rnd(150) / 100 });
          break;
        case 27: {
          const c = cutNear(p, rnd(total));
          if (c) next = addTransition(p, ctx, c.a, pick(kinds)).project;
          break;
        }
        case 28:
          next = setEdgeFade(p, rnd(2) ? "in" : "out", rnd(6) ? rnd(150) : null);
          break;
        case 29:
          next = rnd(2) ? addText(p, rnd(total), "GG").project : detachSound(p, ctx, anyId()).project;
          break;
        case 30:
          next = setTrackFlag(p, anyTrack(), "locked", rnd(4) === 0);
          break;
        default: {
          ctx = narrowed(p, ctx, rnd);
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
      if (p.items.some((it) => it.kind === "media" && it.ramp)) counts.ramped++;
      if (p.items.some((it) => it.kind !== "audio" && it.kf)) counts.keyed++;
      if (p.items.some((it) => it.kind === "still")) counts.stills++;
      if (p.items.some((it) => it.kind === "sticker")) counts.stickers++;
      if (p.items.some((it) => it.kind === "effect")) counts.effects++;
      if (p.items.length > 60) {
        const big = p;
        p = settle(deleteItems(p, p.items.filter((_, i) => i % 2 === 0).map((it) => it.id)), ctx).project;
        if (p !== big) {
          history = record(history, big);
          recorded.push(big);
        }
      }
    }
    expect(seen.size).toBe(32);
    // The run really exercises T4: ramps, keys, stills, stickers and effects are present for much of it.
    expect(changes).toBeGreaterThan(800);
    for (const [what, n] of Object.entries(counts)) expect(n, what).toBeGreaterThan(changes / 10);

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
