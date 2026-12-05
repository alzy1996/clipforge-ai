/**
 * Clip proxies for the editor (docs/05 §7.5): one `clip.preview` per clip, shared by the preview
 * (the 540p proxy and its start time) and the timeline's waveforms (wave.json). The engine makes a
 * proxy the first time and builds them one at a time, so a reply can take a while. Three rules keep
 * that queue short and honest:
 *
 * - The preview asks at once for a clip it wants (a click on the ruler or the bar, the cut keys,
 *   playing), except while a drag or a held key is scrubbing: then only for a clip it still wants
 *   after {@link WANT_MS}, so scrubbing across ten clips asks for the one the playhead stops on, not
 *   for all ten. The waveforms ask at once (`clipPreview`): a block on screen needs its sound.
 * - A clip still being made that the preview has left gives the engine's build slot to the one it
 *   wants now: its request is cancelled (`clip.preview.cancel`) and forgotten, so the clip under the
 *   playhead never waits for a build no one wants (REAL-1). A clip the waveforms asked for is kept.
 * - A failed reply is kept (the preview shows it with Retry) until `forgetPreview`, except a
 *   passing failure (the call timed out, the engine restarted or was busy): that one is shown, and
 *   the next look after {@link RETRY_TRANSIENT_MS} asks again by itself, so a proxy that was still
 *   being made is picked up once it is ready.
 */
import { EngineErr } from "../../engine/client";
import type { ClipPreviewReply } from "../../engine/types";
import { call } from "../../state/actions";

/** Where a clip's proxy request stands ("waiting": wanted, not asked yet). */
export type PreviewEntry =
  | { state: "waiting" }
  | { state: "loading"; promise: Promise<ClipPreviewReply> }
  | { state: "ready"; reply: ClipPreviewReply }
  | { state: "error"; error: EngineErr };

/** While scrubbing, how long the preview must keep wanting a clip before its proxy is asked for (ms). */
export const WANT_MS = 300;
/** After a passing failure, how long the error shows before the next look asks again (ms). */
export const RETRY_TRANSIENT_MS = 5_000;
/** Failures that say nothing about the clip itself: asking again later can work. */
export const TRANSIENT_CODES: ReadonlySet<string> = new Set(["TIMEOUT", "ENGINE_STOPPED", "ENGINE_RESTARTED", "BUSY", "GPU_BUSY"]);

/** What a preview cache needs from the outside (the real ones by default; fakes in tests). */
export interface PreviewCacheDeps {
  ask: (clipId: string) => Promise<ClipPreviewReply>;
  /** Tells the engine a request is no longer wanted (its build or wait stops). */
  cancel?: (clipId: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** The clip-proxy cache: see the file comment. */
export interface PreviewCache {
  /** The clip's entry now, without asking the engine. */
  peek(clipId: string): PreviewEntry | undefined;
  /**
   * The clip's entry for the preview: a clip not asked yet is asked at once (`atOnce`), else once it
   * has been wanted for WANT_MS (scrubbing).
   */
  want(clipId: string, atOnce?: boolean): PreviewEntry;
  /**
   * The clips the preview wants after its latest pass: a waiting clip that is not among them is
   * dropped (the playhead moved on before it was asked for), and while one of them still needs its
   * proxy, a clip being made that is not among them is cancelled (unless the waveforms asked for it).
   */
  keepOnly(clipIds: Iterable<string>): void;
  /** The clip's reply, asking at once (the waveforms). */
  get(clipId: string): Promise<ClipPreviewReply>;
  /** Calls `fn` whenever a request ends or a wait ends; returns the unsubscribe function. */
  onSettled(fn: () => void): () => void;
  /** Forgets a clip's reply so the next look asks the engine again (Retry). */
  forget(clipId: string): void;
}

/** A clip-proxy cache over `deps` (see the file comment). */
export function createPreviewCache(deps: PreviewCacheDeps): PreviewCache {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  /** Asked clips: loading, ready or failed. */
  const cache = new Map<string, Exclude<PreviewEntry, { state: "waiting" }>>();
  /** When a passing failure may be asked again. */
  const retryAt = new Map<string, number>();
  /** Clips wanted and not asked yet, with their timer. */
  const waiting = new Map<string, unknown>();
  /** Clips the waveforms asked for: never cancelled. */
  const pinned = new Set<string>();
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const fn of [...listeners]) fn();
  };

  const request = (clipId: string) => {
    const pending = waiting.get(clipId);
    if (pending !== undefined) clearTimer(pending);
    waiting.delete(clipId);
    retryAt.delete(clipId);
    const promise = deps.ask(clipId);
    const entry = { state: "loading", promise } as const;
    cache.set(clipId, entry);
    promise
      .then(
        (reply) => {
          if (cache.get(clipId) === entry) cache.set(clipId, { state: "ready", reply });
        },
        (e) => {
          if (cache.get(clipId) !== entry) return;
          const error = EngineErr.from(e);
          cache.set(clipId, { state: "error", error });
          if (TRANSIENT_CODES.has(error.code)) retryAt.set(clipId, now() + RETRY_TRANSIENT_MS);
        },
      )
      .finally(tell);
    return entry;
  };

  /** The asked entry, with a passing failure dropped once its time is up. */
  const current = (clipId: string) => {
    const e = cache.get(clipId);
    const at = retryAt.get(clipId);
    if (e?.state === "error" && at !== undefined && now() >= at) {
      cache.delete(clipId);
      retryAt.delete(clipId);
      return undefined;
    }
    return e;
  };

