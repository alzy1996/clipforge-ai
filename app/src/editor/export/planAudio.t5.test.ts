/**
 * The app ↔ engine plan check for sounds (T5 lesson from T4: the two plans drifted apart). An app-built
 * plan with audio items (MEDIA 1 mixed sound under a transition, a detached sound with v4 fades and a
 * volume line, a sped clip's varispeed game sound, a ramped one) goes through the export wire and is
 * compared with the committed fixture fixtures/plan_t5_audio.json; engine/tests/unit/test_plan_fixture.py
 * runs that same file through timeline.check_plan. A change to the plan or the wire fails here until the
 * fixture is rewritten (UPDATE_PLAN_FIXTURE=1 npx vitest run src/editor/export/planAudio.t5.test.ts),
 * and then the engine test says whether the engine still reads it.
 */
import { describe, expect, it } from "vitest";
import { setAudio, setVolPoint } from "../model/audio";
import { detachSound, setSpeed, trimItem } from "../model/ops";
import { PLAN_OUT, renderPlan } from "../model/plan";
import { problems, vod1Project } from "../model/testkit";
import { addTransition, mainOrder, settle } from "../model/transitions";
import type { Project } from "../model/types";
import { setRamp } from "../model/visual";
import { toEngine } from "./wire";

const FIXTURE = new URL("./fixtures/plan_t5_audio.json", import.meta.url);

type NodeFs = { readFileSync(p: URL, enc: "utf-8"): string; writeFileSync(p: URL, s: string): void; existsSync(p: URL): boolean };
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

function project(): Project {
  const { project: p0, ctx } = vod1Project();
  // The first four clips only (a small fixture).
  const keep = new Set(mainOrder(p0).slice(0, 4).map((it) => it.id));
  let p: Project = settle({ ...p0, items: p0.items.filter((it) => keep.has(it.id)) }, ctx).project;
  const [a, b, c, d] = mainOrder(p);
  p = addTransition(p, ctx, a.id, "fade").project;
  const det = detachSound(p, ctx, b.id);
  p = det.project;
  p = setAudio(p, det.newId!, { fadeIn: 15, fadeOut: 30 });
  p = setVolPoint(setVolPoint(p, det.newId!, 0, 0), det.newId!, 60, -9);
  p = setSpeed(p, ctx, c.id, 2);
  p = trimItem(p, ctx, d.id, "end", 90 - d.dur);
  const dm = mainOrder(p).find((x) => x.id === d.id)!;
  if (dm.kind === "media") p = setRamp(p, ctx, d.id, [{ src: dm.srcIn, speed: 1 }, { src: dm.srcIn + 1, speed: 2 }]);
  p = settle(p, ctx).project;
  expect(problems(p, ctx)).toEqual([]);
  return p;
}

describe("plan with sounds → engine fixture", () => {
  it("the wired 16:9 plan equals the committed fixture (rewrite it with UPDATE_PLAN_FIXTURE=1)", async () => {
    const { ctx } = vod1Project();
    const p = project();
    const plan = toEngine(renderPlan(p, ctx, PLAN_OUT["16x9"], { rev: 1 })).plan;
    expect((plan.audio as unknown[]).length).toBeGreaterThanOrEqual(4);
    const text = JSON.stringify(plan, null, 1) + "\n";
    const fsName = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
    if (env.UPDATE_PLAN_FIXTURE === "1" || !fs.existsSync(FIXTURE)) fs.writeFileSync(FIXTURE, text);
    expect(JSON.parse(fs.readFileSync(FIXTURE, "utf-8"))).toEqual(JSON.parse(text));
  });
});
