/**
 * A clip card (docs/03 S4): 16:9 thumbnail with a keep tick and the length, kind + rank, start time
 * in the recording, and one line saying what happened. Selected = 2-px orange border.
 */
import { Check, Circle, Diamond, Flag, Film, Undo2 } from "lucide-react";
import { memo } from "react";
import { Button, Icon, cx, noMouseFocus } from "../components/ui";
import { engine } from "../engine";
import type { ClipRow } from "../engine/types";
import { fmtClock, fmtLength } from "../i18n/format";
import { useT } from "../i18n/useT";
import { clipIn, clipLength, cueParts, isKept } from "./why";

export const KIND_ICON = { skill: Diamond, funny: Circle, mark: Flag } as const;
export const KIND_CLASS = { skill: "k-skill", funny: "k-funny", mark: "text-text-2" } as const;

export const ClipCard = memo(function ClipCard({
  clip,
  selected,
  onSelect,
  onKeep,
  onRestore,
}: {
  clip: ClipRow;
  selected: boolean;
  onSelect: (id: string) => void;
  onKeep: (c: ClipRow) => void;
  onRestore: (c: ClipRow) => void;
}) {
  const { t, tx } = useT();
  const kept = isKept(clip);
  const deleted = clip.status === "deleted";
  const cue = cueParts(clip);
  const thumb = clip.thumb_path ? engine().transport.mediaUrl(clip.thumb_path) : null;

  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      data-clip={clip.id}
      className={cx("card", deleted && "card-del")}
      onClick={() => onSelect(clip.id)}
      onFocus={() => !selected && onSelect(clip.id)}
    >
      <div className="thumb">
        {thumb ? (
          <img src={thumb} alt="" loading="lazy" draggable={false} />
        ) : (
          <div className="grid h-full place-items-center text-text-3">
            <Icon as={Film} size={24} />
          </div>
        )}
        {!deleted ? (
          <button
            type="button"
            className="keep"
            {...noMouseFocus}
            aria-pressed={kept}
            aria-label={kept ? t("action.kept") : t("action.keep")}
            title={kept ? t("action.kept") : t("action.keep")}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              onKeep(clip);
            }}
          >
            <span>
              <Icon as={Check} size={14} />
            </span>
          </button>
        ) : null}
        {deleted ? (
          <div className="absolute end-1 top-1">
            <Button
              className="px-3"
              icon={Undo2}
              tabIndex={-1}
              {...noMouseFocus}
              onClick={(e) => {
                e.stopPropagation();
                onRestore(clip);
              }}
            >
              {t("action.restore")}
            </Button>
          </div>
        ) : null}
        <span className="dur ltr">{fmtLength(clipLength(clip))}</span>
      </div>
      <div className="flex items-center gap-1.5 text-[13px]">
        <Icon as={KIND_ICON[clip.kind]} size={14} className={KIND_CLASS[clip.kind]} />
        <span className="font-semibold">{t(`review.kind.${clip.kind}`)}</span>
        {clip.rank !== null ? <span className="num ltr text-text-2">{t("review.rank", { n: clip.rank })}</span> : null}
        {clip.status === "exported" ? <span className="t-meta text-ok">{t("review.exported")}</span> : null}
        {/* Start time only, like the reference card; the player header says "at …" in full. */}
        {/* The outer span takes the page direction, so ms-auto pushes it to the far end in Arabic too. */}
        <span className="t-meta ms-auto whitespace-nowrap text-text-2" title={t("review.at", { t: fmtClock(clipIn(clip)) })}>
          <span className="num ltr">{fmtClock(clipIn(clip))}</span>
        </span>
      </div>
      <p className="t-meta clamp-2 min-h-[32px] text-text-2">{cue ? t("review.cue", { cue: tx(cue.label), t: cue.t }) : ""}</p>
    </div>
  );
});
