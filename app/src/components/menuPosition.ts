/**
 * Where a "…" menu opens (components/Menu.tsx): under its button, aligned to the button's inline end
 * (left in Arabic), or above it when there is no room below; always at least 8 px inside the window.
 *
 * `getBoundingClientRect` and the window size are in screen pixels, while the menu's fixed position
 * is in CSS pixels. The two differ only when the page is CSS-zoomed: the browser demo scales the
 * 1280-px window down to fit a smaller screen. `zoom` = screen pixels per CSS pixel, measured on the
 * button itself (its rect width ÷ its layout width), so it is 1 in the app and nothing changes there.
 */
import type { CSSProperties } from "react";

export interface MenuPlacementInput {
  /** The button's rect in screen pixels (getBoundingClientRect). */
  rect: { top: number; bottom: number; left: number; right: number; width: number };
  /** The button's layout width in CSS pixels (offsetWidth); 0 when it is not laid out. */
  layoutWidth: number;
  /** The window's inner size in screen pixels. */
  view: { width: number; height: number };
  /** The menu's height in CSS pixels (offsetHeight). */
  menuHeight: number;
  rtl: boolean;
}

/** Gap between the button and the menu, and the menu's minimum distance from the window's edge (CSS px). */
export const MENU_GAP = 4;
export const MENU_EDGE = 8;

export function menuPosition({ rect, layoutWidth, view, menuHeight, rtl }: MenuPlacementInput): CSSProperties {
  const zoom = layoutWidth > 0 && rect.width > 0 ? rect.width / layoutWidth : 1;
  const [top, bottom, left, right] = [rect.top, rect.bottom, rect.left, rect.right].map((v) => v / zoom);
  const [vw, vh] = [view.width / zoom, view.height / zoom];
  const below = bottom + MENU_GAP + menuHeight <= vh - MENU_EDGE;
  return {
    top: below ? bottom + MENU_GAP : undefined,
    bottom: below ? undefined : vh - top + MENU_GAP,
    left: rtl ? Math.max(MENU_EDGE, left) : undefined,
    right: rtl ? undefined : Math.max(MENU_EDGE, vw - right),
  };
}
