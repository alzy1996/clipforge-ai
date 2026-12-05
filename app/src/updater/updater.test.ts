import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientSnapshot } from "../engine/client";
import {
  IDLE,
  _resetForTests,
  checkForUpdate,
  classifyUpdateError,
  downloadUpdate,
  installDownloaded,
  reduceUpdate,
  stopEngineForUpdate,
  updatesEnabled,
  type EngineForUpdate,
  type UpdateState,
} from "./updater";

const m = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  check: vi.fn(),
  engine: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: m.isTauri }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: m.check }));
vi.mock("../engine", () => ({ engine: m.engine }));

type Ev =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

/** A stand-in for the plugin's Update: `download` replays `events`, then fails if `downloadError`. */
function fakeUpdate(o: { version?: string; body?: string; events?: Ev[]; downloadError?: string; installError?: string } = {}) {
  const calls: string[] = [];
  return {
    calls,
    version: o.version ?? "0.1.42",
    body: o.body,
    download: vi.fn(async (cb: (e: Ev) => void) => {
      calls.push("download");
      for (const e of o.events ?? []) cb(e);
      if (o.downloadError) throw o.downloadError;
    }),
    install: vi.fn(async () => {
      calls.push("install");
      if (o.installError) throw o.installError;
    }),
    close: vi.fn(async () => {
      calls.push("close");
    }),
  };
}

