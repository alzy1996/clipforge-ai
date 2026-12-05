/**
 * T5 (docs/05 §9.2 UI contract): the audio inspector card of a sound (scanned clip sound, imported
 * music or SFX): Fade in / Fade out in seconds, "Duck under voice" (a switch; greyed out with the line
 * "No mic track: ducking would follow game voices" when the recording has no separate mic track, and
 * its current state still shown so a ducked song can be turned off), and Volume line on / off. The
 * volume itself is the Loudness row above it (Inspector.tsx). A file gone from disk shows a red note.
 *
 * Every change is one store call; a run of typing in one field is one undo step (COALESCE.audio).
 */
import { TriangleAlert } from "lucide-react";
import { useId } from "react";
import { cx } from "../components/ui";
import { useT } from "../i18n/useT";
import { duckDefault, isMissing } from "./model/audio";
import type { AudioItem, Project } from "./model/types";
import { NumberField, Row } from "./Inspector";
import { I } from "./parts";
import { COALESCE, useEditor } from "./state";
import "./t5.css";

const ed = useEditor.getState;

/** A labelled on / off switch, 44 px tall. */
export function Switch({ label, on, disabled, onChange, describedBy }: { label: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void; describedBy?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-describedby={describedBy}
      disabled={disabled}
      className={cx("au-switch", on && "is-on")}
      onClick={() => onChange(!on)}
    >
      <span className="au-switch-label">{label}</span>
      <span className="au-switch-track" aria-hidden="true">
        <span className="au-switch-knob" />
      </span>
    </button>
  );
}

/** The audio card (see the file comment). */
export function AudioCard({ item, project }: { item: AudioItem; project: Project }) {
  const { t } = useT();
  const fadeInId = useId();
  const fadeOutId = useId();
  const noMicId = useId();
  const hasMic = useEditor((s) => duckDefault(s.ctx));
  const missing = useEditor((s) => isMissing(s.ctx, item));
  const fps = project.fps;
  const durS = item.dur / fps;
  const fi = (item.fadeIn ?? 0) / fps;
  const fo = (item.fadeOut ?? 0) / fps;
  const duck = item.duck === true;
  return (
    <div className="ed-card au-card">
      {missing ? (
        <p className="au-missing-note" role="note">
          <I as={TriangleAlert} size={15} />
          <span>{t("editor.audio.missingHint")}</span>
        </p>
      ) : null}
      <Row label={t("editor.audio.fadeIn")} htmlFor={fadeInId}>
        <NumberField
          id={fadeInId}
          label={t("editor.audio.fadeIn")}
          value={fi}
          min={0}
          max={Math.max(0, durS - fo)}
          step={0.1}
          decimals={1}
          suffix={t("editor.unit.s")}
          onCommit={(s) => ed().setAudio(item.id, { fadeIn: Math.round(s * fps) }, COALESCE.audio(item.id, "fadeIn"))}
        />
      </Row>
      <Row label={t("editor.audio.fadeOut")} htmlFor={fadeOutId}>
        <NumberField
          id={fadeOutId}
          label={t("editor.audio.fadeOut")}
          value={fo}
          min={0}
          max={Math.max(0, durS - fi)}
          step={0.1}
          decimals={1}
          suffix={t("editor.unit.s")}
          onCommit={(s) => ed().setAudio(item.id, { fadeOut: Math.round(s * fps) }, COALESCE.audio(item.id, "fadeOut"))}
        />
      </Row>
      <Switch
        label={t("editor.audio.duck")}
        on={duck}
        // Without a mic track the switch can still be turned off (an old project), never on.
        disabled={!hasMic && !duck}
        describedBy={hasMic ? undefined : noMicId}
        onChange={(on) => ed().setAudio(item.id, { duck: on })}
      />
      {hasMic ? null : (
        <p className="in-hint" id={noMicId}>
          {t("editor.audio.noMic")}
        </p>
      )}
      <Switch label={t("editor.audio.volLine")} on={!!item.vol?.length} onChange={(on) => ed().setVolLine(item.id, on)} />
      {item.vol?.length ? <p className="in-hint">{t("editor.audio.volLineHint")}</p> : null}
    </div>
  );
}
