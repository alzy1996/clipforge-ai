/**
 * Editor keyboard shortcuts (docs/05 §7.5). Keys are read by position (KeyboardEvent.code: KeyS,
 * KeyZ …), so the Arabic layout works the same. Ctrl and Meta both count. Nothing happens while
 * typing in a field, inside a menu, or while a dialog is open; only handled keys are prevented.
 */
import { useEffect, useRef } from "react";
import { useT } from "../i18n/useT";
import { secFrames } from "./model/catalog";
import { projectFrames } from "./model/ops";
import { DEFAULT_FPS, srcRate } from "./model/time";
import { cutNear, entityById } from "./model/transitions";
import { COALESCE, useEditor, ZOOM_STEP, type AddTransitionOutcome } from "./state";

/** What a shortcut does. */
export type KeyAction =
  | "playPause"
  | "frameBack"
  | "frameFwd"
  | "secondBack"
  | "secondFwd"
  | "home"
  | "end"
  | "prevCut"
  | "nextCut"
  | "split"
  | "delete"
  | "deleteCloseGap"
  | "undo"
  | "redo"
  | "copy"
  | "cut"
  | "paste"
  | "duplicate"
  | "selectAll"
  | "escape"
  | "snap"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "addText"
  | "addTransition"
  | "transShorter"
  | "transLonger"
  | "transShorterBig"
  | "transLongerBig"
  | "keyframe";

/** `[` / `]` change the selected transition's length by this much (s); with Shift by TRANS_STEP_BIG_S. */
export const TRANS_STEP_S = 0.1;
export const TRANS_STEP_BIG_S = 0.5;