/** A fake engine client: `shutdown` stops it after `stopAfterMs` (never when null). */
function fakeClient(stopAfterMs: number | null = 0, state: ClientSnapshot["state"] = "ready") {
  const listeners = new Set<(s: ClientSnapshot) => void>();
  const c = {
    state,
    calls: [] as string[],
    onState(cb: (s: ClientSnapshot) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async call(cmd: "shutdown") {
      c.calls.push(cmd);
      if (stopAfterMs !== null) {
        setTimeout(() => {
          c.state = "stopped";
          for (const l of [...listeners]) l({ state: "stopped", hello: null, exitCode: 0, responsive: true });
        }, stopAfterMs);
      }
      return { stopping: true };
    },
    restart: vi.fn(async () => {
      c.calls.push("restart");
    }),
    listenerCount: () => listeners.size,
  };
  return c;
}

beforeEach(() => {
  vi.stubEnv("VITE_UPDATER", "1");
  m.isTauri.mockReturnValue(true);
  m.check.mockReset();
  m.engine.mockReset();
  _resetForTests();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reduceUpdate (the state machine)", () => {
  it("walks the happy path idle → checking → available → downloading → downloaded → installing", () => {
    let s: UpdateState = IDLE;
    s = reduceUpdate(s, { type: "check" });
    expect(s).toEqual({ status: "checking" });
    s = reduceUpdate(s, { type: "checked", update: { version: "0.1.9", notes: "Faster scans" } });
    expect(s).toEqual({ status: "available", version: "0.1.9", notes: "Faster scans" });
    s = reduceUpdate(s, { type: "progress", pct: 0 });
    expect(s).toEqual({ status: "downloading", pct: 0 });
    s = reduceUpdate(s, { type: "progress", pct: 57.8 });
    expect(s).toEqual({ status: "downloading", pct: 57 });
    expect(reduceUpdate(s, { type: "progress", pct: 57.2 })).toBe(s); // the same whole percent: no re-render
    expect(reduceUpdate(s, { type: "install" })).toBe(s); // never installs what is not downloaded
    s = reduceUpdate(s, { type: "downloaded" });
    expect(s).toEqual({ status: "downloaded" });
    s = reduceUpdate(s, { type: "install" });
    expect(s).toEqual({ status: "installing" });
  });

  it("goes to upToDate when nothing newer is published", () => {
    expect(reduceUpdate({ status: "checking" }, { type: "checked", update: null })).toEqual({ status: "upToDate" });
  });

  it("clamps progress to 0..100 and keeps an unknown size as null", () => {
    const a: UpdateState = { status: "available", version: "1", notes: "" };
    expect(reduceUpdate(a, { type: "progress", pct: 140 })).toEqual({ status: "downloading", pct: 100 });
    expect(reduceUpdate(a, { type: "progress", pct: -3 })).toEqual({ status: "downloading", pct: 0 });
    expect(reduceUpdate(a, { type: "progress", pct: Number.NaN })).toEqual({ status: "downloading", pct: 0 });
    expect(reduceUpdate(a, { type: "progress", pct: null })).toEqual({ status: "downloading", pct: null });
  });

  it("fails from every working state, with the kind", () => {
    const working: UpdateState[] = [
      { status: "checking" },
      { status: "available", version: "1", notes: "" },
      { status: "downloading", pct: 10 },
      { status: "downloaded" },
      { status: "installing" },
    ];
    for (const s of working) {
      expect(reduceUpdate(s, { type: "fail", kind: "offline" })).toEqual({ status: "error", kind: "offline" });
      expect(reduceUpdate(s, { type: "fail", kind: "other" })).toEqual({ status: "error", kind: "other" });
    }
  });

  it("ignores events that do not fit the state", () => {
    const dl: UpdateState = { status: "downloading", pct: 20 };
    expect(reduceUpdate(dl, { type: "check" })).toBe(dl); // no second check while downloading
    const done: UpdateState = { status: "downloaded" };
    expect(reduceUpdate(done, { type: "check" })).toBe(done); // a check would drop the download
    expect(reduceUpdate(done, { type: "progress", pct: 3 })).toBe(done);
    expect(reduceUpdate(IDLE, { type: "downloaded" })).toBe(IDLE);
    expect(reduceUpdate({ status: "checking" }, { type: "check" })).toEqual({ status: "checking" });
    expect(reduceUpdate(IDLE, { type: "checked", update: null })).toBe(IDLE);
    expect(reduceUpdate(IDLE, { type: "progress", pct: 5 })).toBe(IDLE);
    expect(reduceUpdate({ status: "upToDate" }, { type: "install" })).toEqual({ status: "upToDate" });
    expect(reduceUpdate(IDLE, { type: "fail", kind: "other" })).toBe(IDLE);
    const err: UpdateState = { status: "error", kind: "offline" };
    expect(reduceUpdate(err, { type: "progress", pct: 50 })).toBe(err);
  });

  it("checks again from upToDate and from an error, and resets except mid-install", () => {
    expect(reduceUpdate({ status: "upToDate" }, { type: "check" })).toEqual({ status: "checking" });
    expect(reduceUpdate({ status: "error", kind: "other" }, { type: "check" })).toEqual({ status: "checking" });
    expect(reduceUpdate({ status: "error", kind: "other" }, { type: "reset" })).toEqual(IDLE);
    expect(reduceUpdate({ status: "installing" }, { type: "reset" })).toEqual({ status: "installing" });
    expect(reduceUpdate({ status: "downloading", pct: 3 }, { type: "reset" })).toEqual({ status: "downloading", pct: 3 });
  });
});

describe("classifyUpdateError", () => {
  it("calls an unreachable server offline", () => {
    expect(classifyUpdateError("error sending request for url (https://github.com/x/latest.json)")).toBe("offline");
    expect(classifyUpdateError(new Error("dns error: failed to lookup address information"))).toBe("offline");
    expect(classifyUpdateError("operation timed out")).toBe("offline");
    expect(classifyUpdateError("request or response body error")).toBe("offline");
  });

  it("calls everything else other (a refused signature, a server error)", () => {
    expect(classifyUpdateError("The update was signed for version 0.1.5 but the update endpoint announced version 0.1.9.")).toBe("other");
    expect(classifyUpdateError("the signature verification failed")).toBe("other");
    expect(classifyUpdateError("`Download request failed with status: 404 Not Found`")).toBe("other");
    expect(classifyUpdateError(undefined)).toBe("other");
  });
});

describe("off unless Tauri + VITE_UPDATER=1", () => {
  it("is off without VITE_UPDATER=1 (browser demo, tests, unsigned builds)", async () => {
    vi.stubEnv("VITE_UPDATER", "0");
    expect(updatesEnabled()).toBe(false);
    expect(await checkForUpdate()).toEqual(IDLE);
    expect(await downloadUpdate(() => undefined)).toEqual(IDLE);
    expect(await installDownloaded()).toEqual(IDLE);
    expect(m.check).not.toHaveBeenCalled();
  });

  it("is off outside Tauri even with VITE_UPDATER=1", async () => {
    m.isTauri.mockReturnValue(false);
    expect(updatesEnabled()).toBe(false);
    expect(await checkForUpdate()).toEqual(IDLE);
    expect(m.check).not.toHaveBeenCalled();
  });

  it("is on in the signed Tauri build", () => {
    expect(updatesEnabled()).toBe(true);
  });
});

describe("checkForUpdate", () => {
  it("reports upToDate when the plugin finds nothing newer", async () => {
    m.check.mockResolvedValue(null);
    expect(await checkForUpdate()).toEqual({ status: "upToDate" });
  });

  it("reports the version and notes of an available update", async () => {
    m.check.mockResolvedValue(fakeUpdate({ version: "0.1.42", body: "Captions fix" }));
    expect(await checkForUpdate()).toEqual({ status: "available", version: "0.1.42", notes: "Captions fix" });
    m.check.mockResolvedValue(fakeUpdate({ version: "0.1.43" }));
    expect(await checkForUpdate()).toEqual({ status: "available", version: "0.1.43", notes: "" });
  });

  it("closes the update a previous check kept", async () => {
    const first = fakeUpdate();
    m.check.mockResolvedValueOnce(first).mockResolvedValueOnce(null);
    await checkForUpdate();
    await checkForUpdate();
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it("maps failures to offline / other, and 'no release published yet' to upToDate", async () => {
    m.check.mockRejectedValueOnce("error sending request for url (https://github.com/...)");
    expect(await checkForUpdate()).toEqual({ status: "error", kind: "offline" });
    m.check.mockRejectedValueOnce("failed to deserialize update response");
    expect(await checkForUpdate()).toEqual({ status: "error", kind: "other" });
    m.check.mockRejectedValueOnce("Could not fetch a valid release JSON from the remote");
    expect(await checkForUpdate()).toEqual({ status: "upToDate" });
  });
});

describe("downloadUpdate, then installDownloaded", () => {
  const sized: Ev[] = [
    { event: "Started", data: { contentLength: 1000 } },
    { event: "Progress", data: { chunkLength: 250 } },
    { event: "Progress", data: { chunkLength: 1 } }, // 25.1 % → still 25: no extra call
    { event: "Progress", data: { chunkLength: 249 } },
    { event: "Progress", data: { chunkLength: 500 } },
    { event: "Finished" },
  ];

  async function found(u: ReturnType<typeof fakeUpdate>) {
    m.check.mockResolvedValue(u);
    expect((await checkForUpdate()).status).toBe("available");
  }

  it("downloads with whole-percent progress and keeps the engine running", async () => {
    const u = fakeUpdate({ events: sized });
    await found(u);
    const seen: (number | null)[] = [];
    expect(await downloadUpdate((p) => seen.push(p))).toEqual({ status: "downloaded" });
    expect(seen).toEqual([0, 25, 50, 100]);
    expect(u.calls).toEqual(["download"]); // nothing installed, nothing stopped yet
  });

  it("then stops the engine and installs (in that order)", async () => {
    const u = fakeUpdate({ events: sized });
    await found(u);
    await downloadUpdate(() => undefined);
    const stopEngine = vi.fn(async () => {
      u.calls.push("stopEngine");
    });
    const restartEngine = vi.fn(async () => undefined);
    expect(await installDownloaded({ stopEngine, restartEngine })).toEqual({ status: "installing" });
    expect(u.calls).toEqual(["download", "stopEngine", "install"]);
    expect(restartEngine).not.toHaveBeenCalled();
  });

  it("never installs what was not downloaded", async () => {
    const u = fakeUpdate({ events: sized });
    await found(u);
    const stopEngine = vi.fn(async () => undefined);
    expect(await installDownloaded({ stopEngine })).toEqual(IDLE);
    expect(stopEngine).not.toHaveBeenCalled();
    expect(u.install).not.toHaveBeenCalled();
    // A new check forgets an earlier download.
    await downloadUpdate(() => undefined);
    await found(fakeUpdate());
    expect(await installDownloaded({ stopEngine })).toEqual(IDLE);
  });

  it("reports pct null when the size is unknown", async () => {
    await found(fakeUpdate({ events: [{ event: "Started", data: {} }, { event: "Progress", data: { chunkLength: 9 } }, { event: "Finished" }] }));
    const seen: (number | null)[] = [];
    await downloadUpdate((p) => seen.push(p));
    expect(seen).toEqual([0, null, 100]);
  });

  it("a failed download (offline, or a signature the plugin refuses) leaves the engine alone", async () => {
    const u = fakeUpdate({ events: sized.slice(0, 2), downloadError: "error decoding response body" });
    await found(u);
    expect(await downloadUpdate(() => undefined)).toEqual({ status: "error", kind: "offline" });
    const refused = fakeUpdate({ events: sized, downloadError: "signature verification failed" });
    await found(refused);
    expect(await downloadUpdate(() => undefined)).toEqual({ status: "error", kind: "other" });
    const stopEngine = vi.fn(async () => undefined);
    expect(await installDownloaded({ stopEngine })).toEqual(IDLE);
    expect(stopEngine).not.toHaveBeenCalled();
    expect(u.install).not.toHaveBeenCalled();
  });

  it("a failed install starts the engine again and reports other", async () => {
    const u = fakeUpdate({ events: sized, installError: "failed to run the installer" });
    await found(u);
    await downloadUpdate(() => undefined);
    const restartEngine = vi.fn(async () => undefined);
    const end = await installDownloaded({ stopEngine: async () => undefined, restartEngine });
    expect(end).toEqual({ status: "error", kind: "other" });
    expect(restartEngine).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a found update", async () => {
    expect(await downloadUpdate(() => undefined)).toEqual(IDLE);
    expect(await installDownloaded({ stopEngine: async () => undefined })).toEqual(IDLE);
  });

  it("by default stops the app's engine with its shutdown command", async () => {
    const client = fakeClient(0);
    m.engine.mockReturnValue({ client });
    const u = fakeUpdate({ events: sized });
    await found(u);
    await downloadUpdate(() => undefined);
    expect(client.calls).toEqual([]); // the download never touches the engine
    await installDownloaded();
    expect(client.calls).toEqual(["shutdown"]);
    expect(u.install).toHaveBeenCalledTimes(1);
  });
});

describe("stopEngineForUpdate", () => {
  it("sends shutdown and waits until the engine has exited", async () => {
    vi.useFakeTimers();
    const c = fakeClient(1500);
    let done = false;
    const p = stopEngineForUpdate(c as EngineForUpdate).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    await p;
    expect(c.calls).toEqual(["shutdown"]);
    expect(c.listenerCount()).toBe(0);
  });

  it("gives up after the timeout (the Job Object is the backstop)", async () => {
    vi.useFakeTimers();
    const c = fakeClient(null);
    let done = false;
    const p = stopEngineForUpdate(c as EngineForUpdate, 8000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(7999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(c.listenerCount()).toBe(0);
  });

  it("does nothing when the engine is already stopped", async () => {
    const c = fakeClient(0, "stopped");
    await stopEngineForUpdate(c as EngineForUpdate);
    expect(c.calls).toEqual([]);
  });

  it("still waits when the shutdown call itself fails", async () => {
    vi.useFakeTimers();
    const c = fakeClient(null);
    c.call = async () => {
      setTimeout(() => {
        c.state = "stopped";
      }, 10);
      throw new Error("ENGINE_STOPPED");
    };
    const p = stopEngineForUpdate(c as EngineForUpdate, 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(p).resolves.toBeUndefined();
  });
});
