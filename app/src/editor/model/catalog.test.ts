/** The catalog as the app reads it (the same file the engine reads; engine/tests/unit/test_catalog.py). */
import { describe, expect, it } from "vitest";
import {
  ANIM_MIN_FRAMES,
  CATALOG,
  DEFAULT_TRANSITION_KIND,
  K916,
  TEXT_ANIM_KINDS,
  TEXT_ANIM_TILES,
  TRANSITION_KINDS,
  TRANSITION_TILES,
  animAllowed,
  animDefaultFrames,
  edgeDefaultFrames,
  edgeMaxFrames,
  transDefaultFrames,
  transMaxFrames,
  transMinFrames,
  transitionKind,
} from "./catalog";

describe("catalog", () => {
  it("27 kinds, 17 tiles, 12 text animations, 9 tiles", () => {
    expect(CATALOG.schema).toBe("clipforge.catalog/1");
    expect(TRANSITION_KINDS).toHaveLength(27);
    expect(TRANSITION_TILES).toHaveLength(17);
    expect(TEXT_ANIM_KINDS).toHaveLength(12);
    expect(TEXT_ANIM_TILES).toHaveLength(9);
    expect(DEFAULT_TRANSITION_KIND).toBe("fade");
    expect(K916).toBe(0.75);
    expect(ANIM_MIN_FRAMES).toBe(2);
  });

  it("frames at the exact rate: min 3 at 30 fps (2 at 24), max 90 (Zoom out 30), defaults", () => {
    expect(transMinFrames(30)).toBe(3);
    expect(transMinFrames(30000 / 1001)).toBe(3);
    expect(transMinFrames(24)).toBe(2);
    expect(transMinFrames(60)).toBe(6);
    expect(transMaxFrames("fade", 30)).toBe(90);
    expect(transMaxFrames("zoomOut", 30)).toBe(30);
    expect(transDefaultFrames("fade", 30)).toBe(15);
    expect(transDefaultFrames("pushL", 30)).toBe(12);
    expect(transDefaultFrames("flash", 30)).toBe(9);
    expect(edgeDefaultFrames("in", 30)).toBe(15);
    expect(edgeDefaultFrames("out", 30)).toBe(30);
    expect(edgeMaxFrames(30)).toBe(90);
    expect(animDefaultFrames("pop", 30)).toBe(12);
    expect(animDefaultFrames("typewriter", 30)).toBe(30);
    expect(animDefaultFrames("kinetic", 30)).toBeNull();
  });

  it("looks kinds up by own id only; word by word is an In only", () => {
    expect(transitionKind("fade")?.family).toBe("fade");
    expect(transitionKind("toString")).toBeUndefined();
    expect(transitionKind(7)).toBeUndefined();
    expect(animAllowed("kinetic", "in")).toBe(true);
    expect(animAllowed("kinetic", "out")).toBe(false);
    expect(animAllowed("pop", "out")).toBe(true);
    expect(animAllowed("custom", "in")).toBe(false);
  });
});
