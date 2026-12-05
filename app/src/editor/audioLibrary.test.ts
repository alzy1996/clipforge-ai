/**
 * T5 wiring with the real engine's replies (not the mock): refreshAudioCtx puts asset.list / sfx.list
 * rows into the preview's file table (assetMedia) and the editor's ctx.assets / ctx.sources, and
 * removeAsset sends asset.remove and reloads both lists.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AssetRow, SfxRow } from "../engine/types";
import { refreshAudioCtx, removeAsset } from "./audioLibrary";
import { assetMedia, resetAssetMediaForTests } from "./preview/assetMedia";
import { useEditor } from "./state";

const VID: AssetRow = {
  asset_id: "a_vid1",
  kind: "video",
  name: "clip.mp4",
  path: "C:/Users/me/clip.mp4",
  size_bytes: 1000,
  duration_s: 12,
  width: 1280,
  height: 720,
  fps_num: 30,
  fps_den: 1,
  has_audio: true,
  lufs: -18,
  proxy_path: "C:/cache/assets/a_vid1/proxy.mp4",
  wave_path: "C:/cache/assets/a_vid1/wave.json",
  missing: false,
  created_at: "2026-12-01T00:00:00Z",
};
const SFX: SfxRow = {
  sfx_id: "whoosh_1",
  kind: "whoosh",
  variant: 1,
  duration_s: 0.6,
  peak_dbfs: -3,
  lufs: -15,
  rate: 44100,
  path: "C:/cache/sfx/v1/whoosh_1.wav",
  wave_path: "C:/cache/sfx/v1/whoosh_1.wave.json",
} as SfxRow;

function fakeEngine() {
  let assets: AssetRow[] = [VID];
  const sent: string[] = [];
  const send = (async (cmd: string, args: Record<string, unknown>) => {
    sent.push(cmd);
    if (cmd === "asset.list") return { assets };
    if (cmd === "sfx.list") return { sfx: [SFX] };
    if (cmd === "asset.remove") {
      assets = assets.filter((a) => a.asset_id !== args.asset_id);
      return { asset_id: args.asset_id, removed: true };
    }
    throw new Error(`unexpected ${cmd}`);
  }) as unknown as Parameters<typeof refreshAudioCtx>[1];
  return { send, sent };
}

afterEach(() => resetAssetMediaForTests());

describe("audio library wiring (real engine replies)", () => {
  it("refresh fills the preview's files and ctx; remove sends asset.remove and reloads", async () => {
    const { send, sent } = fakeEngine();
    await refreshAudioCtx(null, send);
    expect(assetMedia("a_vid1")).toEqual({ proxy: VID.proxy_path, wave: VID.wave_path });
    expect(assetMedia("whoosh_1")).toEqual({ proxy: SFX.path, wave: SFX.wave_path });
    const ctx = useEditor.getState().ctx;
    expect(ctx.assets?.a_vid1).toMatchObject({ kind: "file", media: "video", lufs: -18 });
    expect(ctx.assets?.whoosh_1).toMatchObject({ kind: "sfx", lufs: -15 });
    expect(ctx.sources.a_vid1).toBeDefined();

    expect(await removeAsset("a_vid1", send)).toBe(true);
    expect(sent).toContain("asset.remove");
    expect(useEditor.getState().ctx.assets?.a_vid1).toBeUndefined();
    expect(useEditor.getState().ctx.sources.a_vid1).toBeUndefined();
  });
});
