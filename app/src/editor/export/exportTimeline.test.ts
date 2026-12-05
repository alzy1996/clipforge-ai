import { afterEach, describe, expect, it } from "vitest";
import type { EngineClient } from "../../engine/client";
import { chipPct, interrupted, isBusy, MISSED_BEATS_LIMIT, montageEngineStopped, useMontage, watchMontage } from "./exportStore";
import { PUT_BYTES, PUT_CHARS, putArgs, toBase64 } from "./exportTimeline";

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff);
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

afterEach(() => useMontage.setState({ phase: "idle", batchId: null, missedBeats: 0, error: null, open: false }));

describe("export.put lines", () => {
  it("toBase64 matches btoa, also past the 32 KiB chunk", () => {
    const b = bytes(0x8000 * 2 + 5);
    expect(unb64(toBase64(b))).toEqual(b);
    expect(toBase64(new Uint8Array())).toBe("");
  });

  it("a file up to PUT_BYTES is one line; a larger one is parts of whole base64 quads that rebuild it", () => {
    expect(PUT_BYTES % 3).toBe(0);
    expect((PUT_BYTES / 3) * 4).toBe(PUT_CHARS);
    const one = putArgs("s_1", "a.png", bytes(PUT_BYTES));
    expect(one).toHaveLength(1);
    expect(one[0]).not.toHaveProperty("part");
    expect(one[0].data.length).toBe(PUT_CHARS);

    const big = bytes(PUT_BYTES * 2 + 1);
    const lines = putArgs("s_1", "b.png", big);
    expect(lines.map((l) => [("part" in l ? l.part : -1), ("parts" in l ? l.parts : -1)])).toEqual([[0, 3], [1, 3], [2, 3]]);
    for (const l of lines) {
      expect(l.data.length).toBeLessThanOrEqual(PUT_CHARS);
      expect(l.data.length % 4).toBe(0);
    }
    const back = new Uint8Array(lines.flatMap((l) => [...unb64(l.data)]));
    expect(back).toEqual(big);
  });
});

describe("the montage store", () => {
  it("busy phases and the chip's percentage", () => {
    expect(["preparing", "staging", "queued", "running"].every((p) => isBusy(p as never))).toBe(true);
    expect(["idle", "done", "failed", "cancelled"].some((p) => isBusy(p as never))).toBe(false);
    expect(chipPct({ phase: "preparing", prepPct: 100, overallPct: 0 })).toBe(5);
    expect(chipPct({ phase: "staging", prepPct: 50, overallPct: 0 })).toBe(3);
    expect(chipPct({ phase: "queued", prepPct: 100, overallPct: 0 })).toBe(5);
    expect(chipPct({ phase: "running", prepPct: 100, overallPct: 50 })).toBe(53);
    expect(chipPct({ phase: "running", prepPct: 100, overallPct: 100 })).toBe(100);
  });

  it("reset is refused while an export runs", () => {
    useMontage.setState({ phase: "running", batchId: "m_1" });
    useMontage.getState().reset();
    expect(useMontage.getState().phase).toBe("running");
    useMontage.setState({ phase: "done" });
    useMontage.getState().reset();
    expect(useMontage.getState().phase).toBe("idle");
  });

  it("an engine stop ends a montage under way as interrupted", () => {
    useMontage.setState({ phase: "running", batchId: "m_1" });
    montageEngineStopped();
    expect(useMontage.getState()).toMatchObject(interrupted());
    useMontage.setState({ phase: "done", error: null });
    montageEngineStopped();
    expect(useMontage.getState().phase).toBe("done");
  });
});

describe("watchMontage", () => {
  it("two heartbeats without the running batch mark it interrupted; one naming it resets the count", () => {
    const handlers = new Map<string, ((d: unknown) => void)[]>();
    const fake = {
      on: (name: string, fn: (d: unknown) => void) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        return () => undefined;
      },
    } as unknown as EngineClient;
    watchMontage(fake);
    watchMontage(fake); // idempotent: one handler per event
    expect(handlers.get("engine.heartbeat")).toHaveLength(1);
    const emit = (name: string, d: unknown) => handlers.get(name)!.forEach((fn) => fn(d));
    const beat = (batch_id: string | null) => emit("engine.heartbeat", { ts: "", batch_id, stage: batch_id ? "export" : null });

    useMontage.setState({ phase: "running", batchId: "m_lost", missedBeats: 0 });
    beat("m_lost");
    expect(useMontage.getState().missedBeats).toBe(0);
    beat(null);
    expect(useMontage.getState()).toMatchObject({ phase: "running", missedBeats: 1 });
    beat("m_lost");
    expect(useMontage.getState().missedBeats).toBe(0);
    for (let i = 0; i < MISSED_BEATS_LIMIT; i++) beat("j_other");
    expect(useMontage.getState()).toMatchObject({ phase: "failed", error: { code: "INTERRUPTED" } });

    // Events of another batch are ignored; its own progress / done move the card.
    useMontage.setState({ phase: "running", batchId: "m_2", error: null, files: [], overallPct: 0 });
    emit("export.timeline.progress", { batch_id: "m_x", stage: "video", format: "16x9", file_pct: 50, overall_pct: 50 });
    expect(useMontage.getState().overallPct).toBe(0);
    emit("export.timeline.progress", { batch_id: "m_2", stage: "video", format: "16x9", file_pct: 50, overall_pct: 40 });
    emit("export.timeline.progress", { batch_id: "m_2", stage: "video", format: "16x9", file_pct: 60, overall_pct: 30 });
    expect(useMontage.getState()).toMatchObject({ stage: "video", format: "16x9", filePct: 60, overallPct: 40 });
    emit("export.timeline.done", { batch_id: "m_2", files_ok: 1, files_failed: 0, out_dir: "D:\\out" });
    expect(useMontage.getState()).toMatchObject({ phase: "done", overallPct: 100, outDir: "D:\\out" });
  });
});
