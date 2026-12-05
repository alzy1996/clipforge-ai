import { afterEach, describe, expect, it, vi } from "vitest";
import { dialogOpen, ignoreKey, keyAction, runKeyAction, type KeyAction, type KeyLike, type TargetLike } from "./keys";
import { projectFrames } from "./model/ops";
import { vod1Project } from "./model/testkit";
import { useEditor } from "./state";

function press(code: string, mods: Partial<Omit<KeyLike, "code">> = {}): KeyLike {
  return { code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods };
}

/** A target that "matches" the selectors whose text contains one of `matches`. */
function target(matches: string[], isContentEditable = false): TargetLike {
  return {
    isContentEditable,
    closest: (selector: string) => (matches.some((m) => selector.split(",").some((s) => s.trim() === m)) ? {} : null),
  };
}

describe("keyAction (docs/05 §7.5)", () => {
  const plain: [string, KeyAction][] = [
    ["Space", "playPause"],
    ["ArrowLeft", "frameBack"],
    ["ArrowRight", "frameFwd"],
    ["Home", "home"],
    ["End", "end"],
    ["ArrowUp", "prevCut"],
    ["ArrowDown", "nextCut"],
    ["KeyS", "split"],
    ["Delete", "delete"],
    ["Backspace", "delete"],
    ["Escape", "escape"],
    ["KeyN", "snap"],
    ["Equal", "zoomIn"],
    ["NumpadAdd", "zoomIn"],
    ["Minus", "zoomOut"],
    ["NumpadSubtract", "zoomOut"],
    ["KeyT", "addText"],
  ];
  it.each(plain)("%s alone is %s", (code, action) => {
    expect(keyAction(press(code))).toBe(action);
  });

  const shifted: [string, KeyAction][] = [
    ["ArrowLeft", "secondBack"],
    ["ArrowRight", "secondFwd"],
    ["Delete", "deleteCloseGap"],
    ["Backspace", "deleteCloseGap"],
    ["KeyZ", "fit"],
    ["Equal", "zoomIn"],
    ["Minus", "zoomOut"],
  ];
  it.each(shifted)("Shift+%s is %s", (code, action) => {
    expect(keyAction(press(code, { shiftKey: true }))).toBe(action);
  });

  const withMod: [string, boolean, KeyAction][] = [
    ["KeyZ", false, "undo"],
    ["KeyZ", true, "redo"],
    ["KeyY", false, "redo"],
    ["KeyC", false, "copy"],
    ["KeyX", false, "cut"],
    ["KeyV", false, "paste"],
    ["KeyD", false, "duplicate"],
    ["KeyA", false, "selectAll"],
    ["KeyB", false, "split"],
  ];
  it.each(withMod)("Ctrl or Meta + %s (Shift %s) is %s", (code, shiftKey, action) => {
    expect(keyAction(press(code, { ctrlKey: true, shiftKey }))).toBe(action);
    expect(keyAction(press(code, { metaKey: true, shiftKey }))).toBe(action);
  });

  it("reads key positions, so the Arabic layout gives the same action", () => {
    // On an Arabic keyboard KeyS types "س" but the code stays KeyS.
    expect(keyAction(press("KeyS"))).toBe("split");
    expect(keyAction(press("KeyZ", { ctrlKey: true }))).toBe("undo");
  });

  it("leaves other keys and combinations to the browser", () => {
    expect(keyAction(press("KeyQ"))).toBeNull();
    expect(keyAction(press("KeyZ"))).toBeNull(); // plain Z does nothing; Shift+Z is fit
    expect(keyAction(press("KeyS", { ctrlKey: true }))).toBeNull();
    expect(keyAction(press("KeyR", { ctrlKey: true }))).toBeNull();
    expect(keyAction(press("Space", { shiftKey: true }))).toBeNull();
    expect(keyAction(press("KeyY", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(keyAction(press("Tab"))).toBeNull();
    expect(keyAction(press("Enter"))).toBeNull();
  });

  it("number-pad keys with Num Lock off act as the keys they stand for (LOGIC-12)", () => {
    expect(keyAction(press("NumpadDecimal", { key: "Delete" }))).toBe("delete");
    expect(keyAction(press("Numpad4", { key: "ArrowLeft" }))).toBe("frameBack");
    expect(keyAction(press("Numpad6", { key: "ArrowRight", shiftKey: true }))).toBe(keyAction(press("ArrowRight", { shiftKey: true })));
    expect(keyAction(press("Numpad8", { key: "ArrowUp" }))).toBe("prevCut");
    expect(keyAction(press("Numpad2", { key: "ArrowDown" }))).toBe("nextCut");
    expect(keyAction(press("Numpad7", { key: "Home" }))).toBe("home");
    expect(keyAction(press("Numpad1", { key: "End" }))).toBe("end");
    // With Num Lock on they type digits: no shortcut.
    expect(keyAction(press("Numpad4", { key: "4" }))).toBeNull();
    expect(keyAction(press("NumpadDecimal", { key: "." }))).toBeNull();
    // The number-pad keys that are shortcuts of their own stay so.
    expect(keyAction(press("NumpadAdd", { key: "+" }))).toBe("zoomIn");
    expect(keyAction(press("NumpadSubtract", { key: "-" }))).toBe("zoomOut");
  });

  it("never handles Alt combinations", () => {
    expect(keyAction(press("KeyS", { altKey: true }))).toBeNull();
    expect(keyAction(press("KeyZ", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(keyAction(press("ArrowLeft", { altKey: true }))).toBeNull();
  });
});

describe("ignoreKey", () => {
  it("handles keys on the page and on the timeline", () => {
    expect(ignoreKey(null, "KeyS", false)).toBe(false);
    expect(ignoreKey(target([]), "Space", false)).toBe(false);
  });

  it("ignores every key while typing in a field or a contenteditable", () => {
    for (const sel of ["input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])"]) {
      expect(ignoreKey(target([sel]), "KeyS", false), sel).toBe(true);
      expect(ignoreKey(target([sel]), "Delete", false), sel).toBe(true);
    }
    expect(ignoreKey(target([], true), "KeyT", false)).toBe(true);
  });

  it("ignores keys inside an open menu and while a dialog is open", () => {
    expect(ignoreKey(target(["[role='menu']"]), "Escape", false)).toBe(true);
    expect(ignoreKey(target([]), "KeyZ", true)).toBe(true);
    expect(ignoreKey(null, "Space", true)).toBe(true);
  });

  it("leaves Space and Enter to a focused button, but other keys still work there", () => {
    const button = target(["button"]);
    expect(ignoreKey(button, "Space", false)).toBe(true);
    expect(ignoreKey(button, "Enter", false)).toBe(true);
    expect(ignoreKey(button, "KeyS", false)).toBe(false);
    expect(ignoreKey(target(["[role='button']:not([data-item])"]), "Space", false)).toBe(true);
    // A focused timeline block (role=button with data-item) leaves Space to play / pause.
    expect(ignoreKey(target([]), "Space", false)).toBe(false);
    expect(ignoreKey(target(["[role='tab']"]), "Space", false)).toBe(true);
  });
});

describe("dialogOpen", () => {
  it("looks for a dialog or an alert dialog", () => {
    const seen: string[] = [];
    const none = { querySelector: (s: string) => (seen.push(s), null) };
    expect(dialogOpen(none)).toBe(false);
    expect(seen[0]).toContain("[role='dialog']");
    expect(seen[0]).toContain("[role='alertdialog']");
    expect(dialogOpen({ querySelector: () => ({}) as Element })).toBe(true);
  });
});

describe("runKeyAction split (LOGIC-3)", () => {
  afterEach(() => {
    useEditor.getState().dispose();
  });

  function ready() {
    const { project, ctx, clips } = vod1Project();
    useEditor.setState({ status: "ready", project, ctx, clips, jobId: project.jobId, playhead: 0, selection: [] });
    return project;
  }

  it("says when nothing splits (the playhead at the end) instead of doing nothing", () => {
    const p = ready();
    const onNoSplit = vi.fn();
    useEditor.getState().setPlayhead(projectFrames(p));
    runKeyAction("split", "", onNoSplit);
    expect(onNoSplit).toHaveBeenCalledTimes(1);
    expect(useEditor.getState().project).toBe(p);
  });

  it("splits under the playhead without the message", () => {
    const p = ready();
    const onNoSplit = vi.fn();
    useEditor.getState().setPlayhead(p.items[0].start + 100);
    runKeyAction("split", "", onNoSplit);
    expect(onNoSplit).not.toHaveBeenCalled();
    expect(useEditor.getState().project?.items).toHaveLength(p.items.length + 1);
  });
});
