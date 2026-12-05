import { afterEach, describe, expect, it } from "vitest";
import { EngineClient } from "./client";
import {
  createMockTransport,
  MOCK_MAX_LINE_BYTES,
  MOCK_NEW_VOD_PATH,
  MOCK_PROJECT_MAX_BYTES,
  type MockOptions,
  type MockTransport,
} from "./mockTransport";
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

/** A small v1 editor project for a job, in the shape of app/src/editor/model/types.ts. */
function project(jobId: string, text = "Nice shot") {
  return {
    v: 1,
    jobId,
    vodId: "v_1",
    fps: 30,
    aspect: "16x9",
    tracks: [
      { id: "t1", kind: "media", n: 1, main: true, hidden: false, locked: false },
      { id: "t2", kind: "text", n: 1, main: false, hidden: false, locked: false },
    ],
    items: [{ id: "i3", kind: "text", trackId: "t2", start: 30, dur: 90, text, x: 0.5, y: 0.8 }],
    nextId: 4,
  };
}

const EMPTY_PROJECT = { project: null, rev: 0, history: null, updated_at: null };

describe("MockTransport project.get / project.save (docs/05 §7.4)", () => {
  it("starts empty, round-trips the project and its history, and puts rev up by one per save", async () => {
    const { c } = await connect();
    const job = JOB_IDS.vod1;
    await expect(c.call("project.get", { job_id: job })).resolves.toEqual(EMPTY_PROJECT);
    const p = project(job, "لقطة رائعة");
    const h = { past: [{ label: "split" }], future: [] };
    const s1 = await c.call("project.save", { job_id: job, project: p, history: h });
    expect(s1.rev).toBe(1);
    expect(s1.updated_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // the engine's utc_now format
    await expect(c.call("project.get", { job_id: job })).resolves.toEqual({ project: p, rev: 1, history: h, updated_at: s1.updated_at });
    const s2 = await c.call("project.save", { job_id: job, project: { ...p, aspect: "9x16" } });
    const s3 = await c.call("project.save", { job_id: job, project: p });
    expect([s2.rev, s3.rev]).toEqual([2, 3]);
    // Each save replaces the history too: none sent, none kept.
    await expect(c.call("project.get", { job_id: job })).resolves.toEqual({ project: p, rev: 3, history: null, updated_at: s3.updated_at });
    await expect(c.call("project.get", { job_id: JOB_IDS.b })).resolves.toEqual(EMPTY_PROJECT); // per job
  });

  it("keeps its own copy: changing what was sent or what came back changes nothing stored", async () => {
    const { c } = await connect();
    const job = JOB_IDS.vod1;
    const p = project(job);
    const h: { past: unknown[] } = { past: [] };
    await c.call("project.save", { job_id: job, project: p, history: h });
    p.items[0].text = "changed after save";
    p.tracks.length = 0;
    h.past.push({ label: "changed after save" });
    const first = await c.call("project.get", { job_id: job });
    (first.project as ReturnType<typeof project>).items[0].text = "changed after get";
    (first.history as { past: unknown[] }).past.push("changed after get");
    const again = await c.call("project.get", { job_id: job });
    expect(again.project).toEqual(project(job));
    expect(again.history).toEqual({ past: [] });
  });

  it("keeps projects across an engine restart and drops them with their recording", async () => {
    const { c } = await connect();
    const job = JOB_IDS.vod1;
    const s = await c.call("project.save", { job_id: job, project: project(job), history: { past: [] } });
    await c.restart();
    await expect(c.call("project.get", { job_id: job })).resolves.toEqual({
      project: project(job),
      rev: 1,
      history: { past: [] },
      updated_at: s.updated_at,
    });
    await expect(c.call("project.save", { job_id: job, project: project(job) })).resolves.toMatchObject({ rev: 2 });
    const { vod_id } = await c.call("job.status", { job_id: job });
    await c.call("vod.remove", { vod_id });
    await expect(c.call("project.get", { job_id: job })).rejects.toMatchObject({ code: "NOT_FOUND", params: { what: "job", id: job } });
  });

  it("answers NOT_FOUND for an unknown job", async () => {
    const { c } = await connect();
    const notFound = { code: "NOT_FOUND", key: "err.not_found", params: { what: "job", id: "j_nope" } };
    await expect(c.call("project.get", { job_id: "j_nope" })).rejects.toMatchObject(notFound);
    await expect(c.call("project.save", { job_id: "j_nope", project: project("j_nope") })).rejects.toMatchObject(notFound);
  });

  it("refuses with BAD_ARGS like the engine and stores nothing", async () => {
    const { c } = await connect();
    const job = JOB_IDS.vod1;
    const ok = project(job);
    const bad = (arg: string) => ({ code: "BAD_ARGS", key: "err.bad_args", params: { arg } });
    const cases: [unknown, unknown, string][] = [
      [{ ...ok, v: 4 }, undefined, "project"],
      [{ ...ok, v: "1" }, undefined, "project"],
      [{ ...ok, v: 1.5 }, undefined, "project"],
      [{ ...ok, v: 0 }, undefined, "project"],
      [{ ...ok, jobId: JOB_IDS.b }, undefined, "project"],
      [{ ...ok, tracks: null }, undefined, "project"],
      [{ ...ok, items: {} }, undefined, "project"],
      ["not an object", undefined, "project"],
      [[ok], undefined, "project"],
      [null, undefined, "project"],
      [ok, [], "history"],
      [ok, "h", "history"],
      // Too big: the project alone, then the history pushing the two past the limit.
      [{ ...ok, items: [{ text: "x".repeat(MOCK_PROJECT_MAX_BYTES) }] }, undefined, "project"],
      [ok, { past: ["x".repeat(MOCK_PROJECT_MAX_BYTES - JSON.stringify(ok).length)] }, "history"],
    ];
    for (const [p, h, arg] of cases) {
      await expect(c.call("project.save", { job_id: job, project: p, history: h }), arg).rejects.toMatchObject(bad(arg));
    }
    // @ts-expect-error: job_id must be a string
    await expect(c.call("project.get", { job_id: 7 })).rejects.toMatchObject(bad("job_id"));
    await expect(c.call("project.get", { job_id: job })).resolves.toEqual(EMPTY_PROJECT);
    // Right at the limit is fine (the size counts UTF-8 bytes; "ع" is 2).
    const base = new TextEncoder().encode(JSON.stringify(project(job, ""))).length;
    const pad = MOCK_PROJECT_MAX_BYTES - base;
    const atLimit = project(job, "ع".repeat(Math.floor(pad / 2)) + "x".repeat(pad % 2));
    expect(new TextEncoder().encode(JSON.stringify(atLimit)).length).toBe(MOCK_PROJECT_MAX_BYTES);
    await expect(c.call("project.save", { job_id: job, project: atLimit })).resolves.toMatchObject({ rev: 1 });
  });

  it("keeps the replaced row on a backup save, like the engine's project_backups (T2 review PERSIST-3)", async () => {
    const { t, c } = await connect();
    const job = JOB_IDS.vod1;
    await expect(c.call("project.save", { job_id: job, project: project(job), backup: true })).resolves.toMatchObject({ rev: 1 });
    expect(t.projectBackups(job)).toEqual([]); // nothing was there to keep
    const old = await c.call("project.save", { job_id: job, project: project(job, "old"), history: { past: [] } });
    await c.call("project.save", { job_id: job, project: project(job, "new"), backup: true });
    await c.call("project.save", { job_id: job, project: project(job, "newer") }); // no backup asked
    const kept = t.projectBackups(job);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ project: project(job, "old"), history: { past: [] }, rev: 2, updated_at: old.updated_at });
    await expect(c.call("project.get", { job_id: job })).resolves.toMatchObject({ project: project(job, "newer"), rev: 4 });
    // @ts-expect-error: backup must be a boolean
    await expect(c.call("project.save", { job_id: job, project: project(job), backup: "yes" })).rejects.toMatchObject({
      code: "BAD_ARGS",
      params: { arg: "backup" },
    });
    const { vod_id } = await c.call("job.status", { job_id: job });
    await c.call("vod.remove", { vod_id });
    expect(t.projectBackups(job)).toEqual([]); // gone with the recording
  });

  it("answers a line over 1 MiB with LINE_TOO_LONG and the id from its head, like the engine (T2 review PERSIST-5)", async () => {
    const { t } = await connect();
    const replies: Record<string, unknown>[] = [];
    t.onLine((l) => {
      const m = JSON.parse(l) as Record<string, unknown>;
      if (!("event" in m)) replies.push(m);
    });
    const big = (id: string | null, text: string) =>
      JSON.stringify({ v: 1, ...(id ? { id } : {}), cmd: "project.save", args: { job_id: JOB_IDS.vod1, project: project(JOB_IDS.vod1, text) } });
    await t.send(big("c90", "ب".repeat(530_000))); // 530 000 letters, 1 060 000 bytes
    await t.send(big(null, "x".repeat(MOCK_MAX_LINE_BYTES)));
    await new Promise((r) => setTimeout(r, 30));
    const error = { code: "LINE_TOO_LONG", key: "err.protocol", params: { max_bytes: MOCK_MAX_LINE_BYTES } };
    expect(replies).toEqual([
      { v: 1, id: "c90", ok: false, error },
      { v: 1, id: null, ok: false, error },
    ]);
  });

  it("follows the fail and hang options like every other command", async () => {
    const failing = await connect({ fail: ["project.save"] });
    const job = JOB_IDS.vod1;
    await expect(failing.c.call("project.save", { job_id: job, project: project(job) })).rejects.toMatchObject({ code: "INTERNAL" });
    await expect(failing.c.call("project.get", { job_id: job })).resolves.toEqual(EMPTY_PROJECT);
    const hanging = await connect({ hang: ["project.get"] });
    await expect(hanging.c.call("project.get", { job_id: job }, { timeoutMs: 60 })).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

describe("MockTransport project versions and clip.words (docs/05 §8.2)", () => {
  it("saves a project of any version from 1 to PROJECT_VERSION", async () => {
    const { c } = await connect();
    const job = JOB_IDS.vod1;
    await expect(c.call("project.save", { job_id: job, project: project(job) })).resolves.toMatchObject({ rev: 1 });
    await expect(c.call("project.save", { job_id: job, project: { ...project(job), v: 2 } })).resolves.toMatchObject({ rev: 2 });
  });

  it("gives the two demo clips EN / AR words inside their final span, in order; other clips none", async () => {
    const { c } = await connect();
    const { clips } = await c.call("clips.list", { job_id: JOB_IDS.vod1 });
    const byId = new Map(clips.map((x) => [x.id, x]));
    for (const id of ["c_55ebb8815734", "c_999f64053d06"]) {
      const clip = byId.get(id);
      expect(clip).toBeDefined();
      const { words, captions } = await c.call("clip.words", { clip_id: id });
      expect(words.length).toBeGreaterThan(5);
      words.forEach((w, i) => {
        expect(w.i).toBe(i);
        expect(w.t1_s).toBeGreaterThan(w.t0_s);
        expect(w.t0_s).toBeGreaterThanOrEqual(clip!.in_s);
        expect(w.t1_s).toBeLessThanOrEqual(clip!.out_s);
        if (i) expect(w.t0_s).toBeGreaterThanOrEqual(words[i - 1].t1_s);
      });
      expect(captions.words_per_line).toEqual([1, 3]);
      expect(captions.caption_y).toEqual({ "169": 0.85, "916_A": 0.25 });
    }
    expect((await c.call("clip.words", { clip_id: "c_999f64053d06" })).words[0].text).toMatch(/[؀-ۿ]/);
    const other = clips.find((x) => !["c_55ebb8815734", "c_999f64053d06"].includes(x.id))!;
    expect((await c.call("clip.words", { clip_id: other.id })).words).toEqual([]);
    await expect(c.call("clip.words", { clip_id: "c_nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
