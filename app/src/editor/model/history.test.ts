import { describe, expect, it } from "vitest";
import { HISTORY_LIMIT, SAVE_BYTES, SAVE_LINE_OVERHEAD, emptyHistory, historyForSave, jsonBytes, record, redo, trimForSave, undo, type History } from "./history";
import { addText, moveItems } from "./ops";
import { vod1Project } from "./testkit";
import type { Project } from "./types";

/** Records values 1 … n as if each was the state before the next change. */
function recorded(n: number, limit?: number): History<number> {
  let h = emptyHistory<number>(limit);
  for (let v = 1; v <= n; v++) h = record(h, v);
  return h;
}

const bytes = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;

describe("undo / redo", () => {
  it("starts empty with the default limit", () => {
    expect(emptyHistory()).toEqual({ past: [], future: [], limit: HISTORY_LIMIT });
    expect(HISTORY_LIMIT).toBe(100);
  });

  it("undo returns the previous value, redo the undone one", () => {
    // Values 1 → 2 → 3: past [1, 2], current 3.
    const h = recorded(2);
    const u1 = undo(h, 3);
    expect(u1?.value).toBe(2);
    const u2 = u1 && undo(u1.history, u1.value);
    expect(u2?.value).toBe(1);
    expect(u2 && undo(u2.history, u2.value)).toBeNull();
    const r1 = u2 && redo(u2.history, u2.value);
    expect(r1?.value).toBe(2);
    const r2 = r1 && redo(r1.history, r1.value);
    expect(r2?.value).toBe(3);
    expect(r2 && redo(r2.history, r2.value)).toBeNull();
    expect(r2?.history).toEqual(h);
  });

  it("nothing to undo or redo → null", () => {
    expect(undo(emptyHistory<number>(), 1)).toBeNull();
    expect(redo(emptyHistory<number>(), 1)).toBeNull();
  });

  it("a new change after undo clears redo", () => {
    const h = recorded(2);
    const u = undo(h, 3);
    expect(u?.history.future).toEqual([3]);
    const after = u && record(u.history, u.value);
    expect(after).toEqual({ past: [1, 2], future: [], limit: 100 });
  });

  it("keeps at most `limit` past steps, dropping the oldest (also on redo)", () => {
    expect(recorded(5, 3).past).toEqual([3, 4, 5]);
    const h: History<number> = { past: [1, 2, 3], future: [9], limit: 3 };
    expect(redo(h, 4)?.history.past).toEqual([2, 3, 4]);
    expect(recorded(5, 0).past).toEqual([]);
  });

  it("never changes the history it is given", () => {
    const h = recorded(3);
    const copy = JSON.parse(JSON.stringify(h)) as History<number>;
    record(h, 9);
    undo(h, 4);
    redo({ ...h, future: [7] }, 4);
    trimForSave(h, 1);
    expect(h).toEqual(copy);
  });

  it("projects: each step is the snapshot before the change", () => {
    const { project } = vod1Project();
    let h = emptyHistory<Project>();
    let cur = project;
    for (const words of ["one", "two"]) {
      h = record(h, cur);
      cur = addText(cur, 0, words).project;
    }
    const back = undo(h, cur);
    expect(back?.value.items.filter((it) => it.kind === "text")).toHaveLength(1);
    const first = back && undo(back.history, back.value);
    expect(first?.value).toBe(project);
  });
});

