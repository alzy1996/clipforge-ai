/**
 * The T3 store contract (docs/05 §8.2): transitions, edge fades, text animations and placement,
 * word-by-word captions, settle on every change / refresh / undo, and the dropped-transitions signal.
 */
import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "../engine/client";
import { JOB_IDS } from "../engine/mockScenarios";
import { createMockTransport, type MockTransport } from "../engine/mockTransport";
import type { ClipRow } from "../engine/types";
import { mainTrack, projectFrames } from "./model/ops";
import { problems } from "./model/testkit";
import { cuts, mainOrder } from "./model/transitions";
import type { MediaItem, Project, TextItem } from "./model/types";
import { COALESCE, COALESCE_MS, EDGE_IN, createEditorStore, type Caller, type EditorDeps } from "./state";

type Store = ReturnType<typeof createEditorStore>;
let open: { t: MockTransport; c: EngineClient; stores: Store[] }[] = [];

afterEach(() => {
  for (const { t, c, stores } of open) {
    for (const s of stores) s.getState().dispose();
    c.stop();
    t.dispose();
  }
  open = [];
});

/** A store on the fake engine with VOD #1 open (kept ranks 1, 2, 4 on MEDIA 1: two cuts). */
async function editor(deps: Partial<EditorDeps> = {}, wrap?: (call: Caller) => Caller) {
  const t = createMockTransport({ latencyMs: 1, speed: 50 });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  const entry = { t, c, stores: [] as Store[] };
  open.push(entry);
  c.start();
  await c.call("job.list", {}).catch(() => undefined);
  let ms = 0;
  const base: Caller = (cmd, args) => c.call(cmd, args);
  const s = createEditorStore({ call: wrap ? wrap(base) : base, frame: () => () => undefined, now: () => ms, ...deps });
  entry.stores.push(s);
  await s.getState().load(JOB_IDS.vod1);
  return {
    t,
    s,
    later: (dt: number) => {
      ms += dt;
    },
    p: () => s.getState().project as Project,
  };
}

const ctxOf = (s: Store) => s.getState().ctx;
const clean = (s: Store) => expect(problems(s.getState().project as Project, ctxOf(s))).toEqual([]);

