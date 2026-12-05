import { describe, expect, it } from "vitest";
import fixture from "../engine/fixtures/vod1_samples.json";
import type { HardwareReply } from "../engine/types";
import { compareVersions, driverIsOld, hwRows, hwVerdict, pickGpu } from "./hardware";

const sam = (): HardwareReply => ({ ...(fixture.hardware_sam_pc as HardwareReply), driver_min: "527.41" });
const cloud = (): HardwareReply => ({ ...(fixture.hardware_cloud as HardwareReply), driver_min: "527.41" });
const row = (h: HardwareReply, id: string) => hwRows(h).find((r) => r.id === id)!;

describe("setup hardware check", () => {
  it("compares driver versions part by part", () => {
    expect(compareVersions("566.36", "527.41")).toBeGreaterThan(0);
    expect(compareVersions("512.95", "527.41")).toBeLessThan(0);
    expect(compareVersions("527.41", "527.41")).toBe(0);
    expect(compareVersions("527.4", "527.41")).toBeLessThan(0);
  });

  it("Sam's PC (RTX 3070, 8 GB, T1) passes every row", () => {
    const h = sam();
    expect(hwVerdict(h)).toBe("ok");
    expect(hwRows(h).map((r) => [r.id, r.level])).toEqual([
      ["gpu", "ok"],
      ["vram", "ok"],
      ["driver", "ok"],
      ["disk", "ok"],
      ["tier", "ok"],
    ]);
    expect(row(h, "gpu").value).toBe("NVIDIA GeForce RTX 3070");
  });

  it("no graphics card: the card row fails and the rest says not checked", () => {
    const h = cloud();
    expect(hwVerdict(h)).toBe("noGpu");
    expect(row(h, "gpu").level).toBe("fail");
    expect(row(h, "gpu").reason).toEqual({ key: "setup.gpu.noneHint" }); // a reason and what happens next
    expect(row(h, "vram").level).toBe("na");
    expect(row(h, "driver").level).toBe("na");
  });

  it("below minimum: 6 GB, an old driver and T0 warn", () => {
    const h: HardwareReply = {
      gpus: [{ name: "NVIDIA GeForce GTX 1660 SUPER", vendor: "nvidia", vram_mb: 6144, driver: "512.95" }],
      tier: "T0",
      cuda_ok: false,
      vulkan_ok: null,
      encoders: ["h264_nvenc"],
      disk_free_mb: 8000,
      driver_min: "527.41",
    };
    expect(hwVerdict(h)).toBe("belowMin");
    expect(driverIsOld(h)).toBe(true);
    expect(row(h, "vram")).toMatchObject({ level: "warn", reason: { key: "setup.vram.low", params: { min: 8 } } });
    expect(row(h, "driver")).toMatchObject({ level: "warn", reason: { key: "setup.driver.old", params: { min: "527.41" } } });
    expect(row(h, "disk").level).toBe("warn");
    expect(row(h, "tier").level).toBe("warn");
  });

  it("prefers the NVIDIA card when there are two", () => {
    const h: HardwareReply = {
      ...sam(),
      gpus: [
        { name: "Intel UHD 770", vendor: "intel", vram_mb: 16384, driver: "31.0" },
        { name: "NVIDIA GeForce RTX 4070", vendor: "NVIDIA", vram_mb: 12282, driver: "566.36" },
      ],
    };
    expect(pickGpu(h)?.name).toBe("NVIDIA GeForce RTX 4070");
  });
});
