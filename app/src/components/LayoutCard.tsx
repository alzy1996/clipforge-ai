/**
 * 9:16 layout radio cards with small diagrams (docs/03 S2): A centre crop, C full frame + blur.
 * The diagram sits beside the words, so the job sheet stays short at 1280×720.
 */
import type { Layout916 } from "../engine/types";
import { useT } from "../i18n/useT";

function Diagram({ layout }: { layout: Layout916 }) {
  // A phone outline (drawn on a 36×58 grid, shown at 26×42); the game picture is the purple area.
  if (layout === "A") {
    return (
      <svg width="26" height="42" viewBox="0 0 36 58" aria-hidden="true" className="flex-none">
        <rect x="1" y="1" width="34" height="56" rx="5" fill="var(--raised)" stroke="var(--line-input)" strokeWidth="1.5" />
        <rect x="4" y="4" width="28" height="50" rx="2.5" fill="var(--video)" opacity="0.85" />
        <path d="M11 40l5-7 4 5 3-3 5 5z" fill="var(--video-edge)" />
      </svg>
    );
  }
  return (
    <svg width="26" height="42" viewBox="0 0 36 58" aria-hidden="true" className="flex-none">
      <rect x="1" y="1" width="34" height="56" rx="5" fill="var(--raised)" stroke="var(--line-input)" strokeWidth="1.5" />
      <rect x="4" y="4" width="28" height="50" rx="2.5" fill="var(--video)" opacity="0.3" />
      <rect x="4" y="21" width="28" height="16" rx="1.5" fill="var(--video)" opacity="0.95" />
      <path d="M10 34l4-5 3 3 2-2 4 4z" fill="var(--video-edge)" />
    </svg>
  );
}

export function LayoutCards({ value, onChange }: { value: Layout916; onChange: (v: Layout916) => void }) {
  const { t } = useT();
  return (
    <div role="radiogroup" aria-label={t("sheet.layout")} className="grid grid-cols-2 gap-2">
      {(["A", "C"] as const).map((l) => (
        <button
          key={l}
          type="button"
          role="radio"
          aria-checked={value === l}
          className="laycard"
          onClick={() => onChange(l)}
          onKeyDown={(e) => {
            if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
              e.preventDefault();
              onChange(l === "A" ? "C" : "A");
              const sib = (e.currentTarget.parentElement?.querySelector(`[aria-checked="false"]`) as HTMLElement | null) ?? null;
              sib?.focus();
            }
          }}
          tabIndex={value === l ? 0 : -1}
        >
          <Diagram layout={l} />
          <span className="grid min-w-0 gap-0.5">
            <span className="font-semibold">{t(`layout.${l}`)}</span>
            <span className="t-meta text-text-2">{t(`layout.${l}.hint`)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
