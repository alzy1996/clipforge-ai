import { describe, expect, it } from "vitest";
import { EngineErr } from "../../engine/client";
import type { ClipPreviewReply } from "../../engine/types";
import { RETRY_TRANSIENT_MS, WANT_MS, createPreviewCache } from "./media";

/** A reply for a clip (only the fields the editor reads matter). */
const reply = (clipId: string) => ({ clip_id: clipId, proxy_path: `p/${clipId}.mp4`, proxy_t0_s: 1 }) as unknown as ClipPreviewReply;

/** A cache with a hand-driven clock and timers, and an engine whose replies the test settles. */
function setup() {
  let clock = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const asks: string[] = [];
  const cancels: string[] = [];
  const pending = new Map<string, { resolve: (r: ClipPreviewReply) => void; reject: (e: unknown) => void }>();
  let settled = 0;
  const cache = createPreviewCache({
    ask: (clipId) => {
      asks.push(clipId);
      return new Promise<ClipPreviewReply>((resolve, reject) => pending.set(clipId, { resolve, reject }));
    },
    cancel: (clipId) => {
      cancels.push(clipId);
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
  });
  cache.onSettled(() => settled++);
  /** Moves the clock and runs the timers that are due, in order. */
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > clock) continue;
      timers.delete(id);
      t.fn();
    }
  };
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  return { cache, asks, cancels, pending, advance, flush, settledCount: () => settled };
}

describe("createPreviewCache: asking only for clips still wanted (REAL-1)", () => {
  it("asks for a clip once it has been wanted for WANT_MS, and tells the preview", () => {
    const { cache, asks, advance, settledCount } = setup();
    expect(cache.want("a")).toEqual({ state: "waiting" });
    advance(WANT_MS - 1);
    expect(asks).toEqual([]);
    advance(1);
    expect(asks).toEqual(["a"]);
    expect(settledCount()).toBe(1);
    expect(cache.want("a").state).toBe("loading");
  });

  it("scrubbing across clips asks only for the one the playhead stops on", () => {
    const { cache, asks, advance } = setup();
    // Each pass wants the clip under the playhead; the playhead crosses a, b, c, d in 200 ms.
    for (const id of ["a", "b", "c", "d"]) {
      cache.want(id);
      cache.keepOnly([id]);
      advance(50);
    }
    advance(WANT_MS);
    expect(asks).toEqual(["d"]);
  });

  it("keeps waiting for every clip the latest pass still wants (the picture and the next one)", () => {
    const { cache, asks, advance } = setup();
    cache.want("a");
    cache.want("b");
    cache.keepOnly(["a", "b"]);
    advance(WANT_MS);
    expect(asks.sort()).toEqual(["a", "b"]);
  });

  it("asks once per clip however often it is wanted", async () => {
    const { cache, asks, advance, pending, flush } = setup();
    cache.want("a");
    advance(WANT_MS);
    cache.want("a");
    cache.want("a");
    pending.get("a")?.resolve(reply("a"));
    await flush();
    expect(cache.want("a")).toEqual({ state: "ready", reply: reply("a") });
    expect(asks).toEqual(["a"]);
  });

  it("the waveforms ask at once, and share the one request with the preview", async () => {
    const { cache, asks, advance, pending } = setup();
    const p = cache.get("a");
    expect(asks).toEqual(["a"]);
    cache.want("a");
    advance(WANT_MS);
    expect(asks).toEqual(["a"]);
    pending.get("a")?.resolve(reply("a"));
    await expect(p).resolves.toEqual(reply("a"));
  });
});

