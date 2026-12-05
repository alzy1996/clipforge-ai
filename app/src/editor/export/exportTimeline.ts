/**
 * The montage export flow (docs/05 §8.8 "App side"): flush the save → snapshot one render plan per
 * format → render the text sprites → `export.stage` → `export.put` every file, one at a time (each
 * reply before the next line: back-pressure) → `export.timeline`. From then on the engine renders
 * that snapshot, whatever Sam edits; its events drive the card and the chip (exportStore.ts).
 *
 * A put line stays under the protocol's 1 MiB: base64 of at most {@link PUT_CHARS} characters, a
 * larger file in numbered parts (each part decodes on its own, so a part is a whole number of
 * base64 quads).
 */
import { engine } from "../../engine";
import { EngineErr } from "../../engine/client";
import type { Format } from "../../engine/types";
import { PLAN_OUT, renderPlan, type RenderPlan } from "../model/plan";
import type { Ctx, Project } from "../model/types";
import { useEditor } from "../state";
import { useMontage, watchMontage, isBusy } from "./exportStore";
import { maskPng, toEngine, type MaskSpec } from "./wire";
import { FontMissingError, renderSprites, type GfxManifest, type SpriteFile } from "./sprites";

/** Most base64 characters in one export.put (the engine's staging.MAX_DATA_CHARS). */
export const PUT_CHARS = 700_000;
/** Raw bytes per part: 3 bytes → 4 characters, so a part is exactly PUT_CHARS characters. */
export const PUT_BYTES = (PUT_CHARS / 4) * 3;

/** Base64 of bytes (chunked: String.fromCharCode on a huge array overflows the stack). */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A file as export.put lines: one when it fits, else parts 0 … n − 1 of PUT_BYTES each. */
export function putArgs(stageId: string, name: string, bytes: Uint8Array) {
  if (bytes.length <= PUT_BYTES) return [{ stage_id: stageId, name, data: toBase64(bytes) }];
  const parts = Math.ceil(bytes.length / PUT_BYTES);
  return Array.from({ length: parts }, (_, part) => ({
    stage_id: stageId,
    name,
    data: toBase64(bytes.subarray(part * PUT_BYTES, (part + 1) * PUT_BYTES)),
    part,
    parts,
  }));
}

/** The montage's plans, one per format (pure: the snapshot at Start). */
export function snapshotPlans(p: Project, ctx: Ctx, formats: readonly Format[], rev: number): Record<string, RenderPlan> {
  const out: Record<string, RenderPlan> = {};
  for (const f of formats) out[f] = renderPlan(p, ctx, PLAN_OUT[f], { rev });
  return out;
}

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const isDemo = () => engine().dev !== null || import.meta.env.VITE_TRANSPORT === "mock";

/** Starts a montage export of the open project. Never throws: the outcome lands in useMontage. */
export async function startMontage(formats: Format[], outDir: string): Promise<void> {
  const m = useMontage.getState();
  if (isBusy(m.phase) || !formats.length || !outDir) return;
  const order = (["16x9", "9x16"] as Format[]).filter((f) => formats.includes(f));
  const abort = new AbortController();
  const { client } = engine();
  watchMontage(client);
  m.patch({
    open: true,
    phase: "preparing",
    formats: order,
    outDir,
    prepPct: 0,
    stage: null,
    format: null,
    filePct: 0,
    overallPct: 0,
    files: [],
    error: null,
    batchId: null,
    demo: isDemo(),
    missedBeats: 0,
    abort,
  });
  const set = useMontage.getState().patch;
  let stageId: string | null = null;
  try {
    const ed = useEditor.getState();
    await ed.flushSave();
    const { project, ctx, jobId } = useEditor.getState();
    if (!project || !jobId) throw new EngineErr("NOT_FOUND", "err.not_found", { what: "project" });
    const rev = useEditor.getState().save.rev;
    set({ jobId });
    const plans = snapshotPlans(project, ctx, order, rev);

    // Sprites: half of the preparation bar; sending the bytes: the other half.
    const sprites: Record<string, { manifest: GfxManifest; files: SpriteFile[] }> = {};
    for (const [i, f] of order.entries()) {
      sprites[f] = await renderSprites(project, ctx, f, {
        out: { w: PLAN_OUT[f].w, h: PLAN_OUT[f].h },
        signal: abort.signal,
        onProgress: (done, total) => set({ prepPct: Math.round(((i + done / Math.max(1, total)) / order.length) * 50) }),
      });
    }
    if (abort.signal.aborted) throw new DOMException("cancelled", "AbortError");

    set({ phase: "staging", prepPct: 50 });
    stageId = (await client.call("export.stage", { job_id: jobId })).stage_id;
    const files: { name: string; bytes: Uint8Array }[] = [];
    const masks = new Map<string, MaskSpec>();
    for (const f of order) {
      const wire = toEngine(plans[f]);
      for (const m of wire.masks) masks.set(m.name, m);
      files.push({ name: `plan_${f}.json`, bytes: json(wire.plan) });
      files.push({ name: `gfx_${f}.json`, bytes: json(sprites[f].manifest) });
      for (const s of sprites[f].files) files.push({ name: s.name, bytes: new Uint8Array(await s.blob.arrayBuffer()) });
    }
    for (const m of masks.values()) files.push({ name: m.name, bytes: await maskPng(m) });
    const total = files.reduce((n, x) => n + x.bytes.length, 0) || 1;
    let sent = 0;
    for (const file of files) {
      for (const args of putArgs(stageId, file.name, file.bytes)) {
        if (abort.signal.aborted) throw new DOMException("cancelled", "AbortError");
        await client.call("export.put", args);
      }
      sent += file.bytes.length;
      set({ prepPct: 50 + Math.round((sent / total) * 50) });
    }
    if (abort.signal.aborted) throw new DOMException("cancelled", "AbortError");
    const r = await client.call("export.timeline", { stage_id: stageId, job_id: jobId, rev, formats: order, out_dir: outDir });
    stageId = null; // the engine owns it now
    // Events may already have moved it on (a fast engine): only a still-staging export changes here.
    if (useMontage.getState().phase === "staging") {
      set({ batchId: r.batch_id, phase: r.queue_position > 0 ? "queued" : "running", prepPct: 100, abort: null });
    } else set({ batchId: r.batch_id, abort: null });
  } catch (e) {
    if (stageId) void client.call("export.stage.drop", { stage_id: stageId }).catch(() => undefined);
    if (e instanceof DOMException && e.name === "AbortError") {
      set({ phase: "cancelled", error: null, abort: null });
      return;
    }
    if (e instanceof FontMissingError) {
      set({ phase: "failed", error: { code: "FONT_MISSING", key: "err.font_missing", params: { font: e.font } }, abort: null });
      return;
    }
    const err = EngineErr.from(e);
    set({ phase: "failed", error: { code: err.code, key: err.key, params: err.params }, abort: null });
  }
}

/** Cancel: while preparing, the app stops; once queued or running, the engine stops the batch. */
export async function cancelMontage(): Promise<void> {
  const s = useMontage.getState();
  if (s.phase === "preparing" || s.phase === "staging") {
    s.abort?.abort();
    return;
  }
  if ((s.phase === "queued" || s.phase === "running") && s.batchId) {
    try {
      await engine().client.call("export.timeline.cancel", { batch_id: s.batchId });
    } catch (e) {
      const err = EngineErr.from(e);
      // NOT_FOUND: it ended meanwhile; its end event says how.
      if (err.code !== "NOT_FOUND") useMontage.getState().patch({ error: { code: err.code, key: err.key, params: err.params } });
    }
  }
}