/** The parts of a KeyboardEvent the mapping reads. */
export interface KeyLike {
  code: string;
  /** The key's meaning; read only for the number pad with Num Lock off (its keys then mean Delete, arrows, Home, End). */
  key?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** With Ctrl / Meta held (Shift as given). */
const MOD_KEYS: Record<string, [plain: KeyAction | null, shift: KeyAction | null]> = {
  KeyZ: ["undo", "redo"],
  KeyY: ["redo", null],
  KeyC: ["copy", null],
  KeyX: ["cut", null],
  KeyV: ["paste", null],
  KeyD: ["duplicate", null],
  KeyA: ["selectAll", null],
  KeyB: ["split", null],
};

/** Without Ctrl / Meta (Shift as given). */
const KEYS: Record<string, [plain: KeyAction | null, shift: KeyAction | null]> = {
  Space: ["playPause", null],
  ArrowLeft: ["frameBack", "secondBack"],
  ArrowRight: ["frameFwd", "secondFwd"],
  Home: ["home", null],
  End: ["end", null],
  ArrowUp: ["prevCut", null],
  ArrowDown: ["nextCut", null],
  KeyS: ["split", null],
  Delete: ["delete", "deleteCloseGap"],
  Backspace: ["delete", "deleteCloseGap"],
  Escape: ["escape", null],
  KeyN: ["snap", null],
  Equal: ["zoomIn", "zoomIn"],
  NumpadAdd: ["zoomIn", "zoomIn"],
  Minus: ["zoomOut", "zoomOut"],
  NumpadSubtract: ["zoomOut", "zoomOut"],
  KeyZ: [null, "fit"],
  KeyT: ["addText", null],
  KeyX: ["addTransition", null],
  BracketLeft: ["transShorter", "transShorterBig"],
  BracketRight: ["transLonger", "transLongerBig"],
  KeyK: ["keyframe", null],
};

/** What a number-pad key means with Num Lock off, read from KeyboardEvent.key (layout-free names). */
const NUMPAD_MEANINGS = new Set(["Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

/**
 * The shortcut for a key press, or null (Alt never is one; unknown Ctrl combinations stay the browser's).
 * A number-pad key with Num Lock off acts as the key it stands for (Numpad . = Delete, Numpad 4 = ←).
 */
export function keyAction(e: KeyLike): KeyAction | null {
  if (e.altKey) return null;
  const code = e.code.startsWith("Numpad") && e.key !== undefined && NUMPAD_MEANINGS.has(e.key) ? e.key : e.code;
  const row = (e.ctrlKey || e.metaKey ? MOD_KEYS : KEYS)[code];
  if (!row) return null;
  return (e.shiftKey ? row[1] : row[0]) ?? null;
}

/** The parts of an event target the ignore rules read (an Element in the app). */
export interface TargetLike {
  closest(selector: string): unknown;
  isContentEditable?: boolean;
}

/** Fields and menus that keep their keys. */
const TYPING = "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='menu']";
/** Controls that use Space themselves (a button presses, a tab switches); a timeline block does not. */
const OWN_SPACE = "button, a[href], [role='button']:not([data-item]), [role='tab'], [role='menuitem'], [role='checkbox'], [role='switch']";

/**
 * Whether a key press belongs to something else: typing in a field, a menu, an open dialog, or
 * Space / Enter on a focused control.
 */
export function ignoreKey(target: TargetLike | null, code: string, dialogOpen: boolean): boolean {
  if (dialogOpen) return true;
  if (!target) return false;
  if (target.isContentEditable || target.closest(TYPING)) return true;
  return (code === "Space" || code === "Enter" || code === "NumpadEnter") && !!target.closest(OWN_SPACE);
}

/** Whether a dialog is open (the confirm, the job sheet, any role=dialog). */
export function dialogOpen(doc: Pick<Document, "querySelector">): boolean {
  return doc.querySelector("[role='dialog'], [role='alertdialog']") !== null;
}

/** What the screen does after X (docs/05 §8.7: play the window once, or a toast saying why not). */
export interface TransitionKeyHooks {
  /** X added or swapped a transition (it is selected); `clamped` when it had to be shorter than the default. */
  onTransitionAdded?: (id: string, clamped?: { want: number; got: number }) => void;
  /** X could not add one ("noCut" also when MEDIA 1 has no cut at all). */
  onTransitionRefused?: (why: Exclude<AddTransitionOutcome, { id: string }>["why"], fits?: number) => void;
}

/**
 * The selected transition or set edge fade `[` / `]` act on (the newest selected one), or null.
 */
export function bracketTarget(): string | null {
  const s = useEditor.getState();
  const p = s.project;
  if (!p) return null;
  for (let i = s.selection.length - 1; i >= 0; i--) {
    const e = entityById(p, s.selection[i]);
    if (e && e.type !== "item") return s.selection[i];
  }
  return null;
}

/** `[` / `]`: the selected transition or edge fade gets longer / shorter by `stepS` (clamped to its limits). */
function nudgeTransition(sign: -1 | 1, stepS: number): void {
  const s = useEditor.getState();
  const p = s.project;
  const id = bracketTarget();
  if (!p || !id) return;
  const step = Math.max(1, secFrames(stepS, srcRate(p)));
  const e = entityById(p, id);
  if (!e || e.type === "item") return;
  if (e.type === "edge") {
    s.setEdgeFade(e.side, e.frames + sign * step, COALESCE.fade(e.side));
    return;
  }
  const lim = s.limitsFor(id);
  if (!lim || lim.max < lim.min) return;
  const next = Math.min(lim.max, Math.max(lim.min, e.transition.dur + sign * step));
  if (next !== e.transition.dur) s.setTransitionDur(id, next, COALESCE.transDur(id));
}

/** X: the last-used transition at the cut nearest the playhead (any distance); it becomes the selection. */
function addTransitionAtPlayhead(hooks: TransitionKeyHooks): void {
  const s = useEditor.getState();
  const p = s.project;
  if (!p) return;
  const cut = cutNear(p, Math.round(s.playhead));
  if (!cut) {
    hooks.onTransitionRefused?.("noCut");
    return;
  }
  const r = s.addTransition(cut.a);
  if ("id" in r) hooks.onTransitionAdded?.(r.id, r.clamped);
  else hooks.onTransitionRefused?.(r.why, r.fits);
}

/**
 * Runs a shortcut on the editor store. `newText` is the words of a new text item (T); `onNoSplit`
 * runs when S / Ctrl+B finds nothing to split (the screen says why instead of doing nothing);
 * `hooks` hear what X did.
 */
export function runKeyAction(action: KeyAction, newText: string, onNoSplit?: () => void, hooks: TransitionKeyHooks = {}): void {
  const s = useEditor.getState();
  const p = s.project;
  const fps = p?.fps ?? DEFAULT_FPS;
  const at = Math.round(s.playhead);
  switch (action) {
    case "playPause":
      return s.toggle();
    case "frameBack":
      return s.setPlayhead(at - 1);
    case "frameFwd":
      return s.setPlayhead(at + 1);
    case "secondBack":
      return s.setPlayhead(at - fps);
    case "secondFwd":
      return s.setPlayhead(at + fps);
    case "home":
      return s.setPlayhead(0);
    case "end":
      return s.setPlayhead(p ? projectFrames(p) : 0);
    case "prevCut":
      return s.seekCut(-1);
    case "nextCut":
      return s.seekCut(1);
    case "split":
      if (!s.splitAtPlayhead()) onNoSplit?.();
      return;
    case "delete":
      return s.deleteSelection(false);
    case "deleteCloseGap":
      return s.deleteSelection(true);
    case "undo":
      return s.undo();
    case "redo":
      return s.redo();
    case "copy":
      return s.copy();
    case "cut":
      return s.cut();
    case "paste":
      return s.paste();
    case "duplicate":
      return s.duplicate();
    case "selectAll":
      return s.selectAll();
    case "escape":
      return s.clearSelection();
    case "snap":
      return s.toggleSnap();
    case "zoomIn":
      return s.setZoom(s.zoom * ZOOM_STEP);
    case "zoomOut":
      return s.setZoom(s.zoom / ZOOM_STEP);
    case "fit":
      return s.fit();
    case "addText":
      return s.addTextAtPlayhead(newText);
    case "addTransition":
      return addTransitionAtPlayhead(hooks);
    case "transShorter":
      return nudgeTransition(-1, TRANS_STEP_S);
    case "transLonger":
      return nudgeTransition(1, TRANS_STEP_S);
    case "transShorterBig":
      return nudgeTransition(-1, TRANS_STEP_BIG_S);
    case "transLongerBig":
      return nudgeTransition(1, TRANS_STEP_BIG_S);
    case "keyframe":
      // K (docs/05 §9.1): key the selected item's properties at the playhead (again: remove those keys).
      s.toggleKeys();
      return;
  }
}

/** Options of useEditorKeys. */
export interface EditorKeysOptions {
  /** S / Ctrl+B found nothing to split (e.g. show an info toast). */
  onNoSplit?: () => void;
  /** The shortcuts do nothing (the engine is down and the editor is greyed out). */
  off?: boolean;
  /** X added a transition (play its window once). */
  onTransitionAdded?: TransitionKeyHooks["onTransitionAdded"];
  /** X could not add one (a toast that says why and what fits). */
  onTransitionRefused?: TransitionKeyHooks["onTransitionRefused"];
}

/** One window keydown listener for the editor's shortcuts while the editor is mounted. */
export function useEditorKeys(opts: EditorKeysOptions = {}): void {
  const { t } = useT();
  const newText = t("editor.text.new");
  const noSplit = useRef(opts.onNoSplit);
  noSplit.current = opts.onNoSplit;
  const off = useRef(!!opts.off);
  off.current = !!opts.off;
  const hooks = useRef<TransitionKeyHooks>({});
  hooks.current = { onTransitionAdded: opts.onTransitionAdded, onTransitionRefused: opts.onTransitionRefused };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || off.current) return;
      if (ignoreKey(e.target instanceof Element ? (e.target as HTMLElement) : null, e.code, dialogOpen(document))) return;
      const action = keyAction(e);
      if (!action || useEditor.getState().status !== "ready") return;
      e.preventDefault();
      runKeyAction(action, newText, () => noSplit.current?.(), {
        onTransitionAdded: (id, clamped) => hooks.current.onTransitionAdded?.(id, clamped),
        onTransitionRefused: (why, fits) => hooks.current.onTransitionRefused?.(why, fits),
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newText]);
}