describe("createPreviewCache: asking at once, and giving the build slot to the clip at the playhead (REAL-1)", () => {
  it("a jump (not scrubbing) asks at once, with no WANT_MS wait (the review's R1-1)", () => {
    const { cache, asks } = setup();
    expect(cache.want("a", true).state).toBe("loading");
    expect(asks).toEqual(["a"]);
    // Wanted again (at once or not): the same request.
    expect(cache.want("a", true).state).toBe("loading");
    expect(cache.want("a").state).toBe("loading");
    expect(asks).toEqual(["a"]);
  });

  it("a clip waiting while scrubbing is asked at once when the scrub ends", () => {
    const { cache, asks, advance } = setup();
    cache.want("a");
    advance(100);
    expect(asks).toEqual([]);
    cache.want("a", true);
    expect(asks).toEqual(["a"]);
    // Its timer no longer asks a second time.
    advance(WANT_MS);
    expect(asks).toEqual(["a"]);
  });

  it("a clip being made that the playhead has left is cancelled once another clip needs its proxy (the review's R1-2)", async () => {
    const { cache, asks, cancels, pending, flush } = setup();
    // Click to a: asked. Click to b one second later: b is asked and a, which no one wants now, cancelled.
    cache.want("a", true);
    cache.keepOnly(["a"]);
    expect(cancels).toEqual([]);
    cache.want("b", true);
    cache.keepOnly(["b"]);
    expect(asks).toEqual(["a", "b"]);
    expect(cancels).toEqual(["a"]);
    // a's late answer (CANCELLED) is not kept: coming back to a asks again.
    pending.get("a")?.reject(new EngineErr("CANCELLED", "err.cancelled"));
    await flush();
    expect(cache.peek("a")).toBeUndefined();
    cache.want("a", true);
    expect(asks).toEqual(["a", "b", "a"]);
  });

  it("nothing is cancelled while every wanted clip has its proxy, or when the preview closes", async () => {
    const { cache, cancels, pending, flush } = setup();
    cache.want("a", true);
    cache.want("b", true);
    pending.get("b")?.resolve(reply("b"));
    await flush();
    // b is ready: a may finish (it may be the next picture again soon).
    cache.keepOnly(["b"]);
    expect(cancels).toEqual([]);
    // The preview closes (keeps nothing): nothing is cancelled.
    cache.keepOnly([]);
    expect(cancels).toEqual([]);
    expect(cache.peek("a")?.state).toBe("loading");
  });

  it("while scrubbing, a clip still waiting for WANT_MS also takes the slot from one the playhead left", () => {
    const { cache, asks, cancels, advance } = setup();
    cache.want("a");
    cache.keepOnly(["a"]);
    advance(WANT_MS);
    expect(asks).toEqual(["a"]);
    cache.want("b");
    cache.keepOnly(["b"]);
    expect(cancels).toEqual(["a"]);
    advance(WANT_MS);
    expect(asks).toEqual(["a", "b"]);
  });

  it("a clip the waveforms asked for is never cancelled", () => {
    const { cache, cancels } = setup();
    void cache.get("a").catch(() => undefined);
    cache.want("b", true);
    cache.keepOnly(["b"]);
    expect(cancels).toEqual([]);
    expect(cache.peek("a")?.state).toBe("loading");
  });
});

describe("createPreviewCache: failures (REAL-1)", () => {
  it("a timed-out request shows as an error, then the next look after RETRY_TRANSIENT_MS asks again", async () => {
    const { cache, asks, advance, pending, flush } = setup();
    cache.want("a");
    advance(WANT_MS);
    pending.get("a")?.reject(new EngineErr("TIMEOUT", "err.timeout", { cmd: "clip.preview" }));
    await flush();
    const e = cache.want("a");
    expect(e.state === "error" && e.error.code).toBe("TIMEOUT");
    advance(RETRY_TRANSIENT_MS - 1);
    expect(cache.want("a").state).toBe("error");
    advance(1);
    expect(cache.want("a")).toEqual({ state: "waiting" });
    advance(WANT_MS);
    expect(asks).toEqual(["a", "a"]);
  });

  it("the waveforms get a passing failure again only after its time is up", async () => {
    const { cache, asks, pending, flush, advance } = setup();
    const first = cache.get("a");
    pending.get("a")?.reject(new EngineErr("ENGINE_RESTARTED", "err.engine_restarted"));
    await expect(first).rejects.toMatchObject({ code: "ENGINE_RESTARTED" });
    await flush();
    await expect(cache.get("a")).rejects.toMatchObject({ code: "ENGINE_RESTARTED" });
    advance(RETRY_TRANSIENT_MS);
    void cache.get("a");
    expect(asks).toEqual(["a", "a"]);
  });

  it("a failure about the clip itself stays until Retry forgets it", async () => {
    const { cache, asks, advance, pending, flush } = setup();
    cache.want("a");
    advance(WANT_MS);
    pending.get("a")?.reject(new EngineErr("FFMPEG_FAILED", "err.ffmpeg_failed"));
    await flush();
    advance(RETRY_TRANSIENT_MS * 10);
    expect(cache.want("a").state).toBe("error");
    expect(asks).toEqual(["a"]);
    cache.forget("a");
    expect(cache.want("a")).toEqual({ state: "waiting" });
    advance(WANT_MS);
    expect(asks).toEqual(["a", "a"]);
  });

  it("peek never asks", () => {
    const { cache, asks, advance } = setup();
    expect(cache.peek("a")).toBeUndefined();
    advance(WANT_MS * 2);
    expect(asks).toEqual([]);
  });
});
