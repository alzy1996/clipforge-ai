import { afterEach, describe, expect, it } from "vitest";
import { assetMedia, onAssetMedia, putAssetMedia, resetAssetMediaForTests } from "../preview/assetMedia";
import { isAssetId, waveKey } from "./wave";

afterEach(() => resetAssetMediaForTests());

describe("T5 asset waveforms", () => {
  it("maps asset.list and sfx.list rows to their playable copy and wave.json", () => {
    let told = 0;
    const off = onAssetMedia(() => told++);
    putAssetMedia([
      { asset_id: "a_song", proxy_path: "/cache/assets/a_song/audio.m4a", path: "/home/u/song.mp3", wave_path: "/cache/assets/a_song/wave.json" },
      { sfx_id: "hit_1", path: "/cache/sfx/v1/hit_1.wav", wave_path: "/cache/sfx/v1/hit_1.wave.json" },
      { asset_id: "a_vid", proxy_path: null, wave_path: null },
    ]);
    // The same rows again: no news.
    putAssetMedia([{ sfx_id: "hit_1", path: "/cache/sfx/v1/hit_1.wav", wave_path: "/cache/sfx/v1/hit_1.wave.json" }]);
    off();
    expect(told).toBe(1);
    // An asset plays the engine's copy, never the user's original file.
    expect(assetMedia("a_song")).toEqual({ proxy: "/cache/assets/a_song/audio.m4a", wave: "/cache/assets/a_song/wave.json" });
    expect(assetMedia("hit_1")).toEqual({ proxy: "/cache/sfx/v1/hit_1.wav", wave: "/cache/sfx/v1/hit_1.wave.json" });
    expect(assetMedia("a_vid")).toEqual({ proxy: null, wave: null });
  });

  it("an asset's wave is keyed by its wave.json (no clip.preview); a clip's by its id", () => {
    putAssetMedia([{ sfx_id: "boom_2", path: "/c/boom_2.wav", wave_path: "/c/boom_2.wave.json" }]);
    const kinds: Record<string, string> = { c_1: "clip", song: "file" };
    const kindOf = (id: string) => kinds[id];
    expect(isAssetId("c_1", kindOf)).toBe(false);
    expect(isAssetId("song", kindOf)).toBe(true);
    expect(isAssetId("boom_2", kindOf)).toBe(true);
    expect(waveKey("c_1", false)).toEqual({ key: "c_1", path: null });
    expect(waveKey("boom_2", true)).toEqual({ key: "asset:/c/boom_2.wave.json", path: "/c/boom_2.wave.json" });
    // Not listed yet: nothing to fetch (and nothing cached, so it is fetched once listed).
    expect(waveKey("song", true)).toBeNull();
  });

  it("the production CSP lets the wave fetch reach the asset protocol", async () => {
    const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { readFileSync(p: URL, enc: "utf-8"): string };
    const conf = JSON.parse(fs.readFileSync(new URL("../../../src-tauri/tauri.conf.json", import.meta.url), "utf-8"));
    const csp = JSON.stringify(conf.app?.security?.csp ?? conf);
    const connect = /"connect-src":\s*"([^"]*)"/.exec(csp)?.[1] ?? /connect-src ([^;]*)/.exec(csp)?.[1] ?? "";
    expect(connect).toMatch(/(^|\s)asset:(\s|$)/);
    expect(connect).toContain("http://asset.localhost");
  });
});
