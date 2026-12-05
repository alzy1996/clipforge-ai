import { describe, expect, it } from "vitest";
import { TRANSITION_KINDS } from "../model/catalog";
import { xfadeP } from "../model/plan";
import { flashYuv, isSoftwareRenderer, prefixPasses, ss32, transUniforms, whipRadius } from "./gl";
import { OP, PREFIX_RADIX, prefixFs } from "./glsl";

describe("gl.ts per-frame uniforms (pure; Appendix A in float32)", () => {
  it("has uniforms for every catalog kind, and only the box kinds ask for prefix sums", () => {
    expect(TRANSITION_KINDS.length).toBe(27);
    for (const k of TRANSITION_KINDS) {
      const u = transUniforms(k.id, 5, 15, 640, 360);
      expect(u.op, k.id).toBeGreaterThanOrEqual(0);
      expect(u.sums === "none", k.id).toBe(!["blur", "whipL", "whipR", "whipU", "whipD"].includes(k.id));
    }
  });

  it("a fade carries vf_xfade's float32 progress", () => {
    for (let k = 0; k < 15; k++) {
      const u = transUniforms("fade", k, 15, 640, 360);
      expect(u.op).toBe(OP.FADE);
      expect(u.p).toBe(xfadeP(k, 15));
    }
  });

  it("smoothstep is float32 and clamped", () => {
    expect(ss32(0, 1, -1)).toBe(0);
    expect(ss32(0, 1, 2)).toBe(1);
    expect(ss32(0, 1, 0.5)).toBe(0.5);
    expect(Math.fround(ss32(0.2, 1, 0.37))).toBe(ss32(0.2, 1, 0.37));
  });

  it("the whip radius follows a sine over the window, within [1, W div 2]", () => {
    const r = Array.from({ length: 10 }, (_, k) => whipRadius(k, 10, 640));
    expect(Math.max(...r)).toBe(r[4]);
    expect(r[4]).toBe(r[5]);
    for (const x of r) expect(x >= 1 && x <= 320).toBe(true);
    expect(whipRadius(5, 10, 640, 10)).toBe(320);
  });

  it("flash white is limited-range white", () => {
    expect(flashYuv("#ffffff")).toEqual([235, 128, 128]);
    expect(flashYuv("#000000")).toEqual([16, 128, 128]);
  });

  it("pixelize and zoom carry lookup rows the width / height of the frame", () => {
    const px = transUniforms("pixelate", 7, 15, 640, 360);
    expect(px.lut).not.toBeNull();
    expect(px.lut!.length).toBe(2 * 640);
    const z = transUniforms("zoomIn", 7, 15, 640, 360);
    expect(z.lut).not.toBeNull();
  });
});

describe("prefix sums cost (docs/05 §8.4 pass 3)", () => {
  it("needs ⌈log_R W⌉ passes: 5 at 640 px, 6 at 1920 px (≤ ⌈log₂ W⌉ + 2)", () => {
    expect(PREFIX_RADIX).toBe(4);
    expect(prefixPasses(1)).toBe(0);
    expect(prefixPasses(640)).toBe(5);
    expect(prefixPasses(1920)).toBe(6);
    for (const w of [2, 3, 360, 641, 1080, 1920, 3840]) expect(prefixPasses(w)).toBeLessThanOrEqual(Math.ceil(Math.log2(w)) + 2);
  });

  it("compiles three prefix variants with no runtime branch between them", () => {
    expect(prefixFs("blur")).toContain("A(q)");
    expect(prefixFs("whip")).toContain("shiftAt(q, 0)");
    expect(prefixFs("next")).toContain("texelFetch(u_P0, q, 0)");
    for (const v of ["blur", "whip", "next"] as const) expect(prefixFs(v)).not.toContain("u_first");
  });
});

describe("software renderers", () => {
  it("names SwiftShader, WARP and llvmpipe as software", () => {
    expect(isSoftwareRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)")).toBe(true);
    expect(isSoftwareRenderer("ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0)")).toBe(true);
    expect(isSoftwareRenderer("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(isSoftwareRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe(false);
  });
});
