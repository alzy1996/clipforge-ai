/** The T4 store contract (docs/05 §9.1): keyed edits, K, zoom punch, ramps, freeze frame, stickers, effects, colour; undo exact. */
import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "../engine/client";
import { JOB_IDS } from "../engine/mockScenarios";
import { createMockTransport, type MockTransport } from "../engine/mockTransport";
import { keyAction } from "./keys";
import { keysOf } from "./model/keys";
import { problems } from "./model/testkit";
import { mainOrder } from "./model/transitions";
import type { MediaItem, Project } from "./model/types";
import { COALESCE, createEditorStore, evalProp } from "./state";

type Store = ReturnType<typeof createEditorStore>;
let open: { t: MockTransport; c: EngineClient; s: Store }[] = [];

afterEach(() => {
  for (const { t, c, s } of open) {
    s.getState().dispose();
    c.stop();
    t.dispose();
  }
  open = [];
});

async function editor() {
  const t = createMockTransport({ latencyMs: 1, speed: 50 });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  c.start();
  await c.call("job.list", {}).catch(() => undefined);
  let ms = 0;
  const s = createEditorStore({ call: (cmd, args) => c.call(cmd, args), frame: () => () => undefined, now: () => ms });
  open.push({ t, c, s });
  await s.getState().load(JOB_IDS.vod1);
  return { s, p: () => s.getState().project as Project, later: (dt: number) => (ms += dt) };
}

describe("T4 in the store", () => {
  it("setPropAt: base without keys, then K, then a keyed edit at another frame; undo walks back", async () => {
    const { s, p } = await editor();
    const a = mainOrder(p())[0] as MediaItem;
    s.getState().setPlayhead(a.start + 10);
    expect(s.getState().setPropAt(a.id, "scale", 1.5)).toBe("base");
    s.getState().select([a.id]);
    expect(keyAction({ code: "KeyK", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })).toBe("keyframe");
    expect(s.getState().toggleKeys()).toBe(true);
    expect(keysOf(s.getState().project!.items.find((x) => x.id === a.id)!, "scale")).toEqual([{ at: 10, v: 1.5, ease: "linear" }]);
    expect(s.getState().setPropAt(a.id, "scale", 2, { frame: a.start + 40 })).toBe("keyed");
    const it = p().items.find((x) => x.id === a.id)!;
    expect(evalProp(it, "scale", 25)).toBeCloseTo(1.75, 12);
    s.getState().undo();
    s.getState().undo();
    s.getState().undo();
    expect(p().items.find((x) => x.id === a.id)).toEqual(a);
  });

  it("a slider drag coalesces into one undo step", async () => {
    const { s, p, later } = await editor();
    const a = mainOrder(p())[0];
    const before = p();
    for (const v of [0.6, 0.7, 0.8]) {
      s.getState().setTransform(a.id, { opacity: v }, COALESCE.prop(a.id, "opacity"));
      later(100);
    }
    s.getState().undo();
    expect(p()).toBe(before);
  });

  it("ramp preset, freeze frame, sticker, effect, colour: each one undo step, no rule broken", async () => {
    const { s, p } = await editor();
    const ctx = () => s.getState().ctx;
    const a = mainOrder(p())[0] as MediaItem;
    expect(s.getState().applyRampPreset(a.id, "slowmoHit")).toBe(true);
    expect((p().items.find((x) => x.id === a.id) as MediaItem).ramp).toHaveLength(6);
    s.getState().setPlayhead(a.start + 30);
    const still = s.getState().freezeFrame(a.id);
    expect(still).not.toBeNull();
    expect(s.getState().selection).toEqual([still]);
    const st = s.getState().addSticker("arrow");
    const fx = s.getState().addEffect("blur");
    expect(st && fx).toBeTruthy();
    expect(p().tracks[p().tracks.length - 1].kind).toBe("fx");
    expect(s.getState().setColor(a.id, { look: "teal" })).toBe(false); // unknown look: neutral → nothing to set
    expect(s.getState().setColor(a.id, { look: "tealOrange" })).toBe(true);
    expect(s.getState().zoomPunch(st!)).toBe(true);
    expect(problems(p(), ctx())).toEqual([]);
    for (let i = 0; i < 6; i++) s.getState().undo();
    expect(p().items.find((x) => x.id === a.id)).toEqual(a);
    expect(p().items.some((x) => x.kind === "still" || x.kind === "sticker" || x.kind === "effect")).toBe(false);
  });
});
