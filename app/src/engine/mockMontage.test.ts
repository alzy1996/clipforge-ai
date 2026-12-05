/** The fake engine's montage export (docs/05 §8.8): stage → put → timeline → events, cancel, BUSY. */
import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "./client";
import { createMockTransport, type MockTransport } from "./mockTransport";
import { JOB_IDS } from "./mockScenarios";
import type { EventMap, EventName } from "./types";
import { putArgs } from "../editor/export/exportTimeline";

let open: { t: MockTransport; c: EngineClient }[] = [];

async function connect() {
  const t = createMockTransport({ latencyMs: 1, speed: 50 });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  open.push({ t, c });
  c.start();
  await c.call("job.list", {}).catch(() => undefined);
  return c;
}

function collect<E extends EventName>(c: EngineClient, name: E) {
  const got: EventMap[E][] = [];
  c.on(name, (d) => void got.push(d));
  return got;
}

function waitFor<E extends EventName>(c: EngineClient, name: E, ms = 6000) {
  return new Promise<EventMap[E]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${name}`)), ms);
    const off = c.on(name, (d) => {
      clearTimeout(timer);
      off();
      resolve(d);
    });
  });
}

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const plan = (jobId: string, frames = 300) => ({ v: 1, jobId, rate: { num: 30, den: 1 }, frames });

async function stage(c: EngineClient, jobId: string, formats: ("16x9" | "9x16")[]) {
  const { stage_id } = await c.call("export.stage", { job_id: jobId });
  for (const f of formats) {
    for (const a of putArgs(stage_id, `plan_${f}.json`, enc(plan(jobId)))) await c.call("export.put", a);
    for (const a of putArgs(stage_id, `gfx_${f}.json`, enc({ v: 1, files: [], runs: [] }))) await c.call("export.put", a);
  }
  return stage_id;
}

afterEach(() => {
  for (const { t, c } of open) {
    c.stop();
    t.dispose();
  }
  open = [];
});

describe("MockTransport montage export", () => {
  it("renders both formats: progress climbs, one file event each, done; the stage is released", async () => {
    const c = await connect();
    const job = JOB_IDS.vod1;
    const sid = await stage(c, job, ["9x16", "16x9"]);
    const progress = collect(c, "export.timeline.progress");
    const files = collect(c, "export.timeline.file");
    const done = waitFor(c, "export.timeline.done");
    const r = await c.call("export.timeline", { stage_id: sid, job_id: job, rev: 3, formats: ["9x16", "16x9"], out_dir: "D:\\Out" });
    expect(r.batch_id).toMatch(/^m_/);
    const d = await done;
    expect(d).toMatchObject({ batch_id: r.batch_id, files_ok: 2, files_failed: 0, out_dir: "D:\\Out" });
    expect(files.map((f) => f.format)).toEqual(["16x9", "9x16"]); // 16:9 first
    expect(files[0].path).toBe("D:\\Out\\Helldivers2_Montage_00-10_16x9.mp4");
    const overall = progress.map((p) => p.overall_pct);
    expect(overall).toEqual([...overall].sort((a, b) => a - b));
    expect(progress[0].stage).toBe("audio");
    await expect(c.call("export.stage.drop", { stage_id: sid })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a big file goes in parts; a part out of order is refused; an incomplete stage cannot start", async () => {
    const c = await connect();
    const job = JOB_IDS.vod1;
    const { stage_id } = await c.call("export.stage", { job_id: job });
    const lines = putArgs(stage_id, "t_0001.png", new Uint8Array(1_200_000));
    expect(lines.length).toBe(3);
    await c.call("export.put", lines[0]);
    await expect(c.call("export.put", lines[2])).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(
      c.call("export.timeline", { stage_id, job_id: job, rev: 1, formats: ["16x9"], out_dir: "D:\\Out" }),
    ).rejects.toMatchObject({ code: "BAD_ARGS" });
    await c.call("export.put", lines[1]);
    expect((await c.call("export.put", lines[2])).bytes).toBe(1_200_000);
    expect((await c.call("export.stage.drop", { stage_id })).dropped).toBe(true);
  });

  it("cancel mid-run ends with CANCELLED; removing the recording meanwhile is BUSY", async () => {
    const c = await connect();
    const job = JOB_IDS.vod1;
    const sid = await stage(c, job, ["16x9"]);
    const r = await c.call("export.timeline", { stage_id: sid, job_id: job, rev: 1, formats: ["16x9"], out_dir: "D:\\Out" });
    await waitFor(c, "export.timeline.progress");
    const { vod_id } = await c.call("job.status", { job_id: job });
    await expect(c.call("vod.remove", { vod_id })).rejects.toMatchObject({ code: "BUSY", params: { why: "export" } });
    const failed = waitFor(c, "export.timeline.failed");
    expect((await c.call("export.timeline.cancel", { batch_id: r.batch_id })).status).toBe("cancelling");
    expect(await failed).toMatchObject({ batch_id: r.batch_id, code: "CANCELLED" });
    await expect(c.call("export.timeline.cancel", { batch_id: r.batch_id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
