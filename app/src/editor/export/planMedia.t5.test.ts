/**
 * T5 contract for imported pictures: an imported video ("vid") and an imported image ("img") on MEDIA 1
 * after a VOD #1 clip go through the export wire into fixtures/plan_t5_media.json. Their layers carry
 * `origin: "file"` and `clip` = the asset id (an image is a still at 0 s), so the engine's
 * timeline.check_plan takes them as imported files, not clips of the job, and build_video decodes the
 * asset's own file (engine/tests/unit/test_plan_media_t5.py). Rewrite the fixture with
 * UPDATE_PLAN_FIXTURE=1 npx vitest run src/editor/export/planMedia.t5.test.ts
 */
import { describe, expect, it } from "vitest";
import { addAsset } from "../model/audio";
import { PLAN_OUT, renderPlan, type Layer } from "../model/plan";
import { vod1Project, withAssets } from "../model/testkit";
import { mainOrder, settle } from "../model/transitions";
import type { Ctx, Project } from "../model/types";
import { toEngine } from "./wire";

const FIXTURE = new URL("./fixtures/plan_t5_media.json", import.meta.url);

type NodeFs = { readFileSync(p: URL, enc: "utf-8"): string; writeFileSync(p: URL, s: string): void; existsSync(p: URL): boolean };
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

function build(): { p: Project; ctx: Ctx; ids: Record<string, string> } {
  const base = vod1Project();
  const keep = new Set(mainOrder(base.project).slice(0, 1).map((it) => it.id));
  const ctx: Ctx = withAssets(base.ctx);
  let p: Project = settle({ ...base.project, items: base.project.items.filter((it) => keep.has(it.id)) }, ctx).project;
  const v = addAsset(p, ctx, "vid", "end");
  p = v.project;
  const i = addAsset(p, ctx, "img", "end");
  p = settle(i.project, ctx).project;
  return { p, ctx, ids: { vid: v.id!, img: i.id! } };
}

describe("T5 export: imported video and image layers", () => {
  it("carry origin file and the asset id, and keep it over the wire", () => {
    const { p, ctx, ids } = build();
    const plan = renderPlan(p, ctx, PLAN_OUT["16x9"], { rev: 1 });
    const layers = plan.video.flatMap((s) => (s.t === "clip" ? s.layers : [])) as Layer[];
    const vid = layers.find((l) => l.item === ids.vid)!;
    const img = layers.find((l) => l.item === ids.img)!;
    expect(vid).toMatchObject({ clip: "vid", origin: "file" });
    expect(vid.still).toBeUndefined();
    expect(img).toMatchObject({ clip: "img", origin: "file", still: true, srcIn: 0 });
    // A scanned clip's layer has no origin.
    expect(layers.some((l) => l.origin === undefined)).toBe(true);
    const wired = toEngine(plan).plan.video as { t: string; layers?: Record<string, unknown>[] }[];
    const wl = wired.flatMap((s) => s.layers ?? []);
    expect(wl.find((l) => l.item === ids.vid)!.origin).toBe("file");
    expect(wl.find((l) => l.item === ids.img)!.origin).toBe("file");
  });

  it("the wired plan equals the committed fixture (rewrite it with UPDATE_PLAN_FIXTURE=1)", async () => {
    const { p, ctx, ids } = build();
    const plan = renderPlan(p, ctx, PLAN_OUT["16x9"], { rev: 1 });
    const assets = Object.fromEntries(Object.values(ctx.assets ?? {}).filter((a) => a.kind === "file").map((a) => [a.id, a.duration]));
    const doc = { plan: toEngine(plan).plan, assets, ids };
    const text = JSON.stringify(doc, null, 1) + "\n";
    const fsName = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
    if (env.UPDATE_PLAN_FIXTURE === "1" || !fs.existsSync(FIXTURE)) fs.writeFileSync(FIXTURE, text);
    expect(JSON.parse(fs.readFileSync(FIXTURE, "utf-8"))).toEqual(JSON.parse(text));
  });
});
