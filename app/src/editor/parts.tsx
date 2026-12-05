/**
 * Small pieces the editor's panels share (docs/05 §7.5): the T1 icon and tool button, the
 * "comes in Tn" info toast, a menu that opens under a button (timeline/ContextMenu.tsx), adding a
 * library clip, and the "Start over" confirm.
 */
import type { LucideIcon } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import { noMouseFocus } from "../components/ui";
import { useApp } from "../state/store";
import { mainTrack } from "./model/ops";
import { addSoundAt } from "./panels";
import { useEditor } from "./state";
import { ContextMenu, type MenuAnchor, type MenuEntry } from "./timeline/ContextMenu";
import { cssScale } from "./timeline/geometry";

/** A Lucide icon in the editor's thin stroke. */
export function I({ as: C, size = 18 }: { as: LucideIcon; size?: number }) {
  return <C size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" />;
}

/**
 * The T1 square tool button (top bar, play pill, preview tools). A mouse press leaves focus where
 * it was, so Space keeps playing. `soon` marks a tool that comes in a later phase: it stays
 * clickable (it says so in a toast) but is announced as unavailable. `onClick` gets the button
 * (a menu opens under it).
 */
export function Tool({
  icon,
  label,
  size,
  onClick,
  disabled,
  soon,
  pressed,
  popup,
  title,
}: {
  icon: LucideIcon;
  label: string;
  size?: number;
  onClick?: (button: HTMLButtonElement) => void;
  disabled?: boolean;
  soon?: boolean;
  pressed?: boolean;
  popup?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      className="ed-tool"
      aria-label={label}
      title={title ?? label}
      onClick={onClick ? (e) => onClick(e.currentTarget) : undefined}
      disabled={disabled}
      aria-disabled={soon || undefined}
      aria-pressed={pressed}
      aria-haspopup={popup ? "menu" : undefined}
      {...noMouseFocus}
    >
      <I as={icon} size={size} />
    </button>
  );
}

/** An info toast for a tool that comes in a later phase (the key's text names the phase). */
export function soonToast(key: string): void {
  useApp.getState().toastShow({ tone: "info", msg: { key } });
}

/**
 * A clip from the media panel (its "+" or a drop on the preview): "media" puts its video at the end
 * of MEDIA 1, "audio" its game sound on AUDIO 1 at the playhead. The new item is selected.
 */
export function addFromLibrary(clipId: string, as: "media" | "audio"): void {
  const s = useEditor.getState();
  if (s.status !== "ready" || !s.project) return;
  if (as === "media") {
    const main = mainTrack(s.project);
    // MEDIA 1 locked: say why nothing happened instead of doing nothing.
    if (!main || main.locked || s.insertClip(clipId, main.id, "end") === null) {
      useApp.getState().toastShow({ tone: "info", msg: { key: "editor.media.locked" } });
    }
    return;
  }
  const r = addSoundAt(s.project, s.ctx, clipId, s.playhead);
  if (r.id !== null) s.apply(() => r.project, { select: [r.id] });
}

/** "Start over" (the project menu, the inspector's menu): asks first; the rebuild is one undo step. */
export function askStartOver(): void {
  useApp.getState().ask({
    title: { key: "editor.startOver.title" },
    body: { key: "editor.startOver.body" },
    confirmLabel: { key: "editor.startOver" },
    danger: true,
    onConfirm: () => useEditor.getState().startOver(),
  });
}

interface OpenMenu {
  anchor: MenuAnchor;
  label: string;
  items: MenuEntry[];
  back: HTMLElement | null;
  /** The full-screen element when the menu opened (a menu on the page body would be hidden). */
  container: Element | null;
}

/**
 * A menu under a button: `open(button, label, items)` shows it, `node` renders it. It opens at the
 * button's inline start (its right edge in Arabic) and goes back to the button on Escape. In full
 * screen it is drawn inside the full-screen element so it can be seen.
 */
export function useMenu(): { open: (el: HTMLElement, label: string, items: MenuEntry[]) => void; node: ReactNode } {
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const open = useCallback((el: HTMLElement, label: string, items: MenuEntry[]) => {
    const r = el.getBoundingClientRect();
    const sc = cssScale(el);
    const rtl = getComputedStyle(document.documentElement).direction === "rtl";
    setMenu({
      anchor: { x: (rtl ? r.right : r.left) / sc, y: r.bottom / sc + 4, above: r.top / sc },
      label,
      items,
      back: el,
      container: document.fullscreenElement,
    });
  }, []);
  const close = useCallback((refocus: boolean) => {
    setMenu((m) => {
      if (refocus) m?.back?.focus();
      return null;
    });
  }, []);
  const node = menu ? (
    <ContextMenu anchor={menu.anchor} label={menu.label} items={menu.items} onClose={close} container={menu.container} />
  ) : null;
  return { open, node };
}
