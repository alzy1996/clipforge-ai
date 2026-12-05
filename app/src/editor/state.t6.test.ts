/** The T6 store contract (docs/05 §9.3): Auto Montage is ONE undo step and asks before replacing edits. */
import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "../engine/client";
import { JOB_IDS } from "../engine/mockScenarios";
import { createMockTransport, type MockTransport } from "../engine/mockTransport";
import { problems, testAssets } from "./model/testkit";
import type { Project } from "./model/types";
import { createEditorStore, montageTitle } from "./state";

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
  const s = createEditorStore({ call: (cmd, args) => c.call(cmd, args), frame: () => () => undefined, now: () => 0 });
  open.push({ t, c, s });
  await s.getState().load(JOB_IDS.vod1);
  return { s, p: () => s.getState().project as Project };
}

describe("applyAutoMontage", () => {
  it("replaces an untouched first-open timeline as one undo step; undo brings the old one back", async () => {
    const { s, p } = await editor();
    s.getState().setAudioCtx({ assets: testAssets(), loudness: -20 });
    const before = p();
    const steps = s.getState().history.past.length;
    const r = await s.getState().applyAutoMontage({ music: "song", pace: "calm", length: "all", lang: "en" });
    expect(r.state).toBe("done");
    expect(s.getState().history.past.length).toBe(steps + 1);
    const m = p();
    expect(m.montage).toMatchObject({ pace: "calm", length: "all", music: "song" });
    expect(r).toEqual({ state: "done", songEnd: m.montage?.songEnd ?? null });
    const title = m.items.find((it) => it.kind === "text" && it.start === 0);
    expect(title).toMatchObject({ text: montageTitle("en", s.getState().vod?.game_id) });
    expect(problems(m, s.getState().ctx)).toEqual([]);
    s.getState().undo();
    expect(p()).toBe(before);
    s.getState().redo();
    expect(p()).toEqual(m);
  });

  it("a montage not edited since is replaced without asking (Calm → Fast); the same again adds no step", async () => {
    const { s, p } = await editor();
    expect((await s.getState().applyAutoMontage({ music: null, pace: "calm", length: "all", lang: "ar" })).state).toBe("done");
    const steps = s.getState().history.past.length;
    expect((await s.getState().applyAutoMontage({ music: null, pace: "fast", length: "all", lang: "ar" })).state).toBe("done");
    expect(p().montage?.pace).toBe("fast");
    expect(s.getState().history.past.length).toBe(steps + 1);
    expect((await s.getState().applyAutoMontage({ music: null, pace: "fast", length: "all", lang: "ar" })).state).toBe("unchanged");
    expect(s.getState().history.past.length).toBe(steps + 1);
    // Built in Arabic, asked again in English: still untouched, so no question.
    expect((await s.getState().applyAutoMontage({ music: null, pace: "calm", length: "all", lang: "en" })).state).toBe("done");
  });

  it("asks first when the project has edits; with confirm it replaces them in one step and undo restores them", async () => {
    const { s, p } = await editor();
    s.getState().addTextAtPlayhead("mine");
    const edited = p();
    const steps = s.getState().history.past.length;
    expect(await s.getState().applyAutoMontage({ music: null, pace: "calm", length: "all", lang: "en" })).toEqual({ state: "needsConfirm" });
    expect(p()).toBe(edited);
    expect(s.getState().history.past.length).toBe(steps);
    expect((await s.getState().applyAutoMontage({ music: null, pace: "calm", length: "all", lang: "en", confirm: true })).state).toBe("done");
    expect(s.getState().history.past.length).toBe(steps + 1);
    expect(p().items.some((it) => it.kind === "text" && it.text === "mine")).toBe(false);
    s.getState().undo();
    expect(p()).toBe(edited);
    // An edit after a montage also asks.
    s.getState().redo();
    s.getState().addTextAtPlayhead("again");
    expect((await s.getState().applyAutoMontage({ music: null, pace: "fast", length: "all", lang: "en" })).state).toBe("needsConfirm");
  });
});
