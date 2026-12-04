import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "./client";
import { createMockTransport, MOCK_NEW_VOD_PATH, type MockOptions, type MockTransport } from "./mockTransport";
import { JOB_IDS } from "./mockScenarios";
import type { EventMap, EventName } from "./types";

let open: { t: MockTransport; c: EngineClient }[] = [];

async function connect(opts: MockOptions = {}) {
  const t = createMockTransport({ latencyMs: 1, speed: 50, ...opts });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  open.push({ t, c });
  c.start();
  await c.call("job.list", {}).catch(() => undefined); // waits for hello
  return { t, c };
}

function waitFor<E extends EventName>(c: EngineClient, name: E, pred: (d: EventMap[E]) => boolean = () => true, ms = 4000) {
  return new Promise<EventMap[E]>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`no ${name} within ${ms} ms`));
    }, ms);
    const off = c.on(name, (d) => {
      if (!pred(d)) return;
      clearTimeout(timer);
      off();
      resolve(d);
    });
  });
}

afterEach(() => {
  for (const { t, c } of open) {
    c.stop();
    t.dispose();
  }
  open = [];
});

describe("MockTransport (the fake engine)", () => {
  it("answers hello with protocol 1 and lists jobs newest first", async () => {
    const { c } = await connect();
    expect(c.state).toBe("ready");
    expect(c.hello?.protocol).toBe(1);
    const { jobs } = await c.call("job.list", { limit: 20 });
    expect(jobs.length).toBeGreaterThan(0);
    const times = jobs.map((j) => j.created_at);
    expect([...times].sort().reverse()).toEqual(times);
    expect(jobs.find((j) => j.job_id === JOB_IDS.vod1)).toMatchObject({ status: "done", vod_name: expect.any(String) });
  });

  it("lists clips with id, thumb_path, proxy_path and proxy_t0_s; labels.set takes KEEP / DELETE / NONE", async () => {
    const { c } = await connect();
    const { clips } = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    expect(clips.length).toBeGreaterThan(0);
    const first = clips[0] as unknown as Record<string, unknown>;
    expect(first).toHaveProperty("id");
    expect(first).not.toHaveProperty("clip_id");
    expect(first).toHaveProperty("thumb_path");
    expect(first).toHaveProperty("proxy_path");
    expect(first).toHaveProperty("proxy_t0_s");

    const target = clips.find((x) => x.status === "candidate") ?? clips[0];
    await expect(c.call("labels.set", { clip_id: target.id, verdict: "DELETE" })).resolves.toMatchObject({ verdict: "DELETE" });
    const after = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    expect(after.clips.find((x) => x.id === target.id)?.status).toBe("deleted");
    await c.call("labels.set", { clip_id: target.id, verdict: "KEEP" });
    const again = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    expect(again.clips.find((x) => x.id === target.id)?.status).toBe("kept");
    await expect(c.call("labels.set", { clip_id: target.id, verdict: "NONE" })).resolves.toMatchObject({ verdict: "NONE" });
    const unkept = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    expect(unkept.clips.find((x) => x.id === target.id)?.status).toBe("candidate");
  });

  it("makes a preview whose proxy covers the clip with 10 s either side", async () => {
    const { c } = await connect();
    const { clips } = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    const clip = clips[0];
    const p = await c.call("clip.preview", { clip_id: clip.id });
    expect(p.clip_id).toBe(clip.id);
    expect(p.proxy_t0_s).toBeLessThanOrEqual(clip.in_s);
    expect(p.proxy_t0_s + p.proxy_duration_s).toBeGreaterThanOrEqual(clip.out_s);
  });

  it("returns defaults with is_default for unset settings, then the stored value", async () => {
    const { c } = await connect({ scenario: "first-run" });
    await expect(c.call("settings.get", { key: "setup.done" })).resolves.toMatchObject({ value: false, is_default: true });
    const out = await c.call("settings.get", { key: "export.out_dir" });
    expect(out.is_default).toBe(true);
    expect(String(out.value)).toMatch(/Videos\\ClipForge$/);
    await c.call("settings.set", { key: "ui.lang", value: "ar" });
    await expect(c.call("settings.get", { key: "ui.lang" })).resolves.toEqual({ key: "ui.lang", value: "ar", is_default: false });
  });

  it("refuses unknown commands with err.protocol", async () => {
    const { c } = await connect();
    // @ts-expect-error: not a protocol command
    await expect(c.call("nope.nothing", {})).rejects.toMatchObject({ code: "UNKNOWN_COMMAND", key: "err.protocol" });
  });

  it("fails the commands named in `fail` with err.internal (error states)", async () => {
    const { c } = await connect({ fail: ["vod.list"] });
    await expect(c.call("vod.list", {})).rejects.toMatchObject({ code: "INTERNAL", key: "err.internal" });
  });

  it("reads a new recording with vod.add and refuses one still being recorded", async () => {
    const ok = await connect();
    const r = await ok.c.call("vod.add", { path: MOCK_NEW_VOD_PATH });
    expect(r.vod_id).toMatch(/^v_/);
    expect(r.game.id).toBe("helldivers2");
    // Like the engine: the recording's picture sits in its cache folder (docs/02 vod.add).
    expect(r.thumb_path).toMatch(/[\\/]cache[\\/][0-9a-f]{64}[\\/]poster\.jpg$/);
    const bad = await connect({ scenario: "still-recording" });
    await expect(bad.c.call("vod.add", { path: MOCK_NEW_VOD_PATH })).rejects.toMatchObject({ code: "VOD_STILL_RECORDING" });
  });

  it("exports: one export.progress as each file starts, one export.file per file, then export.done", async () => {
    const { c } = await connect();
    const { clips } = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    const ids = clips.filter((x) => x.status === "kept").slice(0, 2).map((x) => x.id);
    const files: EventMap["export.file"][] = [];
    const order: string[] = [];
    const offFile = c.on("export.file", (f) => {
      files.push(f);
      order.push(`file ${f.clip_id} ${f.format}`);
    });
    const starts: EventMap["export.progress"][] = [];
    const offProgress = c.on("export.progress", (p) => {
      starts.push(p);
      order.push(`start ${p.clip_id} ${p.format}`);
    });
    const done = waitFor(c, "export.done");
    const r = await c.call("export.start", { clip_ids: ids, formats: ["16x9", "9x16"], layout: "A", out_dir: "C:\\Out" });
    const d = await done;
    offFile();
    offProgress();
    expect(order).toEqual(files.flatMap((f) => [`start ${f.clip_id} ${f.format}`, `file ${f.clip_id} ${f.format}`]));
    // like the engine: the files done so far, no percent inside a file
    expect(starts.map((p) => [p.files_done, p.files_total, p.overall_pct])).toEqual([[0, 4, 0], [1, 4, 25], [2, 4, 50], [3, 4, 75]]);
    expect(d.batch_id).toBe(r.batch_id);
    expect(d.files_ok + d.files_failed).toBe(4);
    expect(files).toHaveLength(4);
    expect(files[0].path).toMatch(/^C:\\Out\\.+_16x9\.mp4$/);
    expect(files.every((f) => typeof f.qc_pass === "boolean")).toBe(true);
  });

  it("cancels a queued export at once: reply cancelled + export.failed CANCELLED", async () => {
    const { c } = await connect({ scenario: "running" }); // a scan holds the heavy lane
    const { clips } = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    const r = await c.call("export.start", { clip_ids: [clips[0].id], formats: ["16x9"], layout: "A", out_dir: "C:\\Out" });
    expect(r.queue_position).toBeGreaterThan(0);
    const failed = waitFor(c, "export.failed", (e) => e.batch_id === r.batch_id);
    await expect(c.call("export.cancel", { batch_id: r.batch_id })).resolves.toMatchObject({ status: "cancelled" });
    await expect(failed).resolves.toMatchObject({ code: "CANCELLED", key: "err.cancelled" });
  });

  it("pauses a model download: cancelling, then models.failed CANCELLED", async () => {
    const { c } = await connect({ scenario: "downloading" });
    const failed = waitFor(c, "models.failed", (e) => e.name === "whisper");
    await expect(c.call("models.cancel", { name: "whisper" })).resolves.toEqual({ name: "whisper", state: "cancelling" });
    await expect(failed).resolves.toMatchObject({ code: "CANCELLED" });
    const s = await c.call("models.status", {});
    expect(s.models.find((m) => m.name === "whisper")?.state).toBe("partial");
  });

  it("speaks another protocol in the protocol-mismatch scenario", async () => {
    const t = createMockTransport({ scenario: "protocol-mismatch", latencyMs: 1 });
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    open.push({ t, c });
    c.start();
    await c.call("job.list", {}).catch(() => undefined);
    expect(c.state).toBe("mismatch");
  });

  it("serves its own neutral art for thumbnails", () => {
    const t = createMockTransport({ latencyMs: 1 });
    open.push({ t, c: new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 }) });
    expect(t.mediaUrl("C:\\data\\proxies\\nothing.jpg")).toMatch(/mock\/thumb-1\.svg$/);
    expect(t.mediaUrl(`C:\\data\\cache\\${"ab".repeat(32)}\\poster.jpg`)).toMatch(/mock\/thumb-([1-9]|10)\.svg$/);
  });

  it("lists recordings with their picture, or null when there is none", async () => {
    const { c } = await connect();
    const { vods } = await c.call("vod.list", {});
    expect(vods.length).toBeGreaterThan(1);
    for (const v of vods) expect(v.thumb_path === null || /poster\.jpg$/.test(v.thumb_path), v.id).toBe(true);
    expect(vods.some((v) => v.thumb_path === null)).toBe(true);
    expect(vods.filter((v) => v.thumb_path).every((v) => v.thumb_path!.includes(v.fingerprint.split(":")[1]))).toBe(true);
  });
});
