/**
 * Screen state and small actions of the T4 UI (docs/05 §9.1), shared by the panes, the inspector and
 * the preview: which clip tab is open, Crop mode, and the first keyed-drag toast.
 *
 * - Clip tabs: Clip · Move · Speed · Colour (a still has no Speed; a sticker shows Clip as its Style).
 * - Crop mode: the id of the picture being cropped (null = off). The preview draws the handles; texts
 *   are dimmed and cannot be pressed; Esc or Done leaves; another selection leaves too.
 * - The first change that lands on a key (the property has keyframes) shows a toast once per session:
 *   "This moves it only at 0:12 (it has keyframes)" with Undo. Package C's preview drag of a keyed
 *   text calls `noteKeyed` with setPropAt's result too.
 */
import { create } from "zustand";
import { useApp } from "../state/store";
import { fmtClock } from "./model/time";
import { pictureTarget } from "./t4ui";
import { useEditor } from "./state";

export type ClipTab = "clip" | "move" | "speed" | "colour";

interface T4Ui {
  clipTab: ClipTab;
  setClipTab: (tab: ClipTab) => void;
  /** The item in Crop mode (null = off). */
  cropId: string | null;
  openCrop: (id: string) => void;
  closeCrop: () => void;
}

export const useT4Ui = create<T4Ui>((set) => ({
  clipTab: "clip",
  setClipTab: (clipTab) => set({ clipTab }),
  cropId: null,
  openCrop: (cropId) => set({ cropId }),
  closeCrop: () => set({ cropId: null }),
}));

const info = (key: string) => useApp.getState().toastShow({ tone: "info", msg: { key } });

let keyedShown = false;

/** setPropAt's result: on the first "keyed" of the session, the toast with Undo (see the file comment). */
export function noteKeyed(result: "keyed" | "base" | null, frame?: number): void {
  if (result !== "keyed" || keyedShown) return;
  keyedShown = true;
  const s = useEditor.getState();
  const fps = s.project?.fps ?? 30;
  const at = frame ?? Math.round(s.playhead);
  useApp.getState().toastShow({
    tone: "info",
    msg: { key: "editor.key.movesOnlyAt", params: { t: fmtClock(at, fps) } },
    action: { label: { key: "editor.undo" }, run: () => useEditor.getState().undo() },
    ms: 6000,
  });
}

/** Tests: the toast shows again. */
export function resetKeyedToast(): void {
  keyedShown = false;
}

/** The picture under the action now (selected, else MEDIA 1 at the playhead). */
function target(kinds?: readonly ("media" | "still")[]) {
  const s = useEditor.getState();
  return s.project ? pictureTarget(s.project, s.selection, s.playhead, kinds) : null;
}

/** The preview's Crop tool: selects the picture and opens Crop mode on it. */
export function startCrop(): void {
  const it = target();
  if (!it) return info("editor.crop.none");
  const s = useEditor.getState();
  if (s.project?.tracks.find((t) => t.id === it.trackId)?.locked) return info("editor.locked");
  s.pause();
  s.select([it.id], "set");
  useT4Ui.getState().openCrop(it.id);
}

/** The preview's Adjust tool: selects the picture and opens its Colour tab. */
export function startAdjust(): void {
  const it = target();
  if (!it) return info("editor.adjust.none");
  useEditor.getState().select([it.id], "set");
  useT4Ui.getState().setClipTab("colour");
}

/** A Looks tile: the look (null = None) on the picture; its Colour tab opens. */
export function applyLook(look: string | null): void {
  const it = target();
  if (!it) return info("editor.look.pick");
  const s = useEditor.getState();
  s.setColor(it.id, { look });
  s.select([it.id], "set");
  useT4Ui.getState().setClipTab("colour");
}

/** The Facecam tile: a PiP copy of the clip, then Crop mode on it so the face can be picked. */
export function startFacecam(): void {
  const it = target(["media"]);
  if (!it) return info("editor.fx.facecam.none");
  const s = useEditor.getState();
  const id = s.facecamPip(it.id);
  if (!id) return info("editor.fx.facecam.noRoom");
  s.pause();
  useT4Ui.getState().openCrop(id);
  useApp.getState().toastShow({ tone: "info", msg: { key: "editor.fx.facecam.hint" } });
}

/** An Effects tile: the effect at the playhead on the FX track. */
export function addEffectTile(fx: string): void {
  const s = useEditor.getState();
  if (s.status !== "ready" || !s.project) return;
  if (s.addEffect(fx) === null) info("editor.fx.noRoom");
}

/** A Shapes tile: the sticker at the playhead. */
export function addStickerTile(shape: Parameters<ReturnType<typeof useEditor.getState>["addSticker"]>[0]): void {
  const s = useEditor.getState();
  if (s.status !== "ready" || !s.project) return;
  if (s.addSticker(shape) === null) info("editor.sticker.noRoom");
}