describe("transitions in the store", () => {
  it("adds the default Crossfade on a cut, selects it and remembers the kind; undo / redo are exact", async () => {
    const { s, p } = await editor();
    expect(s.getState().lastTransitionKind).toBe("fade");
    const order = mainOrder(p());
    expect(order.length).toBeGreaterThanOrEqual(3);
    const before = p();
    const r = s.getState().addTransition(order[0].id);
    expect(r).toEqual({ id: expect.stringMatching(/^x\d+$/) });
    const id = (r as { id: string }).id;
    expect(p().transitions).toEqual([{ id, a: order[0].id, kind: "fade", dur: 15 }]);
    expect(s.getState().selection).toEqual([id]);
    clean(s);
    const r2 = s.getState().addTransition(order[1].id, "wipeL");
    expect(s.getState().lastTransitionKind).toBe("wipeL");
    expect(p().transitions.map((t) => [t.kind, t.dur])).toEqual([
      ["fade", 15],
      ["wipeL", 12],
    ]);
    const after = p();
    s.getState().undo();
    s.getState().undo();
    expect(p()).toEqual(before);
    s.getState().redo();
    s.getState().redo();
    expect(p()).toEqual(after);
    expect(r2).toHaveProperty("id");
  });

  it("says why it cannot add: not ready, no cut after the last clip, unknown kind, locked MEDIA 1", async () => {
    const t = createMockTransport({ latencyMs: 1 });
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    open.push({ t, c, stores: [] });
    const idle = createEditorStore({ call: (cmd, args) => c.call(cmd, args) });
    open[open.length - 1].stores.push(idle);
    expect(idle.getState().addTransition("i1")).toEqual({ why: "notReady" });

    const { s, p } = await editor();
    const order = mainOrder(p());
    expect(s.getState().addTransition(order[order.length - 1].id)).toEqual({ why: "noCut" });
    expect(s.getState().addTransition(order[0].id, "custom")).toEqual({ why: "badKind" });
    s.getState().setTrackFlag(mainTrack(p())!.id, "locked", true);
    expect(s.getState().addTransition(order[0].id)).toEqual({ why: "locked" });
    expect(p().transitions).toEqual([]);
  });

  it("refuses a hand-set length that does not fit and says what fits", async () => {
    const { s, p } = await editor();
    const a = mainOrder(p())[0].id;
    const r = s.getState().addTransition(a, "fade", 100_000);
    expect(r).toMatchObject({ why: "short", fits: s.getState().limitsFor(a)?.max });
    expect(p().transitions).toEqual([]);
  });

  it("swaps a kind (a hand-set length stays), stretches with one undo step per coalesce key", async () => {
    const { s, p, later } = await editor();
    const a = mainOrder(p())[0].id;
    const id = (s.getState().addTransition(a) as { id: string }).id;
    const steps = s.getState().history.past.length;
    s.getState().setTransitionDur(id, 18, COALESCE.transDur(id));
    later(100);
    s.getState().setTransitionDur(id, 21, COALESCE.transDur(id));
    expect(s.getState().history.past.length).toBe(steps + 1);
    expect(p().transitions[0]).toMatchObject({ dur: 21, manual: true });
    later(COALESCE_MS + 1);
    expect(s.getState().swapTransitionKind(id, "pushL")).toBe(true);
    expect(p().transitions[0]).toMatchObject({ kind: "pushL", dur: 21, manual: true });
    expect(s.getState().lastTransitionKind).toBe("pushL");
    expect(s.getState().swapTransitionKind(id, "pushL")).toBe(false);
    expect(s.getState().limitsFor(id)).toEqual({ min: 3, max: expect.any(Number) });
    expect(s.getState().limitsFor("x999")).toBeNull();
    clean(s);
  });

  it("deletes selected transitions and edge fades with no ripple; Ctrl+C ignores them", async () => {
    const { s, p } = await editor();
    const a = mainOrder(p())[0].id;
    const id = (s.getState().addTransition(a) as { id: string }).id;
    s.getState().setEdgeFade("in", 15);
    s.getState().select([id, EDGE_IN, "edge:out"]);
    expect(s.getState().selection).toEqual([id, EDGE_IN]); // edge:out is not set
    const items = p().items;
    s.getState().copy();
    expect(s.getState().clipboard).toEqual([]);
    s.getState().deleteSelection(true);
    expect(p().transitions).toEqual([]);
    expect(p().fadeIn).toBeNull();
    expect(p().items).toBe(items);
    expect(s.getState().selection).toEqual([]);
    expect(s.getState().dropped.seq).toBe(0); // a removal is not a drop
  });

  it("drops a transition whose clip became the last one, once, with an undoable signal", async () => {
    const { s, p } = await editor();
    const order = mainOrder(p());
    const penult = order[order.length - 2];
    s.getState().addTransition(penult.id);
    s.getState().select([order[order.length - 1].id]);
    s.getState().deleteSelection(false);
    expect(p().transitions).toEqual([]);
    expect(s.getState().dropped).toEqual({ n: 1, seq: 1, undo: true });
    s.getState().undo();
    expect(p().transitions).toHaveLength(1);
    expect(s.getState().dropped.seq).toBe(1); // undo drops nothing
    clean(s);
  });

  it("use on every cut copies kind and length and reports cuts with no room", async () => {
    const { s, p } = await editor();
    const order = mainOrder(p());
    const id = (s.getState().addTransition(order[0].id, "dipBlack") as { id: string }).id;
    const r = s.getState().useOnEveryCut(id);
    expect(r).toEqual({ changed: true, skipped: 0 });
    expect(p().transitions.map((t) => t.kind)).toEqual(cuts(p()).map(() => "dipBlack"));
    expect(s.getState().useOnEveryCut(id)).toEqual({ changed: false, skipped: 0 });
    clean(s);
  });

  it("edge fades: set, clamp, coalesce, remove; limitsFor names 0.1 … 3 s", async () => {
    const { s, p, later } = await editor();
    expect(s.getState().setEdgeFade("out", 30, COALESCE.fade("out"))).toBe(true);
    const steps = s.getState().history.past.length;
    later(10);
    s.getState().setEdgeFade("out", 999, COALESCE.fade("out"));
    expect(p().fadeOut).toBe(90);
    expect(s.getState().history.past.length).toBe(steps);
    expect(s.getState().limitsFor("edge:out")).toEqual({ min: 3, max: 90 });
    expect(s.getState().setEdgeFade("out", null)).toBe(true);
    expect(p().fadeOut).toBeNull();
  });

  it("settles on a ctx refresh that takes a transition's handles away: dropped without an undo step", async () => {
    let narrow = false;
    let target = "";
    const wrap =
      (call: Caller): Caller =>
      async (cmd, args) => {
        const r = await call(cmd, args);
        if (cmd === "clips.list" && narrow) {
          const clips = (r as { clips: ClipRow[] }).clips.map((c) => (c.id === target ? { ...c, in_s: c.in_s + 10, user_in_s: null } : c));
          return { clips } as typeof r;
        }
        return r;
      };
    const { s, p } = await editor({}, wrap);
    const order = mainOrder(p()) as MediaItem[];
    target = order[1].clipId; // b of the first cut: its head handle goes
    s.getState().addTransition(order[0].id);
    const steps = s.getState().history.past.length;
    narrow = true;
    await s.getState().load(JOB_IDS.vod1); // the same scan again = refresh
    expect(p().transitions).toEqual([]);
    expect(s.getState().dropped).toEqual({ n: 1, seq: 1, undo: false });
    expect(s.getState().history.past.length).toBe(steps);
  });
});

