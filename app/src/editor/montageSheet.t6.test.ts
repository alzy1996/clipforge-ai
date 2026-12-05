import { describe, expect, it } from "vitest";
import { initialOpts, montageSongs, songEndClock } from "./MontageSheet";
import { DEFAULT_MONTAGE_OPTS } from "./state";
import type { AssetInfo, Ctx } from "./model/types";
import { useMontage } from "./export/exportStore";

const asset = (id: string, name: string, more: Partial<AssetInfo> = {}): AssetInfo => ({
  id,
  kind: "file",
  media: "audio",
  name,
  duration: 90,
  lufs: -12,
  missing: false,
  ...more,
});

describe("Auto Montage sheet helpers", () => {
  const songs = [asset("a2", "Beta.mp3"), asset("a1", "Alpha.mp3")];
  const ctx = {
    assets: {
      a1: songs[1],
      a2: songs[0],
      gone: asset("gone", "Gone.mp3", { missing: true }),
      pic: asset("pic", "Pic.png", { media: "image" }),
      sfx: asset("sfx", "Whoosh 1", { kind: "sfx" }),
    },
  } as unknown as Ctx;

  it("lists only imported songs on disk, by name", () => {
    expect(montageSongs(ctx).map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(montageSongs({} as Ctx)).toEqual([]);
  });

  it("opens with the defaults, then the open montage's options, then the last used", () => {
    const list = montageSongs(ctx);
    expect(initialOpts(null, undefined, list)).toEqual({ pace: "calm", length: "all", music: null });
    expect(DEFAULT_MONTAGE_OPTS).toMatchObject({ pace: "calm", length: "all", music: null });
    expect(initialOpts(null, { pace: "fast", length: "fit", music: "a1" }, list)).toEqual({ pace: "fast", length: "fit", music: "a1" });
    expect(initialOpts({ pace: "calm", length: "fit", music: "a2" }, { pace: "fast", length: "all", music: "a1" }, list)).toEqual({
      pace: "calm",
      length: "fit",
      music: "a2",
    });
  });

  it("drops a song that is gone, and Fit without a song becomes All clips", () => {
    expect(initialOpts({ pace: "fast", length: "fit", music: "gone" }, undefined, montageSongs(ctx))).toEqual({ pace: "fast", length: "all", music: null });
  });

  it("writes the song's end as m:ss from its frame and the rate", () => {
    expect(songEndClock(30 * 95, 30)).toBe("1:35");
    expect(songEndClock(Math.round(59.94 * 61.5), 59.94)).toBe("1:01");
    expect(songEndClock(100, 0)).toBe("0:00");
  });
});

describe("montage export: per-format progress", () => {
  it("starts idle with no per-format progress or chunks", () => {
    useMontage.getState().reset();
    const s = useMontage.getState();
    expect(s.formatPct).toEqual({});
    expect(s.chunk).toBeNull();
    expect(s.chunks).toBeNull();
  });
});
