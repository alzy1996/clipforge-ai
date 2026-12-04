/**
 * 540p preview player (docs/04 S4 Review-lite). clip.preview makes or finds the proxy MP4, which
 * covers [in − 10 s, out + 10 s]; VOD time t ↔ proxy time (t − proxy_t0_s). The player plays the
 * clip span only and shows clip-relative time "m:ss.cc / m:ss.cc". The fake engine has no video:
 * it shows the thumbnail and runs the clock, so every state can be screenshotted.
 */
import { Pause, Play, RotateCcw, SkipBack, SkipForward, TriangleExclamationPoint } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type PointerEvent as RPointerEvent,
  type ReactNode,
} from "react";
import { Button, CodeLine, DelayedSpinner, Icon, IconButton, noMouseFocus, useDelayed } from "../components/ui";
import { engine } from "../engine";
import { EngineErr } from "../engine/client";
import type { ClipPreviewReply, ClipRow } from "../engine/types";
import { fmtTimecode } from "../i18n/format";
import { useT } from "../i18n/useT";
import { call } from "../state/actions";
import { clipIn, clipLength } from "./why";

export interface PlayerHandle {
  toggle(): void;
  seekBy(sec: number): void;
}

type Preview = { status: "loading" } | { status: "ready"; data: ClipPreviewReply } | { status: "error"; error: EngineErr };

const FRAME_S = 1 / 30;

export const Player = forwardRef<
  PlayerHandle,
  {
    clip: ClipRow;
    canPrev: boolean;
    canNext: boolean;
    onPrev: () => void;
    onNext: () => void;
    /** At the start of the controls row, far from `actions` (Delete: Sam's rule keeps it away from Keep). */
    lead?: ReactNode;
    /** At the end of the controls row (Keep). */
    actions?: ReactNode;
  }
