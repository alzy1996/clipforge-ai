/** "Why this clip?": score, what happened (with times), the strongest signals as bars, the span. */
import { Circle, Diamond, Info } from "lucide-react";
import { Icon, cx } from "../components/ui";
import type { ClipRow } from "../engine/types";
import { fmtClock, fmtLength, fmtScore } from "../i18n/format";
import { useT } from "../i18n/useT";
import { KIND_CLASS, KIND_ICON } from "./ClipCard";
import { anchorLabel, anchorSide, clipIn, clipLength, clipOut, moments, score, signalKey, topSignals } from "./why";

export function WhyPanel({ clip, headingId = "why-h" }: { clip: ClipRow | null; headingId?: string }) {
  const { t, tx } = useT();
  if (!clip) {
    return (
      <section aria-labelledby={headingId} className="grid gap-2">
        <h2 id={headingId} className="t-section">
          {t("review.why")}
        </h2>
        <p className="text-text-2">{t("review.pickClip")}</p>
      </section>
    );
  }
  const ms = moments(clip);
  const bars = topSignals(clip);
  return (
    <section aria-labelledby={headingId} className="grid content-start gap-4">
      <div className="grid gap-1">
        <h2 id={headingId} className="t-section">
          {t("review.why")}
        </h2>
        <p className="flex items-center gap-2">
          <Icon as={KIND_ICON[clip.kind]} size={16} className={KIND_CLASS[clip.kind]} />
          <span className="font-semibold">{t(`review.kind.${clip.kind}`)}</span>
          {clip.rank !== null ? <span className="num ltr text-text-2">{t("review.rank", { n: clip.rank })}</span> : null}
          <span className="ms-auto font-semibold">{t("review.score", { n: score(clip) })}</span>
        </p>
      </div>

      {ms.length ? (
        <div className="grid gap-2">
          <h3 className="t-meta font-semibold text-text-2">{t("review.moments")}</h3>
          <ul className="grid gap-2">
            {ms.map((a, i) => {
              const side = anchorSide(a);
              return (
                <li key={`${a.kind}-${a.t}-${i}`} className="flex items-start gap-2">
                  <Icon
                    as={side === "funny" ? Circle : Diamond}
                    size={16}
                    className={cx("mt-0.5", side === "funny" ? "k-funny" : "k-skill")}
                  />
                  <span className="min-w-0 flex-1">{tx(anchorLabel(a))}</span>
                  <span className="t-meta num ltr text-text-2">{fmtClock(a.t)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {bars.length ? (
        <div className="grid gap-2">
          <h3 className="t-meta font-semibold text-text-2">{t("review.signals")}</h3>
          <ul className="grid gap-2">
            {bars.map((b) => (
              <li key={b.name} className="grid grid-cols-[minmax(0,8em)_minmax(0,1fr)_2.8em] items-center gap-2 text-[13px]">
                <span className="truncate-1">{t(signalKey(b.name))}</span>
                <span className="sigbar" aria-hidden="true">
                  <i style={{ width: `${Math.round(b.value * 100)}%` }} />
                </span>
                <span className="text-end text-text-2">
                  <span className="num ltr">{fmtScore(b.value)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <p className="t-meta num text-text-3">
        {t("review.span", { a: fmtClock(clipIn(clip)), b: fmtClock(clipOut(clip)), len: fmtLength(clipLength(clip)) })}
      </p>
    </section>
  );
}

/**
 * Below 1440 px the why panel folds into the rail; this one line under the player keeps the reason in
 * view (plan §2: "why this clip" on S4): the score and what happened. "Details" opens the full panel.
 */
export function WhyLine({ clip, open, onMore }: { clip: ClipRow; open: boolean; onMore: () => void }) {
  const { t, tx } = useT();
  const labels = [...new Set(moments(clip, 3).map((a) => tx(anchorLabel(a))))];
  return (
    <div className="flex items-center gap-3 rounded-card bg-panel-2 ps-3 pe-1">
      <Icon as={Info} size={16} className="text-text-2" />
      <p className="truncate-1 min-w-0 flex-1 text-text-2">
        <span className="font-semibold text-text">{t("review.why")}</span> {[t("review.score", { n: score(clip) }), ...labels].join(" – ")}
      </p>
      <button type="button" className="link-btn flex-none px-2" aria-expanded={open} aria-controls="why-over" onClick={onMore}>
        {t("review.whyMore")}
      </button>
    </div>
  );
}
