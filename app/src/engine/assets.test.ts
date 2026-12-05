import { afterEach, describe, expect, it } from "vitest";
import { catalogSfx } from "../editor/model/audio";
import { createEditorStore } from "../editor/state";
import { assetInfoOf, loadAudioCtx, sfxInfoOf, speechOf } from "./assets";
import { EngineClient, EngineErr } from "./client";
import { createMockTransport, type MockTransport } from "./mockTransport";
import { JOB_IDS } from "./mockScenarios";
import type { AssetRow } from "./types";

let open: { t: MockTransport; c: EngineClient }[] = [];

async function connect() {
  const t = createMockTransport({ latencyMs: 1, speed: 50 });
  const c = new EngineClient(t, { appVersion: "0.1.0", aliveTimeoutMs: 0 });
  open.push({ t, c });
  c.start();
  await c.call("job.list", {}).catch(() => undefined);
  return c;
}

afterEach(() => {
  for (const { t, c } of open) {
    c.stop();
    t.dispose();
  }
  open = [];
});

const row = (more: Partial<AssetRow>): AssetRow => ({
  asset_id: "a_1",
  kind: "audio",
  name: "song.mp3",
  path: "C:\\m\\song.mp3",
  size_bytes: 1,
  duration_s: 42.5,
  width: null,
  height: null,
  fps_num: null,
  fps_den: null,
  has_audio: true,
  lufs: -11.5,
  proxy_path: "C:\\d\\audio.m4a",
  wave_path: "C:\\d\\wave.json",
  missing: false,
  created_at: "2026-12-05T00:00:00.000Z",
  ...more,
});

describe("engine rows → the editor's audio context (T5)", () => {
  it("maps asset rows: file kind, media, length (0 for images), loudness, missing, hasAudio for video", () => {
    expect(assetInfoOf(row({}))).toEqual({ id: "a_1", kind: "file", media: "audio", name: "song.mp3", duration: 42.5, lufs: -11.5, missing: false });
    expect(assetInfoOf(row({ kind: "image", duration_s: 0, lufs: null, has_audio: false }))).toMatchObject({ media: "image", duration: 0, lufs: null });
    expect(assetInfoOf(row({ kind: "video", has_audio: false, missing: true }))).toMatchObject({ media: "video", hasAudio: false, missing: true });
  });

  it("speech before HEAR is unknown (null), after it a list of VOD-second spans", () => {
    const base = { job_id: "j", threshold: 0.5, mic: false, track: 0 };
    expect(speechOf({ ...base, ready: false, spans: [] })).toBeNull();
    expect(speechOf({ ...base, ready: true, spans: [{ t0_s: 1, t1_s: 2.5 }, { t0_s: 3, t1_s: 3 }] })).toEqual([{ t0: 1, t1: 2.5 }]);
  });

  it("the mock engine's SFX are the catalog's 12, with the same ids, kinds, variants and lengths", async () => {
    const c = await connect();
    const { sfx } = await c.call("sfx.list", {});
    const mapped = sfx.map(sfxInfoOf);
    expect(mapped.map(({ lufs: _l, ...rest }) => rest)).toEqual(catalogSfx().map(({ lufs: _l, ...rest }) => rest));
    expect(sfx.every((s) => s.peak_dbfs === -3 && s.rate === 44100 && s.path.endsWith(`${s.sfx_id}.wav`))).toBe(true);
  });

  it("mock imports: kind by extension, the same path again is `existing`, WebP refused, remove", async () => {
    const c = await connect();
    const before = (await c.call("asset.list", {})).assets;
    expect(before.length).toBeGreaterThan(0);
    const path = "C:\\Users\\Player\\Music\\Night Ops.flac";
    const a = await c.call("asset.import", { path });
    expect(a).toMatchObject({ existing: false, asset: { kind: "audio", name: "Night Ops.flac", has_audio: true, missing: false } });
    expect(a.asset.asset_id).toMatch(/^a_/);
    expect((await c.call("asset.import", { path })).existing).toBe(true);
    const img = await c.call("asset.import", { path: "C:\\pics\\badge.png" });
    expect(img.asset).toMatchObject({ kind: "image", duration_s: 0, wave_path: null });
    expect(img.asset.proxy_path).toMatch(/image\.png$/);
    await expect(c.call("asset.import", { path: "C:\\pics\\x.webp" })).rejects.toMatchObject({ code: "ASSET_UNREADABLE", params: { reason: "format" } });
    await expect(c.call("asset.import", { path: "relative.mp3" })).rejects.toBeInstanceOf(EngineErr);
    expect((await c.call("asset.remove", { asset_id: a.asset.asset_id })).removed).toBe(true);
    const ids = (await c.call("asset.list", {})).assets.map((x) => x.asset_id);
    expect(ids).not.toContain(a.asset.asset_id);
    await expect(c.call("asset.remove", { asset_id: a.asset.asset_id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("job.speech spans are sorted, apart and inside the recording; job.loudness names the programme track", async () => {
    const c = await connect();
    const sp = await c.call("job.speech", { job_id: JOB_IDS.vod1 });
    expect(sp.ready).toBe(true);
    expect(sp.spans.length).toBeGreaterThan(10);
    for (let i = 0; i < sp.spans.length; i++) {
      expect(sp.spans[i].t1_s).toBeGreaterThan(sp.spans[i].t0_s);
      if (i) expect(sp.spans[i].t0_s).toBeGreaterThan(sp.spans[i - 1].t1_s);
    }
    const lo = await c.call("job.loudness", { job_id: JOB_IDS.vod1 });
    expect(lo.job_id).toBe(JOB_IDS.vod1);
    expect(typeof lo.lufs).toBe("number");
  });

  it("loadAudioCtx feeds store.setAudioCtx: imports become sources next to the SFX; speech and loudness set", async () => {
    const c = await connect();
    const patch = await loadAudioCtx((cmd, args) => c.call(cmd, args), JOB_IDS.vod1);
    expect(patch.assets.filter((a) => a.kind === "sfx")).toHaveLength(12);
    const file = patch.assets.find((a) => a.kind === "file")!;
    expect(patch.files[file.id].path).toBeTruthy();
    expect(patch.speech!.length).toBeGreaterThan(0);
    expect(typeof patch.loudness).toBe("number");
    const store = createEditorStore({ call: (cmd, args) => c.call(cmd, args) });
    store.getState().setAudioCtx(patch);
    const ctx = store.getState().ctx;
    expect(ctx.sources[file.id]).toMatchObject({ kind: "file", media: file.media });
    expect(ctx.sources.whoosh_1).toMatchObject({ kind: "sfx" });
    expect(ctx.loudness).toBe(patch.loudness);
    store.getState().dispose();
  });
});
