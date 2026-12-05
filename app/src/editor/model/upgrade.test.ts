/** Project v1 / v2 / v3 / v4 → v5 (docs/05 §8.2 "Saving and migration", §9.1, §9.2, §9.3) on a frozen T2 save. */
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/project_v1.json";
import { validateProject } from "./build";
import { problems, vod1Project } from "./testkit";
import { DEFAULT_TEXT_STYLE, PROJECT_VERSION, type Ctx, type Project } from "./types";
import { upgradeProject } from "./upgrade";

const NEW_TEXT_FIELDS = { animIn: null, animOut: null, wordAt: null, at916: null };
const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe("upgradeProject", () => {
  const { ctx } = vod1Project();

  it("PROJECT_VERSION is 5 (T6)", () => {
    expect(PROJECT_VERSION).toBe(5);
  });

  it("v1 → v5: no transitions, no edge fades, the recording's exact rate", () => {
    const raw = copy(fixture.project);
    const up = upgradeProject(raw, ctx) as Record<string, unknown>;
    expect(up).toEqual({ ...raw, v: 5, transitions: [], fadeIn: null, fadeOut: null, rate: { num: 30, den: 1 } });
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
    expect(upgradeProject({ ...fixture.project, v: 6 }, ctx)).toBeNull();
    const v5 = { v: 5, x: 1 };
    expect(upgradeProject(v5, ctx)).toBe(v5);
    // v2 / v3 / v4 → v5 add nothing: every v3, v4 and v5 field is optional.
    const v2 = { v: 2, x: 1 };
    expect(upgradeProject(v2, ctx)).toEqual({ v: 5, x: 1 });
    expect(v2.v).toBe(2);
    expect(upgradeProject({ v: 3, x: 1 }, ctx)).toEqual({ v: 5, x: 1 });
    expect(upgradeProject({ v: 4, x: 1 }, ctx)).toEqual({ v: 5, x: 1 });
    for (const x of [null, 7, "p", [1], { v: "1" }, { v: 1.5 }]) expect(upgradeProject(x, ctx)).toBe(x);
  });
});

describe("the frozen T2 save opens in T6", () => {
  const { ctx } = vod1Project();

  it("opens with identical items (texts gain only the four null fields) and breaks no rule", () => {
    const p = validateProject(copy(fixture.project), ctx);
    expect(p).not.toBeNull();
    const q = p as Project;
    expect(q.v).toBe(5);
    expect(q.fit9x16).toBeUndefined();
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

  it("the same save marked v6 does not open (never silently stripped)", () => {
    expect(validateProject({ ...copy(fixture.project), v: 6 }, ctx)).toBeNull();
  });
});

describe("a v2 (T3) project opens in T6", () => {
  it("identical apart from v; every v3 field absent; settling changes nothing", () => {
    const { project, ctx } = vod1Project();
    // A T3 save: the T3 shape, v 2, with a transition, fades and an animated text.
    const v2 = copy({ ...project, v: 2 }) as unknown as Record<string, unknown>;
    const items = v2.items as Record<string, unknown>[];
    v2.transitions = [{ id: "x90", a: items[0].id, kind: "fade", dur: 15 }];
    v2.fadeIn = 15;
    v2.nextId = 100;
    items.push({ id: "i91", kind: "text", trackId: "t3", start: 0, dur: 90, text: "GG", style: (copy(DEFAULT_TEXT_STYLE) as unknown), x: 0.5, y: 0.25, animIn: { kind: "pop", dur: 12 }, animOut: null, wordAt: null, at916: null });
    const p = validateProject(copy(v2), ctx) as Project;
    expect(p).not.toBeNull();
    expect({ ...p, v: 2 }).toEqual(v2);
    for (const it of p.items) for (const k of ["tf", "kf", "ramp", "crop", "color", "radius", "scale", "rotation", "opacity"]) expect(k in it).toBe(false);
    expect("fit9x16" in p).toBe(false);
    expect("montage" in p).toBe(false);
    expect(problems(p, ctx)).toEqual([]);
  });
});
