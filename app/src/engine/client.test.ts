import { afterEach, describe, expect, it, vi } from "vitest";
import { EngineClient, EngineErr, MAX_LINE_BYTES, type ClientOptions } from "./client";
import { Listeners, type Transport } from "./transport";

interface Sent {
  v: number;
  id: string;
  cmd: string;
  args: Record<string, unknown>;
}

/** A transport the test drives by hand: it records sent lines and emits engine lines. */
class FakeTransport implements Transport {
  readonly kind = "ws" as const;
  readonly sent: Sent[] = [];
  readonly lines = new Listeners<[string]>();
  readonly exits = new Listeners<[{ code: number | null }]>();
  readonly starts = new Listeners<[]>();
  down = false;
  restartEngine = vi.fn(async () => undefined);

  async send(line: string) {
    if (this.down) throw new Error("not running");
    this.sent.push(JSON.parse(line) as Sent);
  }
  onLine(cb: (line: string) => void) {
    return this.lines.add(cb);
  }
  onExit(cb: (info: { code: number | null }) => void) {
    return this.exits.add(cb);
  }
  onStarted(cb: () => void) {
    return this.starts.add(cb);
  }
  mediaUrl(p: string) {
    return p;
  }
  async pickVideo() {
    return null;
  }
  async pickFolder() {
    return null;
  }
  async showInFolder() {}
  onFileDrop() {
    return () => {};
  }

  last(cmd: string): Sent {
    const s = [...this.sent].reverse().find((x) => x.cmd === cmd);
    if (!s) throw new Error(`nothing sent for ${cmd}`);
    return s;
  }
  reply(id: string, data: unknown) {
    this.lines.emit(JSON.stringify({ v: 1, id, ok: true, data }));
  }
  replyErr(id: string, error: { code: string; key: string; params?: Record<string, unknown> }) {
    this.lines.emit(JSON.stringify({ v: 1, id, ok: false, error: { params: {}, ...error } }));
  }
  event(name: string, data: unknown) {
    this.lines.emit(JSON.stringify({ v: 1, event: name, data }));
  }
}

