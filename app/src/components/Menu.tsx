/**
 * A "…" button with a short menu (Home rows: Remove from list). It keeps rare and destructive
 * actions away from a row's main button (Sam's rule). Items are 44 px tall. The menu opens under
 * the button, aligned to its inline end (left in Arabic), or above it when there is no room below.
 * Escape, a click outside, Tab, a scroll or a resize closes it; focus moves into the menu and back.
 */
import type { LucideIcon } from "lucide-react";
import { Ellipsis } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Icon, IconButton, cx } from "./ui";

export interface MenuItem {
  label: string;
  icon?: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export function MenuButton({ label, items, disabled }: { label: string; items: MenuItem[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties>({});
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };

  // Place the menu next to the button, inside the window.
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const rtl = getComputedStyle(btn.current).direction === "rtl";
    const h = menu.current?.offsetHeight ?? 0;
    const below = r.bottom + 4 + h <= window.innerHeight - 8;
    setPos({
      top: below ? r.bottom + 4 : undefined,
      bottom: below ? undefined : window.innerHeight - r.top + 4,
      left: rtl ? Math.max(8, r.left) : undefined,
      right: rtl ? undefined : Math.max(8, window.innerWidth - r.right),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close(false);
    };
    const onAway = () => close(false);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("resize", onAway);
    window.addEventListener("scroll", onAway, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("resize", onAway);
      window.removeEventListener("scroll", onAway, true);
    };
  }, [open]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") {
      close(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
      all[next]?.focus();
    }
  };

  return (
    <>
      <IconButton
        ref={btn}
        icon={Ellipsis}
        label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      />
      {open ? (
        <div ref={menu} role="menu" aria-label={label} className="menu" style={pos} onKeyDown={onKey}>
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={cx("menu-item", it.danger && "menu-item-danger")}
              disabled={it.disabled}
              onClick={() => {
                close(false);
                it.onSelect();
              }}
            >
              {it.icon ? <Icon as={it.icon} size={18} /> : null}
              <span>{it.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