  return {
    peek: (clipId) => current(clipId) ?? (waiting.has(clipId) ? { state: "waiting" } : undefined),

    want(clipId, atOnce = false) {
      const e = current(clipId);
      if (e) return e;
      if (atOnce) return request(clipId);
      if (!waiting.has(clipId)) {
        const handle = setTimer(() => {
          if (!waiting.has(clipId)) return;
          request(clipId);
          tell();
        }, WANT_MS);
        waiting.set(clipId, handle);
      }
      return { state: "waiting" };
    },

    keepOnly(clipIds) {
      const keep = new Set(clipIds);
      for (const [id, handle] of [...waiting]) {
        if (keep.has(id)) continue;
        clearTimer(handle);
        waiting.delete(id);
      }
      // A wanted clip that still needs its proxy takes the build slot from one the preview has left.
      const needs = [...keep].some((id) => {
        const e = cache.get(id);
        return e ? e.state === "loading" : waiting.has(id);
      });
      if (!needs) return;
      for (const [id, e] of [...cache]) {
        if (e.state !== "loading" || keep.has(id) || pinned.has(id)) continue;
        cache.delete(id);
        deps.cancel?.(id);
      }
    },

    get(clipId) {
      pinned.add(clipId);
      const e = current(clipId) ?? request(clipId);
      if (e.state === "ready") return Promise.resolve(e.reply);
      if (e.state === "error") return Promise.reject(e.error);
      return e.promise;
    },

    onSettled(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    forget(clipId) {
      cache.delete(clipId);
      retryAt.delete(clipId);
    },
  };
}

/** The app's one cache, over the engine's `clip.preview` (an engine without the cancel ignores it). */
const shared = createPreviewCache({
  ask: (clipId) => call("clip.preview", { clip_id: clipId }),
  cancel: (clipId) => {
    call("clip.preview.cancel", { clip_id: clipId }).catch(() => undefined);
  },
});

/** The clip's preview entry for the preview panel (see {@link PreviewCache.want}). */
export function previewEntry(clipId: string, atOnce = false): PreviewEntry {
  return shared.want(clipId, atOnce);
}

/** Drops waiting clips the preview no longer wants (see {@link PreviewCache.keepOnly}). */
export function keepPreviews(clipIds: Iterable<string>): void {
  shared.keepOnly(clipIds);
}

/** The clip's preview reply, asked at once (the same request for every caller). */
export function clipPreview(clipId: string): Promise<ClipPreviewReply> {
  return shared.get(clipId);
}

/** Calls `fn` whenever a request ends or a wait ends (ok or not); returns the unsubscribe function. */
export function onPreviewSettled(fn: () => void): () => void {
  return shared.onSettled(fn);
}

/** Forgets a clip's reply so the next look asks the engine again (Retry). */
export function forgetPreview(clipId: string): void {
  shared.forget(clipId);
}

/** The clip's entry now, without asking (Retry reads the reply it replaces). */
export function peekPreview(clipId: string): PreviewEntry | undefined {
  return shared.peek(clipId);
}

// --- cross-origin reads for the WebGL preview (docs/05 §8.4 "CORS") ------------------------------

/** What a CORS probe found: the server lets us read the URL / refuses (no ACAO) / could not tell. */
export type CorsProbe = "ok" | "cors" | "unknown";

/**
 * Whether the WebGL preview may read a media URL's pixels. The video slots carry
 * crossOrigin="anonymous" (Tauri's asset protocol and the dev bridge send
 * Access-Control-Allow-Origin); a slot that fails to load is probed here: a CORS fetch that fails
 * where an opaque (no-cors) one succeeds means the server refuses cross-origin reads, and the whole
 * preview goes back to T2's DOM path for the session. The body is never read (aborted once the
 * headers are in). Allowed by the CSP's connect-src (`asset: http://asset.localhost`).
 */
export async function probeCors(url: string, fetchFn: typeof fetch = (u, i) => fetch(u, i)): Promise<CorsProbe> {
  const once = async (mode: RequestMode) => {
    const ctl = new AbortController();
    try {
      await fetchFn(url, { mode, cache: "no-store", signal: ctl.signal, credentials: "omit" });
      return true;
    } catch {
      return false;
    } finally {
      ctl.abort();
    }
  };
  if (await once("cors")) return "ok";
  return (await once("no-cors")) ? "cors" : "unknown";
}

/** The preview's session-wide switch to T2's DOM path after the first CORS failure (never switched back). */
let corsBroken = false;
const corsListeners = new Set<() => void>();

/** A cross-origin read failed: the preview draws with the DOM for the rest of the session. */
export function markCorsFailed(): void {
  if (corsBroken) return;
  corsBroken = true;
  console.warn("preview: a proxy refused cross-origin reads; showing transitions as cuts for this session");
  for (const fn of [...corsListeners]) fn();
}

/** Whether a CORS failure has switched the preview to the DOM path. */
export function corsFailed(): boolean {
  return corsBroken;
}

/** Calls `fn` once a CORS failure switches the preview; returns the unsubscribe function. */
export function onCorsFailed(fn: () => void): () => void {
  corsListeners.add(fn);
  return () => {
    corsListeners.delete(fn);
  };
}

/** Tests only: forgets a CORS failure. */
export function resetCorsForTests(): void {
  corsBroken = false;
}