describe("trimForSave", () => {
  it("keeps the newest maxSteps past steps and drops redo", () => {
    const h = { ...recorded(60), future: [99] };
    const saved = trimForSave(h);
    expect(saved.past).toEqual(Array.from({ length: 50 }, (_, i) => i + 11));
    expect(saved.future).toEqual([]);
    expect(saved.limit).toBe(100);
    expect(trimForSave(h, 5).past).toEqual([56, 57, 58, 59, 60]);
    expect(trimForSave(h, 0).past).toEqual([]);
  });

  it("stops at the byte cap: the newest steps that fit, as whole JSON", () => {
    const step = (i: number) => ({ i, pad: "x".repeat(90) });
    let h = emptyHistory<{ i: number; pad: string }>();
    for (let i = 0; i < 40; i++) h = record(h, step(i));
    const cap = 1000;
    const saved = trimForSave(h, 50, cap);
    expect(saved.past.length).toBeGreaterThan(0);
    expect(saved.past[saved.past.length - 1].i).toBe(39);
    expect(bytes(saved)).toBeLessThanOrEqual(cap);
    // One more step would not fit.
    const oneMore = { ...saved, past: [h.past[h.past.length - saved.past.length - 1], ...saved.past] };
    expect(bytes(oneMore)).toBeGreaterThan(cap);
  });

  it("counts UTF-8 bytes (Arabic letters are two bytes)", () => {
    const arabic = "م".repeat(300);
    const h = record(emptyHistory<string>(), arabic);
    expect(JSON.stringify(h).length).toBeLessThan(400);
    expect(trimForSave(h, 50, 400).past).toEqual([]);
    expect(trimForSave(h, 50, 700).past).toEqual([arabic]);
  });

  it("VOD #1 projects (1.9 KB each): 60 reorders keep the newest 50 under 600 KB", () => {
    const { project, ctx } = vod1Project();
    expect(bytes(project)).toBe(1973); // T3: + rate, transitions, fadeIn / fadeOut and four text fields
    let h = emptyHistory<Project>();
    let cur = project;
    for (let i = 0; i < 60; i++) {
      h = record(h, cur);
      cur = moveItems(cur, ctx, [cur.items[i % cur.items.length].id], 600);
    }
    const saved = trimForSave(h);
    expect(saved.past).toHaveLength(50);
    expect(saved.past[49]).toBe(h.past[59]);
    expect(bytes(saved)).toBeLessThanOrEqual(600_000);
  });

  it("growing projects: exactly the newest steps that fit (checked by brute force)", () => {
    const { project } = vod1Project();
    let h = emptyHistory<Project>();
    let cur = project;
    for (let i = 0; i < 60; i++) {
      h = record(h, cur);
      cur = addText(cur, i * 10, `step ${i}`).project;
    }
    for (const cap of [600_000, 100_000, 20_000, 1_000]) {
      const saved = trimForSave(h, 50, cap);
      let best = 0;
      for (let k = 1; k <= 50; k++) if (bytes({ past: h.past.slice(-k), future: [], limit: h.limit }) <= cap) best = k;
      expect(saved.past).toHaveLength(best);
      expect(bytes(saved)).toBeLessThanOrEqual(cap);
    }
    // Each text adds about 317 bytes, so 50 steps of this run pass 600 KB.
    expect(trimForSave(h).past.length).toBeLessThan(50);
  });
});

describe("historyForSave (PERSIST-1)", () => {
  /** VOD #1 with n texts of 500 Arabic letters (1 KB each), and the history of a change made after it. */
  function big(n: number) {
    let p = vod1Project().project;
    for (let k = 0; k < n; k++) p = addText(p, k * 100, "ك".repeat(500)).project;
    const value = { ...p, aspect: "9x16" as const };
    return { value, history: record(emptyHistory<Project>(), p) };
  }

  it("gives the history only what the project leaves of the 600 KB line", () => {
    for (const n of [150, 250, 330, 380, 420]) {
      const { value, history } = big(n);
      const h = historyForSave(history, value);
      const line = jsonBytes(value) + jsonBytes(h) + SAVE_LINE_OVERHEAD;
      expect(line, `n=${n}`).toBeLessThanOrEqual(SAVE_BYTES);
      // The step is kept while it fits, dropped when it does not (never a save that must fail).
      expect(h.past.length, `n=${n}`).toBe(2 * jsonBytes(value) + 64 + SAVE_LINE_OVERHEAD <= SAVE_BYTES ? 1 : 0);
    }
  });

  it("a project bigger than the line budget saves with no history at all", () => {
    const { value, history } = big(700); // about 730 KB: the engine still takes it alone (900 000)
    expect(jsonBytes(value)).toBeGreaterThan(SAVE_BYTES);
    expect(historyForSave(history, value).past).toEqual([]);
  });

  it("a small project keeps the same steps as trimForSave with the room it leaves", () => {
    const { value, history } = big(10);
    expect(historyForSave(history, value)).toEqual(trimForSave(history, 50, SAVE_BYTES - jsonBytes(value) - SAVE_LINE_OVERHEAD));
    expect(historyForSave(history, value).past).toHaveLength(1);
  });
});