describe("text animations, placement and captions in the store", () => {
  it("sets In / Out with catalog defaults and 9:16 placement into at916", async () => {
    const { s, p } = await editor();
    s.getState().setPlayhead(0);
    s.getState().addTextAtPlayhead("Nice shot");
    const id = s.getState().selection[0];
    expect(s.getState().setTextAnim(id, "in", { kind: "pop" })).toBe(true);
    expect(s.getState().setTextAnim(id, "out", { kind: "fade", dur: 9 }, COALESCE.anim(id, "out"))).toBe(true);
    const it = p().items.find((x) => x.id === id) as TextItem;
    expect(it.animIn).toEqual({ kind: "pop", dur: 12 });
    expect(it.animOut).toEqual({ kind: "fade", dur: 9 });
    expect(s.getState().setTextAnim(id, "out", { kind: "kinetic" })).toBe(false); // In only
    expect(s.getState().setTextPlacement(id, "9x16", { y: 0.3 })).toBe(true);
    const placed = p().items.find((x) => x.id === id) as TextItem;
    expect(placed.at916).toEqual({ x: it.x, y: 0.3, size: it.style.size * 0.75 });
    expect(placed.y).toBe(it.y);
    clean(s);
  });

  it("makes word-by-word captions from clip.words (loaded once per clip) on a Captions track", async () => {
    const { s, p, t } = await editor();
    const order = mainOrder(p()) as MediaItem[];
    const en = order.find((m) => m.clipId === "c_55ebb8815734");
    expect(en).toBeDefined();
    const r = await s.getState().captionsToText([en!.id]);
    expect(r.why).toBeUndefined();
    expect(r.ids.length).toBeGreaterThan(1);
    expect(s.getState().selection).toEqual(r.ids);
    const texts = r.ids.map((id) => p().items.find((x) => x.id === id) as TextItem);
    const track = p().tracks.find((tr) => tr.id === texts[0].trackId);
    expect(track).toMatchObject({ kind: "text", role: "captions", hidden: false });
    for (const tx of texts) {
      expect(tx.animIn?.kind).toBe("kinetic");
      expect(tx.text).toBe(tx.text.toUpperCase());
      expect(tx.at916?.y).toBe(0.25); // the profile's caption_y["916_A"]
      expect(tx.wordAt).not.toBeNull();
    }
    expect(s.getState().ctx.captionPreset?.caption_y["916_A"]).toBe(0.25);
    clean(s);
    const sentWords = () => t.sent.filter((l) => l.includes('"clip.words"')).length;
    const n = sentWords();
    await s.getState().loadWords([en!.clipId]);
    expect(sentWords()).toBe(n);
  });

  it("says noWords for a clip without words", async () => {
    const { s, p } = await editor();
    const other = (mainOrder(p()) as MediaItem[]).find((m) => m.clipId !== "c_55ebb8815734" && m.clipId !== "c_999f64053d06");
    expect(other).toBeDefined();
    const before = p();
    await expect(s.getState().captionsToText([other!.id])).resolves.toEqual({ ids: [], why: "noWords" });
    expect(p()).toBe(before);
  });
});

describe("the play clock and the clipboard use the exact rate", () => {
  it("plays one second as srcRate frames and keeps the clipboard's rate", async () => {
    let cb: ((ms: number) => void) | null = null;
    const { s, p } = await editor({
      frame: (f) => {
        cb = f;
        return () => {
          cb = null;
        };
      },
    });
    s.setState({ project: { ...p(), rate: { num: 30000, den: 1001 } } });
    s.getState().setPlayhead(0);
    s.getState().play();
    (cb as unknown as (ms: number) => void)(1000);
    (cb as unknown as (ms: number) => void)(1200);
    expect(s.getState().playhead).toBeCloseTo((0.2 * 30000) / 1001, 6);
    s.getState().pause();
    s.getState().select([p().items[0].id]);
    s.getState().copy();
    expect(s.getState().clipboardFps).toBeCloseTo(30000 / 1001, 9);
    expect(projectFrames(p())).toBeGreaterThan(0);
  });
});