const HELLO = { engine_version: "0.2.0", protocol: 1, pid: 4242 };
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function readyClient(opts: Partial<ClientOptions> = {}) {
  const t = new FakeTransport();
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0, ...opts });
  c.start();
  await tick();
  t.reply(t.last("hello").id, HELLO);
  await tick();
  return { t, c };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("EngineClient", () => {
  it("says hello with the app version on start, then numbers commands c1, c2, …", async () => {
    const { t, c } = await readyClient();
    expect(t.sent[0]).toEqual({ v: 1, id: "c1", cmd: "hello", args: { app_version: "0.1.0" } });
    expect(c.state).toBe("ready");
    expect(c.hello).toEqual(HELLO);

    const p = c.call("vod.list", {});
    await tick();
    expect(t.last("vod.list").id).toBe("c2");
    t.reply("c2", { vods: [] });
    await expect(p).resolves.toEqual({ vods: [] });
  });

  it("matches replies by id, out of order, and keeps exactly one reply per id", async () => {
    const { t, c } = await readyClient();
    const a = c.call("job.status", { job_id: "j_a" });
    const b = c.call("job.status", { job_id: "j_b" });
    await tick();
    const [ia, ib] = [t.sent[1].id, t.sent[2].id];
    t.reply(ib, { id: "j_b" });
    t.reply(ia, { id: "j_a" });
    t.reply(ib, { id: "duplicate" }); // dropped
    await expect(a).resolves.toEqual({ id: "j_a" });
    await expect(b).resolves.toEqual({ id: "j_b" });
    expect(c.pendingCount()).toBe(0);
  });

  it("turns an error reply into an EngineErr {code, key, params}", async () => {
    const { t, c } = await readyClient();
    const p = c.call("vod.add", { path: "C:\\x.mp4" });
    await tick();
    t.replyErr(t.last("vod.add").id, { code: "VOD_UNREADABLE", key: "err.vod_unreadable", params: { codec: "ProRes" } });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineErr);
    expect(err).toMatchObject({ code: "VOD_UNREADABLE", key: "err.vod_unreadable", params: { codec: "ProRes" } });
  });

  it("fills in a missing code or key as INTERNAL / err.internal", () => {
    expect(EngineErr.fromWire({ code: "", key: "" })).toMatchObject({ code: "INTERNAL", key: "err.internal", params: {} });
    expect(EngineErr.from(new Error("boom"))).toMatchObject({ code: "INTERNAL", key: "err.internal" });
  });

  it("times out after 30 s (vod.add 120 s) and drops the late reply", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    t.reply(t.last("hello").id, HELLO);
    await vi.advanceTimersByTimeAsync(0);

    const quick = c.call("job.list", {});
    const slow = c.call("vod.add", { path: "C:\\v.mp4" });
    const quickErr = quick.catch((e: unknown) => e);
    const slowErr = slow.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await quickErr).toMatchObject({ code: "TIMEOUT", key: "err.timeout", params: { cmd: "job.list" } });
    expect(c.pendingCount()).toBe(1); // vod.add still waits

    t.reply(t.last("job.list").id, { jobs: [] }); // late: ignored
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await slowErr).toMatchObject({ code: "TIMEOUT", params: { cmd: "vod.add" } });
    expect(c.pendingCount()).toBe(0);
  });

  it("gives clip.preview 10 minutes: a proxy build can wait behind the others (T2 review REAL-1)", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    t.reply(t.last("hello").id, HELLO);
    await vi.advanceTimersByTimeAsync(0);

    const p = c.call("clip.preview", { clip_id: "c_1" });
    const err = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(62_000); // the 38 to 62 s builds of the review
    expect(c.pendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(600_000 - 62_000);
    expect(await err).toMatchObject({ code: "TIMEOUT", params: { cmd: "clip.preview" } });
  });

  it("never sends a line over 1 MiB: LINE_TOO_LONG at once, not a 30 s TIMEOUT (T2 review PERSIST-5)", async () => {
    const { t, c } = await readyClient();
    const save = (text: string) => c.call("project.save", { job_id: "j_a", project: { text } } as never);
    // UTF-8 bytes count, not JS characters: 530 000 Arabic letters are 1 060 000 bytes.
    const arabic = save("ب".repeat(530_000));
    await expect(arabic).rejects.toMatchObject({
      code: "LINE_TOO_LONG",
      key: "err.protocol",
      params: { cmd: "project.save", max_bytes: MAX_LINE_BYTES },
    });
    expect(t.sent.filter((x) => x.cmd === "project.save")).toHaveLength(0);
    expect(c.pendingCount()).toBe(0);

    // The edge: a line of exactly 1 MiB with its newline goes out; one byte more does not.
    const shell = JSON.stringify({ v: 1, id: "c9", cmd: "project.save", args: { job_id: "j_a", project: { text: "" } } });
    const fits = MAX_LINE_BYTES - (shell.length + 1);
    const ok = save("x".repeat(fits));
    await tick();
    expect(t.sent.filter((x) => x.cmd === "project.save")).toHaveLength(1);
    t.reply(t.last("project.save").id, { rev: 1 });
    await expect(ok).resolves.toEqual({ rev: 1 });
    await expect(save("x".repeat(fits + 1))).rejects.toMatchObject({ code: "LINE_TOO_LONG" });
    expect(t.sent.filter((x) => x.cmd === "project.save")).toHaveLength(1);
  });

  it("delivers events to their subscribers", async () => {
    const { t, c } = await readyClient();
    const progress = vi.fn();
    const any = vi.fn();
    const off = c.on("job.progress", progress);
    c.onAnyEvent(any);
    t.event("job.progress", { job_id: "j1", stage: "hear", stage_pct: 50, overall_pct: 12, eta_s: 90 });
    off();
    t.event("job.progress", { job_id: "j1", stage: "hear", stage_pct: 60, overall_pct: 14, eta_s: 80 });
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage_pct: 50 }));
    expect(any).toHaveBeenCalledTimes(2);
    expect(any.mock.calls[0][0]).toBe("job.progress");
  });

  it("says hello again after every engine start and fails commands sent to the old process", async () => {
    const { t, c } = await readyClient();
    const ready = vi.fn();
    c.onReady(ready);
    const p = c.call("job.list", {});
    await tick();
    const pErr = p.catch((e: unknown) => e);

    t.starts.emit();
    expect(await pErr).toMatchObject({ code: "ENGINE_RESTARTED", key: "err.engine_restarted" });
    expect(c.state).toBe("starting");
    const hello2 = t.last("hello");
    expect(hello2.id).not.toBe("c1");
    expect(hello2.args).toEqual({ app_version: "0.1.0" });

    t.reply(hello2.id, HELLO);
    await tick();
    expect(c.state).toBe("ready");
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("holds calls made while starting until hello is answered", async () => {
    const t = new FakeTransport();
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    c.start();
    const p = c.call("vod.list", {});
    await tick();
    expect(t.sent.map((s) => s.cmd)).toEqual(["hello"]);
    t.reply("c1", HELLO);
    await tick();
    expect(t.last("vod.list").id).toBe("c2");
    t.reply("c2", { vods: [] });
    await expect(p).resolves.toEqual({ vods: [] });
  });

  it("goes to mismatch when the engine speaks another protocol", async () => {
    const t = new FakeTransport();
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
    const states: string[] = [];
    c.onState((s) => states.push(s.state));
    c.start();
    const waiting = c.call("vod.list", {}).catch((e: unknown) => e);
    await tick();
    t.reply("c1", { ...HELLO, protocol: 2 });
    await tick();
    expect(c.state).toBe("mismatch");
    expect(states).toContain("mismatch");
    expect(await waiting).toMatchObject({ code: "PROTOCOL_MISMATCH", params: { engine: 2, app: 1 } });
    await expect(c.call("job.list", {})).rejects.toMatchObject({ code: "PROTOCOL_MISMATCH" });
  });

  it("stops on exit: pending commands fail and new ones fail at once", async () => {
    const { t, c } = await readyClient();
    const p = c.call("job.list", {}).catch((e: unknown) => e);
    await tick();
    t.exits.emit({ code: 3 });
    expect(c.state).toBe("stopped");
    expect(c.exitCode).toBe(3);
    expect(await p).toMatchObject({ code: "ENGINE_STOPPED", key: "err.engine_stopped" });
    await expect(c.call("job.list", {})).rejects.toMatchObject({ code: "ENGINE_STOPPED" });
  });

  it("fails a command at once when the transport cannot send it", async () => {
    const { t, c } = await readyClient();
    t.down = true;
    await expect(c.call("job.list", {})).rejects.toMatchObject({ code: "ENGINE_STOPPED", params: { cmd: "job.list" } });
    expect(c.pendingCount()).toBe(0);
  });

  it("marks a silent engine as not responding until the next line (heartbeat watch)", async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 10_000 });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    t.reply("c1", HELLO);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.responsive).toBe(true);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(c.responsive).toBe(false);
    t.event("engine.heartbeat", { downloads: [] });
    expect(c.responsive).toBe(true);
    c.stop();
  });

  it("restart() asks the host and waits in starting", async () => {
    const { t, c } = await readyClient();
    await c.restart();
    expect(t.restartEngine).toHaveBeenCalledTimes(1);
    expect(c.state).toBe("starting");
  });
});
