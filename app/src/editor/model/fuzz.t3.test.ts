/**
 * The T3 fuzz (docs/05 §8.2): 9,000 random operations on VOD #1 (3 seeds × 3,000), each settled the
 * way state.apply settles it, including text ops (trim, split, In / Out, word by word), edge fades,
 * reorder and delete of the first / last clip, captions from words, and a ctx refresh that narrows a
 * proxy window. After every step: 0 rule breaks, and settling again gives the same object. The undo
 * history walks back and forth through exactly the projects it recorded.
 */
import { describe, expect, it } from "vitest";
import { TRANSITION_KINDS, TEXT_ANIM_KINDS } from "./catalog";
import { captionsToText, setTextAnim, setTextPlacement } from "./captions";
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
  setItemProps,
  setSpeed,
  setTrackFlag,
  splitItems,
  trimItem,
} from "./ops";
import { problems, vod1Project } from "./testkit";
import {
  EDGE_IN,
  EDGE_OUT,
  addTransition,
  cutNear,
  mainOrder,
  removeTransitions,
  setEdgeFade,
  setTransition,
  settle,
  useOnEveryCut,
} from "./transitions";
import type { Ctx, Item, MediaItem, Project, SourceInfo, Word } from "./types";

/** mulberry32: a small deterministic PRNG with good low bits. */
function prng(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** Caption words for every clip: one every 0.4 s across its window (VOD seconds), EN and AR. */
function wordsFor(sources: Record<string, SourceInfo>): Record<string, Word[]> {
  const out: Record<string, Word[]> = {};
  let k = 0;
  for (const s of Object.values(sources)) {
    const w: Word[] = [];
    for (let t = s.inS, i = 0; t < s.outS - 0.3; t += i % 4 === 3 ? 1.1 : 0.4, i++) {
      w.push({ i, t0_s: Math.round(t * 1000) / 1000, t1_s: Math.round((t + 0.3) * 1000) / 1000, text: (k++ % 3 === 0 ? "لقطة" : "go") + (i % 5 === 0 ? "," : "") });
    }
    out[s.clipId] = w;
  }
  return out;
}

/**
 * A refresh that narrows one clip's proxy window (the user trimmed it in Review): never past what the
 * project's items of that clip show, so only the hidden handles shrink.
 */
function narrowed(p: Project, ctx: Ctx, rnd: (n: number) => number): Ctx {
  const ids = Object.keys(ctx.sources);
  const id = ids[rnd(ids.length)];
  const s = ctx.sources[id];
  const rate = p.rate.num / p.rate.den;
  const spans = p.items.filter((it): it is Extract<Item, { kind: "media" | "audio" }> => (it.kind === "media" || it.kind === "audio") && it.clipId === id);
  const lo = Math.min(s.inS, ...spans.map((it) => it.srcIn));
  const hi = Math.max(s.outS, ...spans.map((it) => it.srcIn + (it.dur / rate) * it.speed));
  const min = s.min + ((lo - s.min) * rnd(101)) / 100;
  const max = s.max - ((s.max - hi) * rnd(101)) / 100;
  return { ...ctx, sources: { ...ctx.sources, [id]: { ...s, min: Math.min(min, lo), max: Math.max(max, hi) } } };
}

describe("T3 fuzz: 9,000 settled random operations", () => {
  it.each([11, 4242, 90210])("3,000 steps keep every rule, settle is idempotent, undo / redo are exact (seed %i)", (seed) => {
    const rnd = prng(seed);
    const base = vod1Project();
    let ctx: Ctx = { ...base.ctx, words: wordsFor(base.ctx.sources) };
    let p = settle(addTrack(addTrack(base.project, "media").project, "text").project, ctx).project;
    let history: History<Project> = emptyHistory<Project>(10_000);
    const recorded: Project[] = [];
    const clipIds = Object.keys(ctx.sources);
    const kinds = TRANSITION_KINDS.map((k) => k.id);
    const anims = TEXT_ANIM_KINDS.map((k) => k.id);
    const anyItem = () => (p.items.length ? p.items[rnd(p.items.length)].id : "none");
    const anyText = () => {
      const t = p.items.filter((it) => it.kind === "text");
      return t.length ? t[rnd(t.length)].id : "none";
    };
    const anyTrack = () => p.tracks[rnd(p.tracks.length)].id;
    const anyTransition = () => (p.transitions.length ? p.transitions[rnd(p.transitions.length)].id : "x0");
    const mainIds = () => mainOrder(p).map((it) => it.id);
    let clipboard: Item[] = [];
    let changes = 0;
    let drops = 0;
    let refreshes = 0;
    let withTransitions = 0;
    let withAnims = 0;
    let withFades = 0;
    const seen = new Set<number>();

    for (let step = 0; step < 3000; step++) {
      const total = Math.max(1, projectFrames(p));
      const before = p;
      let next = p;
      const op = rnd(30);
      seen.add(op);
      switch (op) {
        case 0:
          next = insertClip(p, ctx, clipIds[rnd(clipIds.length)], rnd(3) ? (mainOrder(p)[0]?.trackId ?? anyTrack()) : anyTrack(), rnd(2) ? "end" : rnd(total)).project;
          break;
        case 1:
          next = moveItems(p, ctx, [anyItem()], rnd(600) - 300, rnd(3) ? undefined : anyTrack());
          break;
        case 2: {
          // Reorder the first or the last clip of MEDIA 1.
          const m = mainIds();
          if (m.length) next = moveItems(p, ctx, [rnd(2) ? m[0] : m[m.length - 1]], rnd(2) ? total : -total);
          break;
        }
        case 3: {
          // Delete the first or the last clip of MEDIA 1.
          const m = mainIds();
          if (m.length > 1) next = deleteItems(p, [rnd(2) ? m[0] : m[m.length - 1]]);
          break;
        }
        case 4:
          next = trimItem(p, ctx, anyItem(), rnd(2) ? "start" : "end", rnd(400) - 200);
          break;
        case 5:
          next = splitItems(p, rnd(2) ? null : [anyItem()], rnd(total)).project;
          break;
        case 6:
          next = deleteItems(p, [anyItem()], rnd(2) === 1);
          break;
        case 7:
          next = duplicateItems(p, ctx, [anyItem(), anyItem()]).project;
          break;
        case 8:
          clipboard = p.items.filter(() => rnd(5) === 0);
          next = pasteItems(p, ctx, clipboard, rnd(total), anyTrack()).project;
          break;
        case 9:
          next = setSpeed(p, ctx, anyItem(), [0.25, 0.5, 1, 1.5, 2, 4][rnd(6)]);
          break;
        case 10:
          next = detachSound(p, ctx, anyItem()).project;
          break;
        case 11:
          next = addText(p, rnd(total), ["GG", "nice shot mate", "لقطة رائعة يا شباب"][rnd(3)]).project;
          break;
        case 12:
          next = setTrackFlag(p, anyTrack(), "locked", rnd(4) === 0);
          break;
        case 13:
        case 14:
        case 15: {
          const c = cutNear(p, rnd(total));
          if (c) {
            const r = addTransition(p, ctx, c.a, kinds[rnd(kinds.length)], rnd(3) ? undefined : rnd(120));
            next = r.project;
          }
          break;
        }
        case 16:
          next = setTransition(p, ctx, anyTransition(), rnd(2) ? { dur: rnd(120) } : { kind: kinds[rnd(kinds.length)] });
          break;
        case 17:
          next = removeTransitions(p, [anyTransition(), ...(rnd(4) ? [] : [EDGE_IN, EDGE_OUT])]);
          break;
        case 18:
          next = useOnEveryCut(p, ctx, anyTransition()).project;
          break;
        case 19:
        case 20:
          next = setEdgeFade(p, rnd(2) ? "in" : "out", rnd(6) ? rnd(150) : null);
          break;
        case 21:
        case 22:
          next = setTextAnim(p, anyText(), rnd(2) ? "in" : "out", rnd(5) ? { kind: anims[rnd(anims.length)], ...(rnd(2) ? { dur: rnd(120) } : {}) } : null);
          break;
        case 23: {
          // Word by word frames as a tool would write them (settle keeps them legal).
          const id = anyText();
          const t = p.items.find((it) => it.id === id);
          if (t && t.kind === "text") {
            const n = t.text.split(/\s+/).filter(Boolean).length + (rnd(6) === 0 ? 1 : 0);
            next = { ...p, items: p.items.map((it) => (it.id === id ? { ...t, wordAt: Array.from({ length: n }, () => rnd(t.dur + 20) - 10) } : it)) };
          }
          break;
        }
        case 24:
          next = setItemProps(p, anyText(), { text: ["a b", "one two three", "x"][rnd(3)] });
          break;
        case 25:
          next = setTextPlacement(p, anyText(), rnd(2) ? "9x16" : "16x9", { x: rnd(101) / 100, y: rnd(101) / 100, ...(rnd(2) ? { size: 10 + rnd(200) } : {}) });
          break;
        case 26: {
          const m = mainOrder(p) as MediaItem[];
          if (m.length) next = captionsToText(p, ctx, [m[rnd(m.length)].id]).project;
          break;
        }
        case 27: {
          // A ctx refresh: no undo step; settle on the new windows.
          ctx = narrowed(p, ctx, rnd);
          refreshes++;
          const r = settle(p, ctx);
          drops += r.dropped.length;
          p = r.project;
          expect(problems(p, ctx), `step ${step} (refresh)`).toEqual([]);
          continue;
        }
        default:
          next = trimItem(p, ctx, anyText(), rnd(2) ? "start" : "end", rnd(120) - 60);
      }
      if (next === p) continue;
      const r = settle(next, ctx);
      drops += r.dropped.length;
      expect(problems(r.project, ctx), `step ${step} op ${op}`).toEqual([]);
      expect(settle(r.project, ctx).project, `step ${step}: settle twice`).toBe(r.project);
      history = record(history, before);
      recorded.push(before);
      p = r.project;
      changes++;
      if (p.transitions.length) withTransitions++;
      if (p.fadeIn !== null || p.fadeOut !== null) withFades++;
      if (p.items.some((it) => it.kind === "text" && (it.animIn || it.animOut))) withAnims++;
      // Keep the project small enough for a fast test.
      if (p.items.length > 80) {
        const big = p;
        p = settle(deleteItems(p, p.items.filter((_, i) => i % 2 === 0).map((it) => it.id)), ctx).project;
        if (p !== big) {
          history = record(history, big);
          recorded.push(big);
        }
      }
    }
    expect(seen.size).toBe(30);
    // The run really exercises T3: most steps change the project, with transitions, fades and
    // animations present for much of it, transitions dropped by edits and refreshes.
    expect(changes).toBeGreaterThan(1000);
    expect(refreshes).toBeGreaterThan(50);
    expect(drops).toBeGreaterThan(5);
    expect(withTransitions).toBeGreaterThan(changes / 8);
    expect(withFades).toBeGreaterThan(changes / 3);
    expect(withAnims).toBeGreaterThan(changes / 3);

    // Undo walks back through exactly what was recorded, redo forward again.
    const last = p;
    let cur = p;
    for (let k = recorded.length - 1; k >= 0; k--) {
      const u = undo(history, cur);
      expect(u).not.toBeNull();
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
