/**
 * The tracks' vertical scrollbar, drawn in the rows' 13 px right column (the gutter). The native
 * bar is hidden so the lanes keep the ruler's exact width whether it shows or not; this one only
 * appears when the tracks do not fit (more than 3).
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { cssScale } from "./geometry";

interface Box {
  top: number;
  height: number;
}

export function VScroll({ target }: { target: RefObject<HTMLDivElement | null> }) {
  const [thumb, setThumb] = useState<Box | null>(null);
  const grab = useRef<{ y: number; top: number } | null>(null);
  const rail = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = target.current;
    if (!el) return;
    const measure = () => {
      const railH = rail.current?.offsetHeight ?? 0;
      if (el.scrollHeight <= el.clientHeight + 1 || railH <= 0) {
        setThumb(null);
        return;
      }
      const height = Math.max(24, (el.clientHeight / el.scrollHeight) * railH);
      const top = (el.scrollTop / (el.scrollHeight - el.clientHeight)) * (railH - height);
      setThumb((t) => (t && t.top === top && t.height === height ? t : { top, height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    const mo = new MutationObserver(measure);
    mo.observe(el, { childList: true });
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [target]);

  const moveTo = (clientY: number) => {
    const el = target.current;
    const r = rail.current;
    const g = grab.current;
    if (!el || !r || !g || !thumb) return;
    const free = r.offsetHeight - thumb.height;
    if (free <= 0) return;
    const top = Math.min(free, Math.max(0, g.top + (clientY - g.y) / cssScale(r)));
    el.scrollTop = (top / free) * (el.scrollHeight - el.clientHeight);
  };

  return (
    <div ref={rail} className="tl-vscroll" aria-hidden="true">
      {thumb ? (
        <i
          style={{ top: thumb.top, height: thumb.height }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            grab.current = { y: e.clientY, top: thumb.top };
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) moveTo(e.clientY);
          }}
          onPointerUp={() => {
            grab.current = null;
          }}
        />
      ) : null}
    </div>
  );
}
