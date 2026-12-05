/**
 * A small menu at a point: the timeline's right-click menus and its tool menus (add track, trim).
 * Same look and keys as components/Menu.tsx: 44 px items, Escape / a click outside / Tab / a scroll
 * or resize closes it, ↑ ↓ move between items, focus goes in and back. It opens below the point, or
 * above it when there is no room, always inside the window, and follows the page direction. It is
 * drawn into `container` (default: the page body; the full-screen preview passes itself).
 */
import type { LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Icon, cx } from "../../components/ui";

export interface MenuEntry {
  label: string;
  /** React key when two entries can share a label (two scans of one recording); default: the label. */
  id?: string;
  /** "ltr" or "auto" for names and numbers that must keep their order in Arabic ("16 : 9", file names). */
  dir?: "ltr" | "auto";
  icon?: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** Where a menu opens: a point in CSS px (x, y), and the y to open upward from when there is no room. */
export interface MenuAnchor {
  x: number;
  y: number;
  /** The top of the thing the menu belongs to (a button); defaults to y. */
  above?: number;
}

/** Distance kept from the window's edges (CSS px). */
const EDGE = 8;

export function ContextMenu({
  anchor,
  items,
  label,
  onClose,
  container,
}: {
  anchor: MenuAnchor;
  items: MenuEntry[];
  label: string;
  onClose: (refocus: boolean) => void;
  container?: Element | null;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ left: anchor.x, top: anchor.y, visibility: "hidden" });

  useLayoutEffect(() => {
    const el = menu.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const rtl = getComputedStyle(document.documentElement).direction === "rtl";
    const left = rtl ? anchor.x - w : anchor.x;
    const below = anchor.y + h <= vh - EDGE;
    const top = below ? anchor.y : (anchor.above ?? anchor.y) - h - 4;
    setPos({
      left: Math.min(Math.max(EDGE, left), vw - w - EDGE),
      top: Math.min(Math.max(EDGE, top), vh - h - EDGE),
    });
  }, [anchor]);

  // Focus goes in once the menu is placed: a hidden element cannot take it.
  const placed = pos.visibility !== "hidden";
  useEffect(() => {
    if (placed) menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [placed]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node)) onClose(false);
    };
    const onAway = () => onClose(false);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("resize", onAway);
    window.addEventListener("scroll", onAway, true);
    window.addEventListener("blur", onAway);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("resize", onAway);
      window.removeEventListener("scroll", onAway, true);
      window.removeEventListener("blur", onAway);
    };
  }, [onClose]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "Tab") {
      onClose(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      if (!all.length) return;
      const next = e.key === "ArrowDown" ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
      all[next]?.focus();
    }
  };

  return createPortal(
    <div ref={menu} role="menu" aria-label={label} className="menu tl-menu" style={pos} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it) => (
        <button
          key={it.id ?? it.label}
          type="button"
          role="menuitem"
          className={cx("menu-item", it.danger && "menu-item-danger")}
          disabled={it.disabled}
          onClick={(e) => {
            // Chosen from the keyboard (a click with no pointer: detail 0), focus goes back to the
            // menu's button instead of the page (R3-4).
            onClose(e.detail === 0);
            it.onSelect();
          }}
        >
          {it.icon ? <Icon as={it.icon} size={18} /> : null}
          <span dir={it.dir}>{it.label}</span>
        </button>
      ))}
    </div>,
    container ?? document.body,
  );
}
