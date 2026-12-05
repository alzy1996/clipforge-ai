/**
 * A name on ONE line that keeps its start and its end when it does not fit
 * ("HELLDIVERS 2_05-12…20-15-07-331.mp4"), measured against the real width and font, so a
 * date-time file name is never split across two lines. The full name shows on hover.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { middleEllipsis } from "../i18n/format";
import { cx } from "./ui";

let canvas: HTMLCanvasElement | null = null;

function fitText(text: string, width: number, font: string): string {
  canvas ??= document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx || width <= 0) return text;
  ctx.font = font;
  // A shrink-wrapped parent (a toast) is exactly as wide as the name; clientWidth rounds, so allow 1 px.
  if (ctx.measureText(text).width <= width + 1) return text;
  const room = width - 1; // canvas and layout round differently
  let lo = 4;
  let hi = text.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(middleEllipsis(text, mid)).width <= room) lo = mid;
    else hi = mid - 1;
  }
  return middleEllipsis(text, lo);
}

export function MiddleText({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let alive = true;
    const fit = () => {
      if (!alive) return;
      const cs = getComputedStyle(el);
      setShown(fitText(text, el.clientWidth, cs.font));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    void document.fonts?.ready.then(fit); // the UI font may arrive after the first measure
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [text]);

  return (
    <span ref={ref} className={cx("block truncate-1", className)} title={text}>
      {/* Zero-height copy of the whole name: a shrink-to-fit parent (a toast) sizes to the full
          name, not to the cut one, so fitting never feeds back into a smaller width. */}
      <span aria-hidden="true" className="block h-0 overflow-hidden">
        {text}
      </span>
      <bdi>{shown}</bdi>
    </span>
  );
}
