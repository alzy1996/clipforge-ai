/** T3 keys (docs/05 §8.7): plain X adds the last-used transition; `[` / `]` change the selected one's length. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { keyAction, runKeyAction, type KeyLike } from "./keys";
import { vod1Project } from "./model/testkit";
import { mainOrder } from "./model/transitions";
import { useEditor } from "./state";

function press(code: string, mods: Partial<Omit<KeyLike, "code">> = {}): KeyLike {
  return { code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods };
}

function ready() {
  const { project, ctx, clips } = vod1Project();
  useEditor.setState({ status: "ready", project, ctx, clips, jobId: project.jobId, playhead: 0, selection: [], lastTransitionKind: "fade" });
  return project;
}

afterEach(() => {
  useEditor.getState().dispose();
});

describe("T3 key mapping", () => {
  it("X alone adds a transition; Ctrl+X is still Cut; [ ] with and without Shift", () => {
    expect(keyAction(press("KeyX"))).toBe("addTransition");
    expect(keyAction(press("KeyX", { ctrlKey: true }))).toBe("cut");
    expect(keyAction(press("KeyX", { shiftKey: true }))).toBeNull();
    expect(keyAction(press("BracketLeft"))).toBe("transShorter");
    expect(keyAction(press("BracketRight"))).toBe("transLonger");
    expect(keyAction(press("BracketLeft", { shiftKey: true }))).toBe("transShorterBig");
    expect(keyAction(press("BracketRight", { shiftKey: true }))).toBe("transLongerBig");
    expect(keyAction(press("BracketRight", { altKey: true }))).toBeNull();
  });
});

describe("runKeyAction X and [ ]", () => {
  it("X adds the last-used kind at the cut nearest the playhead and selects it", () => {
    const p = ready();
    const order = mainOrder(p);
    const cut2 = order[1].start + order[1].dur; // the second cut
    useEditor.getState().setPlayhead(cut2 - 40);
    useEditor.setState({ lastTransitionKind: "dipWhite" });
    const added = vi.fn();
    runKeyAction("addTransition", "", undefined, { onTransitionAdded: added });
    const s = useEditor.getState();
    expect(s.project?.transitions).toEqual([{ id: expect.any(String), a: order[1].id, kind: "dipWhite", dur: 15 }]);
    expect(s.selection).toEqual([s.project?.transitions[0].id]);
    expect(added).toHaveBeenCalledWith(s.project?.transitions[0].id, undefined);
    // Again: the same cut keeps its one transition.
    runKeyAction("addTransition", "", undefined, { onTransitionAdded: added });
    expect(useEditor.getState().project?.transitions).toHaveLength(1);
  });

  it("X says why when it cannot add (no cut: a single clip)", () => {
    const p = ready();
    const first = mainOrder(p)[0];
    useEditor.setState({ project: { ...p, items: p.items.filter((it) => it.trackId !== first.trackId || it.id === first.id) } });
    const refused = vi.fn();
    runKeyAction("addTransition", "", undefined, { onTransitionRefused: refused });
    expect(refused).toHaveBeenCalledWith("noCut");
  });

  it("[ / ] change the selected transition by 0.1 s (Shift 0.5 s), clamped, as one undo step", () => {
    const p = ready();
    const a = mainOrder(p)[0].id;
    useEditor.getState().addTransition(a);
    const id = useEditor.getState().selection[0];
    const dur = () => useEditor.getState().project?.transitions[0].dur;
    const steps = useEditor.getState().history.past.length;
    runKeyAction("transLonger", "");
    expect(dur()).toBe(18);
    runKeyAction("transLongerBig", "");
    expect(dur()).toBe(33);
    runKeyAction("transShorter", "");
    expect(dur()).toBe(30);
    expect(useEditor.getState().project?.transitions[0].manual).toBe(true);
    expect(useEditor.getState().history.past.length).toBe(steps + 1);
    for (let i = 0; i < 20; i++) runKeyAction("transShorterBig", "");
    expect(dur()).toBe(3);
    const max = useEditor.getState().limitsFor(id)?.max ?? 0;
    for (let i = 0; i < 20; i++) runKeyAction("transLongerBig", "");
    expect(dur()).toBe(max);
  });

  it("[ / ] change a selected edge fade; with nothing of the kind selected they do nothing", () => {
    ready();
    const before = useEditor.getState().project;
    runKeyAction("transLonger", "");
    expect(useEditor.getState().project).toBe(before);
    useEditor.getState().setEdgeFade("in", 15);
    useEditor.getState().select(["edge:in"]);
    runKeyAction("transLonger", "");
    expect(useEditor.getState().project?.fadeIn).toBe(18);
    runKeyAction("transShorterBig", "");
    expect(useEditor.getState().project?.fadeIn).toBe(3);
  });
});
