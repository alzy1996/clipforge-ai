import { afterEach, describe, expect, it } from "vitest";
import { assetInfoOf } from "./assets";
import { EngineClient } from "./client";
import { createMockTransport, type MockTransport } from "./mockTransport";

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
  for (const { c } of open) c.stop();
  open = [];
});

describe("T6 mock beats (asset rows, made in code)", () => {
  it("songs carry a steady beat grid inside the song and its bpm; pictures and videos carry none", async () => {
    const c = await connect();
    const { assets } = await c.call("asset.list", {});
    const songs = assets.filter((a) => a.kind === "audio");
    expect(songs.length).toBeGreaterThan(0);
    for (const s of songs) {
      const b = s.beats ?? [];
      expect(b.length).toBeGreaterThan(10);
      expect(s.bpm).toBeGreaterThanOrEqual(96);
      expect(s.bpm).toBeLessThanOrEqual(151);
      expect(b[0]).toBeGreaterThanOrEqual(0);
      expect(b[b.length - 1]).toBeLessThan(s.duration_s);
      const step = 60 / (s.bpm as number);
      for (let i = 1; i < b.length; i++) expect(Math.abs(b[i] - b[i - 1] - step)).toBeLessThan(0.002);
      expect(assetInfoOf(s).beats).toEqual(b);
    }
    for (const a of assets.filter((x) => x.kind !== "audio")) {
      expect(a.beats ?? null).toBeNull();
      expect(assetInfoOf(a).beats).toBeUndefined();
    }
    const imported = await c.call("asset.import", { path: "C:\\Users\\Player\\Music\\Night Ops.flac" });
    expect(imported.asset.beats?.length).toBeGreaterThan(10);
  });
});