>(function Player({ clip, canPrev, canNext, onPrev, onNext, lead, actions }, ref) {
  const { t } = useT();
  const transport = engine().transport;
  const fake = transport.kind === "mock";
  const [prev, setPrev] = useState<Preview>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [cur, setCur] = useState(0);
  const [playing, setPlaying] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const len = clipLength(clip);
  const curRef = useRef(0);
  curRef.current = cur;

  useEffect(() => {
    let alive = true;
    setPrev({ status: "loading" });
    setCur(0);
    setPlaying(false);
    call("clip.preview", { clip_id: clip.id }).then(
      (data) => alive && setPrev({ status: "ready", data }),
      (e) => alive && setPrev({ status: "error", error: EngineErr.from(e) }),
    );
    return () => {
      alive = false;
    };
  }, [clip.id, reload]);

  const ready = prev.status === "ready";
  const start = ready ? clipIn(clip) - prev.data.proxy_t0_s : 0;

  // Real video: keep the clock in step with the element (rAF while playing).
  useEffect(() => {
    if (fake || !playing) return;
    let raf = 0;
    const step = () => {
      const v = video.current;
      if (v) {
        const rel = v.currentTime - start;
        if (rel >= len) {
          v.pause();
          setCur(len);
          setPlaying(false);
          return;
        }
        setCur(Math.max(0, rel));
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [fake, playing, start, len]);

  // Fake engine: no video, the clock runs on its own.
  useEffect(() => {
    if (!fake || !playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const next = curRef.current + (now - last) / 1000;
      last = now;
      if (next >= len) {
        setCur(len);
        setPlaying(false);
        return;
      }
      setCur(next);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [fake, playing, len]);

  const seek = useCallback(
    (rel: number) => {
      const v = Math.max(0, Math.min(len, rel));
      setCur(v);
      if (!fake && video.current) video.current.currentTime = start + v;
    },
    [fake, start, len],
  );

  const toggle = useCallback(() => {
    if (!ready) return;
    if (playing) {
      setPlaying(false);
      video.current?.pause();
      return;
    }
    const from = curRef.current >= len - 0.05 ? 0 : curRef.current;
    seek(from);
    setPlaying(true);
    if (!fake) void video.current?.play().catch(() => setPlaying(false));
  }, [ready, playing, len, seek, fake]);

  useImperativeHandle(ref, () => ({ toggle, seekBy: (s: number) => seek(curRef.current + s) }), [toggle, seek]);

  const thumb = ready ? prev.data.thumb_path : clip.thumb_path;
  const poster = thumb ? transport.mediaUrl(thumb) : undefined;
  const slow = useDelayed(prev.status === "loading");
  const pct = len > 0 ? (cur / len) * 100 : 0;

  const scrubAt = (e: RPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    seek(((e.clientX - r.left) / r.width) * len);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="grid min-h-0 flex-1 place-items-center [container-type:size]">
        <div className="frame" style={{ width: "min(100cqw, 100cqh * 16 / 9)" }}>
          {poster ? <img src={poster} alt="" draggable={false} /> : null}
          {ready && !fake ? (
            <video
              ref={video}
              src={transport.mediaUrl(prev.data.proxy_path)}
              poster={poster}
              preload="auto"
              playsInline
              onLoadedMetadata={(e) => {
                e.currentTarget.currentTime = start;
              }}
              onPause={() => setPlaying(false)}
              onError={() =>
                setPrev({ status: "error", error: new EngineErr("FFMPEG_FAILED", "err.ffmpeg_failed", {}) })
              }
            />
          ) : null}
          {prev.status === "loading" && slow ? (
            <div className="frame-ov" role="status" aria-live="polite">
              <DelayedSpinner ms={0} size={24} />
              <p>{t("review.player.loading")}</p>
            </div>
          ) : null}
          {prev.status === "error" ? (
            <div className="frame-ov" role="alert">
              <Icon as={TriangleExclamationPoint} size={28} className="text-warn" />
              <p className="font-semibold">{t("review.player.failed")}</p>
              <p className="max-w-[44ch] text-text-2">{t("review.player.failedHint")}</p>
              <CodeLine code={prev.error.code} />
              <Button icon={RotateCcw} onClick={() => setReload((x) => x + 1)}>
                {t("review.player.rebuild")}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Time flows left → right in both languages (docs/03 §10). */}
      <div
        dir="ltr"
        className="scrub"
        role="slider"
        aria-label={t("player.time", { cur: fmtTimecode(cur), total: fmtTimecode(len) })}
        aria-valuemin={0}
        aria-valuemax={Math.round(len * 100) / 100}
        aria-valuenow={Math.round(cur * 100) / 100}
        tabIndex={-1}
        onPointerDown={(e) => {
          if (!ready) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          scrubAt(e);
        }}
        onPointerMove={(e) => {
          if (ready && e.buttons === 1) scrubAt(e);
        }}
      >
        <i style={{ width: `${pct}%` }} />
        <b style={{ left: `${pct}%` }} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {lead ? (
          <>
            {lead}
            <span className="mx-1 h-6 w-px flex-none bg-line" aria-hidden="true" />
          </>
        ) : null}
        <div dir="ltr" className="flex items-center gap-1">
          <IconButton icon={SkipBack} label={t("action.prevClip")} disabled={!canPrev} onClick={onPrev} {...noMouseFocus} />
          <IconButton
            icon={playing ? Pause : Play}
            label={t(playing ? "action.pause" : "action.play")}
            play
            disabled={!ready}
            onClick={toggle}
            {...noMouseFocus}
            aria-keyshortcuts="Space"
          />
          <IconButton icon={SkipForward} label={t("action.nextClip")} disabled={!canNext} onClick={onNext} {...noMouseFocus} />
        </div>
        <span className="t-tc ltr px-2 text-text-2">{t("player.time", { cur: fmtTimecode(cur), total: fmtTimecode(len) })}</span>
        <div className="flex-1" />
        {actions}
      </div>
    </div>
  );
});

export const PLAYER_FRAME_S = FRAME_S;
