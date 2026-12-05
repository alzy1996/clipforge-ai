import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineErr } from "../engine/client";
import { emptyHistory } from "./model/history";
import { vod1Project } from "./model/testkit";
import type { Project } from "./model/types";
import { createAutosaver, SAVE_DELAY_MS, type Autosaver, type SaveSnapshot, type SaveState } from "./persist";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BASE = vod1Project().project;

/** Which edit each project copy is (the saver must send the copy of the moment it saves). */
const versions = new WeakMap<Project, number>();

/** A new copy of the project for the editor's n-th edit. */
function version(n: number): Project {
  const p = { ...BASE };
  versions.set(p, n);
  return p;
}

/**
 * The saver under test with a fake editor: `edit()` changes the project and tells the saver, every
 * save call waits on a deferred the test settles, and every state report is recorded.
 */
function setup(opts: { ready?: () => boolean } = {}) {
  let n = 0;
  let jobId = "j_1";
  const ready = opts.ready ?? (() => true);
  const sent: SaveSnapshot[] = [];
  const calls: Deferred<{ rev: number }>[] = [];
  const states: [SaveState, number | undefined][] = [];
  const errors: { error: EngineErr; retry: () => void }[] = [];
  const saved: string[] = [];
  const saver: Autosaver = createAutosaver({
    read: () => (ready() ? { jobId, project: version(n), history: emptyHistory<Project>() } : null),
    save: (s) => {
      sent.push(s);
      const d = deferred<{ rev: number }>();
      calls.push(d);
      return d.promise;
    },
    onState: (state, rev) => states.push([state, rev]),
    onError: (error, retry) => errors.push({ error, retry }),
    onSaved: (snap) => saved.push(`${snap.jobId}:v${versions.get(snap.project)}`),
  });
  return {
    saver,
    sent,
    calls,
    states,
    errors,
    edit() {
      n++;
      saver.changed();
    },
    open(id: string) {
      jobId = id;
      n = 0;
      saver.reset();
    },
    names: () => sent.map((s) => `${s.jobId}:v${versions.get(s.project)}`),
    /** Snapshots onSaved reported, in order. */
    saved,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createAutosaver", () => {
  it("saves once, SAVE_DELAY_MS after the last change", async () => {
    const s = setup();
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS - 100);
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS - 1);
    expect(s.sent).toHaveLength(0);
    expect(s.saver.state()).toBe("dirty");
    await vi.advanceTimersByTimeAsync(1);
    expect(s.names()).toEqual(["j_1:v2"]);
    expect(s.saver.state()).toBe("saving");
    s.calls[0].resolve({ rev: 7 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saver.state()).toBe("saved");
    expect(s.states).toEqual([
      ["dirty", undefined],
      ["saving", undefined],
      ["saved", 7],
    ]);
  });

  it("saves nothing when nothing changed", async () => {
    const s = setup();
    await s.saver.flush();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 3);
    expect(s.sent).toHaveLength(0);
    expect(s.saver.state()).toBe("saved");
  });

  it("flush saves at once with the state of that moment and resolves when the save ended", async () => {
    const s = setup();
    s.edit();
    const done = vi.fn();
    void s.saver.flush().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names()).toEqual(["j_1:v1"]);
    expect(done).not.toHaveBeenCalled();
    s.calls[0].resolve({ rev: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
    // The debounce timer was cleared by the flush: no second save.
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(s.sent).toHaveLength(1);
  });

  it("never loses a change made while a save is running: one follow-up save with the newest state", async () => {
    const s = setup();
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(s.names()).toEqual(["j_1:v1"]);
    s.edit();
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    // Still one call: the newer state waits for the running save.
    expect(s.sent).toHaveLength(1);
    s.edit();
    const flushed = vi.fn();
    void s.saver.flush().then(flushed);
    s.calls[0].resolve({ rev: 1 });
    await vi.advanceTimersByTimeAsync(0);
    // The queued snapshot was replaced by the newest one (v4), not sent twice.
    expect(s.names()).toEqual(["j_1:v1", "j_1:v4"]);
    expect(s.saver.state()).toBe("saving");
    expect(flushed).not.toHaveBeenCalled();
    s.calls[1].resolve({ rev: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toHaveBeenCalledOnce();
    expect(s.saver.state()).toBe("saved");
    expect(s.states.at(-1)).toEqual(["saved", 2]);
  });

  it("stays dirty while the editor is not ready and saves once it is", async () => {
    let ready = false;
    const s = setup({ ready: () => ready });
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    await s.saver.flush();
    expect(s.sent).toHaveLength(0);
    expect(s.saver.state()).toBe("dirty");
    ready = true;
    void s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names()).toEqual(["j_1:v1"]);
  });

  it("reports a failed save with Retry, and Retry sends the newest state", async () => {
    const s = setup();
    s.edit();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    s.calls[0].reject(new EngineErr("DISK_LOW", "err.disk_low"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saver.state()).toBe("error");
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0].error.code).toBe("DISK_LOW");
    s.edit();
    s.errors[0].retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names()).toEqual(["j_1:v1", "j_1:v2"]);
    expect(s.saver.state()).toBe("saving");
    s.calls[1].resolve({ rev: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saver.state()).toBe("saved");
  });

  it("sends the failed state again on the next flush even without a new change", async () => {
    const s = setup();
    s.edit();
    void s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.calls[0].reject(new Error("pipe closed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saver.state()).toBe("error");
    expect(s.errors[0].error.code).toBe("INTERNAL");
    void s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names()).toEqual(["j_1:v1", "j_1:v1"]);
  });

  it("treats a save that throws at once like a failed save", async () => {
    const errors: EngineErr[] = [];
    const saver = createAutosaver({
      read: () => ({ jobId: "j_1", project: BASE, history: emptyHistory<Project>() }),
      save: () => {
        throw new EngineErr("BAD_ARGS", "err.bad_args");
      },
      onState: () => undefined,
      onError: (e) => errors.push(e),
    });
    saver.changed();
    await saver.flush();
    expect(saver.state()).toBe("error");
    expect(errors.map((e) => e.code)).toEqual(["BAD_ARGS"]);
  });

  it("still sends the old project's last change after another project opens, without touching the new one's state", async () => {
    const s = setup();
    s.edit();
    void s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.edit(); // v2 of j_1, taken at the flush below
    const old = s.saver.flush();
    s.open("j_2");
    expect(s.saver.state()).toBe("saved");
    s.edit(); // v1 of j_2
    void s.saver.flush();
    s.calls[0].resolve({ rev: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names()).toEqual(["j_1:v1", "j_1:v2"]);
    s.calls[1].reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(0);
    // The old project's failure is reported (with a retry of that snapshot) but j_2 is not in error.
    expect(s.errors).toHaveLength(1);
    expect(s.names()).toEqual(["j_1:v1", "j_1:v2", "j_2:v1"]);
    expect(s.saver.state()).toBe("saving");
    s.calls[2].resolve({ rev: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await old;
    expect(s.saver.state()).toBe("saved");
    s.errors[0].retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.names().at(-1)).toBe("j_1:v2");
    expect(s.saver.state()).toBe("saved");
  });

  it("reports every snapshot that reached the engine, of the open project or one left (PERSIST-2)", async () => {
    const s = setup();
    s.edit();
    const first = s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.open("j_2"); // the store keeps j_1 v1 aside until a save of exactly it gets through
    s.calls[0].reject(new Error("disk full"));
    await first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saved).toEqual([]);
    expect(s.errors).toHaveLength(1);
    s.errors[0].retry();
    await vi.advanceTimersByTimeAsync(0);
    s.calls[1].resolve({ rev: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.saved).toEqual(["j_1:v1"]); // the left scan's own snapshot: the store drops what it kept
    s.edit();
    const second = s.saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.calls[2].resolve({ rev: 1 });
    await second;
    expect(s.saved).toEqual(["j_1:v1", "j_2:v1"]);
  });

  it("stops after dispose", async () => {
    const s = setup();
    s.edit();
    s.saver.dispose();
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    s.edit();
    await s.saver.flush();
    expect(s.sent).toHaveLength(0);
  });
});
