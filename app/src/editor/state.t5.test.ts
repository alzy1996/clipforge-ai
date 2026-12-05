/** The T5 store contract (docs/05 §9.2): audio ctx, imports and SFX, fades / duck / volume line; undo exact; missing kept. */
import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "../engine/client";
import { JOB_IDS } from "../engine/mockScenarios";
import { createMockTransport, type MockTransport } from "../engine/mockTransport";
import { problems, testAssets } from "./model/testkit";
import type { AudioItem, Project } from "./model/types";
import { COALESCE, createEditorStore, dbToGain, gainAt, isMissing } from "./state";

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

describe("T5 in the store", () => {
  it("the catalog's SFX are sources from the start; setAudioCtx adds files, speech and loudness without an undo step", async () => {
    const { s, p } = await editor();
    expect(s.getState().ctx.sources["boom_3"]).toMatchObject({ kind: "sfx", media: "audio", max: 1.5 });
    const before = p();
    const steps = s.getState().history.past.length;
    s.getState().setAudioCtx({ assets: testAssets(), speech: [{ t0: 5, t1: 4 }, { t0: 1, t1: 3 }, { t0: 2, t1: 6 }], loudness: -21 });
    const ctx = s.getState().ctx;
    expect(ctx.sources["song"]).toMatchObject({ kind: "file", media: "audio", lufs: -14, max: 120 });
    expect(ctx.speech).toEqual([{ t0: 1, t1: 6 }]);
    expect(ctx.loudness).toBe(-21);
    expect(p()).toBe(before);
    expect(s.getState().history.past.length).toBe(steps);
    // Clip sources are untouched.
    expect(Object.values(ctx.sources).filter((x) => x.kind === "clip").length).toBe(s.getState().clips.length);
  });

  it("addAsset puts a song at the playhead at the default level and selects it; fades and the line edit it; undo walks back", async () => {
    const { s, p, later } = await editor();
    s.getState().setAudioCtx({ assets: testAssets(), loudness: -20 });
    s.getState().setPlayhead(45);
    const id = s.getState().addAsset("song");
    expect(id).not.toBeNull();
    expect(s.getState().selection).toEqual([id]);
    const it = p().items.find((x) => x.id === id) as AudioItem;
    expect(it).toMatchObject({ kind: "audio", start: 45, origin: "file" });
    expect(it.volume).toBeCloseTo(dbToGain(-18), 6);
    expect("duck" in it).toBe(false); // VOD #1 has no mic track
    const added = p();
    // A fade slider coalesces into one step.
    for (const v of [10, 20, 30]) {
      expect(s.getState().setAudio(id!, { fadeIn: v }, COALESCE.audio(id!, "fadeIn"))).toBe(true);
      later(50);
    }
    expect(s.getState().setVolPoint(id!, 60, -6)).toBe(true);
    const cur = p().items.find((x) => x.id === id) as AudioItem;
    expect(cur).toMatchObject({ fadeIn: 30, vol: [{ at: 60, gainDb: -6 }] });
    expect(gainAt(p(), s.getState().ctx, cur, 45 + 15)).toBeCloseTo(cur.volume * Math.SQRT1_2 * dbToGain(-6), 9);
    expect(problems(p(), s.getState().ctx)).toEqual([]);
    s.getState().undo();
    s.getState().undo();
    expect(p()).toBe(added);
  });

  it("an asset that leaves the list keeps its items (marked missing), and they resolve when it comes back", async () => {
    const { s, p } = await editor();
    s.getState().setAudioCtx({ assets: testAssets() });
    const id = s.getState().addAsset("song", 0)!;
    const withSong = p();
    s.getState().setAudioCtx({ assets: testAssets().filter((a) => a.id !== "song") });
    expect(p().items.find((x) => x.id === id)).toBeDefined();
    expect(isMissing(s.getState().ctx, p().items.find((x) => x.id === id)!)).toBe(true);
    s.getState().setAudioCtx({ assets: testAssets() });
    expect(isMissing(s.getState().ctx, p().items.find((x) => x.id === id)!)).toBe(false);
    expect(p().items.find((x) => x.id === id)).toEqual(withSong.items.find((x) => x.id === id));
  });
});
