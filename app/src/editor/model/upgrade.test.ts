/** Project v1 → v2 (docs/05 §8.2 "Saving and migration") on a frozen T2 save. */
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/project_v1.json";
import { validateProject } from "./build";
import { problems, vod1Project } from "./testkit";
import { PROJECT_VERSION, type Ctx, type Project } from "./types";
import { upgradeProject } from "./upgrade";

const NEW_TEXT_FIELDS = { animIn: null, animOut: null, wordAt: null, at916: null };
const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe("upgradeProject", () => {
  const { ctx } = vod1Project();

  it("PROJECT_VERSION is 2 (T3)", () => {
    expect(PROJECT_VERSION).toBe(2);
  });

  it("v1 → v2: no transitions, no edge fades, the recording's exact rate", () => {
    const raw = copy(fixture.project);
    const up = upgradeProject(raw, ctx) as Record<string, unknown>;
    expect(up).toEqual({ ...raw, v: 2, transitions: [], fadeIn: null, fadeOut: null, rate: { num: 30, den: 1 } });
    expect(raw.v).toBe(1); // the input is not changed
  });

  it("a 29.97 recording gives 30000/1001; a rate that does not round to the saved fps gives {fps, 1}", () => {
    const raw = copy(fixture.project);
    const ntsc: Ctx = { ...ctx, vod: { w: 1920, h: 1080, rateNum: 30000, rateDen: 1001, duration: 3600, isVfr: false } };
    expect((upgradeProject(raw, ntsc) as Project).rate).toEqual({ num: 30000, den: 1001 });
    const other: Ctx = { ...ctx, vod: { w: 1920, h: 1080, rateNum: 60, rateDen: 1, duration: 3600, isVfr: false } };
    expect((upgradeProject(raw, other) as Project).rate).toEqual({ num: 30, den: 1 });
    expect((upgradeProject(raw, { sources: ctx.sources }) as Project).rate).toEqual({ num: 30, den: 1 });
  });

  it("a newer version is null (PERSIST-3 rebuild + backup); the current one and non-projects pass through", () => {
    expect(upgradeProject({ ...fixture.project, v: 3 }, ctx)).toBeNull();
    const v2 = { v: 2, x: 1 };
    expect(upgradeProject(v2, ctx)).toBe(v2);
    for (const x of [null, 7, "p", [1], { v: "1" }, { v: 1.5 }]) expect(upgradeProject(x, ctx)).toBe(x);
  });
});

describe("the frozen T2 save opens in T3", () => {
  const { ctx } = vod1Project();

  it("opens with identical items (texts gain only the four null fields) and breaks no rule", () => {
    const p = validateProject(copy(fixture.project), ctx);
    expect(p).not.toBeNull();
    const q = p as Project;
    expect(q.v).toBe(2);
    expect(q.tracks).toEqual(fixture.project.tracks);
    expect(q.nextId).toBe(fixture.project.nextId);
    expect(q.aspect).toBe(fixture.project.aspect);
    expect(q.items).toEqual(fixture.project.items.map((it) => (it.kind === "text" ? { ...it, ...NEW_TEXT_FIELDS } : it)));
    expect(problems(q, ctx)).toEqual([]);
  });

  it("every saved undo step upgrades and opens too", () => {
    const past = fixture.history.past;
    expect(past.length).toBeGreaterThan(10);
    for (const step of past) {
      const p = validateProject(copy(step), ctx);
      expect(p, `step v${(step as { v: number }).v}`).not.toBeNull();
      expect(p?.items).toEqual((step as { items: { kind: string }[] }).items.map((it) => (it.kind === "text" ? { ...it, ...NEW_TEXT_FIELDS } : it)));
    }
  });

  it("the same save marked v3 does not open (never silently stripped)", () => {
    expect(validateProject({ ...copy(fixture.project), v: 3 }, ctx)).toBeNull();
  });
});
