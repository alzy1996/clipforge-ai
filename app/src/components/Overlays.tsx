/**
 * Global feedback (docs/03 §7): one toast at a time (bottom centre, 4 s; with an action 5 s),
 * confirm dialogs for destructive actions only, and the engine banner (stopped / restarting /
 * not responding; while an update installs, its "restarts by itself" line instead).
 */
import { MiddleText } from "./MiddleText";
import { CircleCheck, CircleX, Info, OctagonExclamationPoint, RotateCcw, TriangleExclamationPoint, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n/useT";
import { restartEngine } from "../state/actions";
import { useApp } from "../state/store";
import { useUpdates } from "../updater/store";
import { Banner, Button, Icon, IconButton, Spinner, cx } from "./ui";

const TOAST_ICON = { ok: CircleCheck, error: CircleX, warn: TriangleExclamationPoint, info: Info } as const;
const TOAST_COLOR = { ok: "text-ok", error: "text-error", warn: "text-warn", info: "text-text-2" } as const;

export function ToastHost() {
  const { t, tx } = useT();
  const toast = useApp((s) => s.toast);
  const hide = useApp((s) => s.toastHide);
  const [hover, setHover] = useState(false);

  useEffect(() => {
    if (!toast || hover) return;
    const id = toast.id;
    const timer = setTimeout(() => hide(id), toast.ms);
    return () => clearTimeout(timer);
  }, [toast, hover, hide]);

  return (
    <div aria-live="polite" role="status">
      {toast ? (
        <div
          key={toast.id}
          className={cx("toast", `toast-${toast.tone}`)}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
        >
          <Icon as={TOAST_ICON[toast.tone]} size={18} className={TOAST_COLOR[toast.tone]} />
          <div className="min-w-0">
            <p>{tx(toast.msg)}</p>
            {toast.detail ? <MiddleText text={tx(toast.detail)} className="t-meta text-text-3" /> : null}
          </div>
          {toast.action ? (
            <Button
              className="ms-2"
              onClick={() => {
                toast.action?.run();
                hide(toast.id);
              }}
            >
              {tx(toast.action.label)}
            </Button>
          ) : null}
          <IconButton icon={X} label={t("action.close")} size={18} onClick={() => hide(toast.id)} />
        </div>
      ) : null}
    </div>
  );
}

export function ConfirmHost() {
  const { tx } = useT();
  const c = useApp((s) => s.confirm);
  const close = useApp((s) => s.closeConfirm);
  const [checked, setChecked] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const back = useRef<Element | null>(null);

  useEffect(() => {
    if (!c) return;
    setChecked(false);
    back.current = document.activeElement;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      (back.current as HTMLElement | null)?.focus?.();
    };
  }, [c, close]);

  if (!c) return null;
  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-4">
      <div className="scrim" onClick={close} />
      <div className="dlg" role="alertdialog" aria-modal="true" aria-labelledby="dlg-title" aria-describedby="dlg-body">
        <h2 id="dlg-title" className="t-section">
          {tx(c.title)}
        </h2>
        {c.body ? (
          <p id="dlg-body" className="text-balance text-text-2">
            {tx(c.body)}
          </p>
        ) : null}
        {c.checkbox ? (
          <label className="chk">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>{tx(c.checkbox)}</span>
          </label>
        ) : null}
        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} variant="ghost" onClick={close}>
            {tx(c.cancelLabel ?? { key: "action.cancel" })}
          </Button>
          <Button
            variant={c.danger ? "danger" : "primary"}
            onClick={() => {
              close();
              c.onConfirm(checked);
            }}
          >
            {tx(c.confirmLabel)}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Shown under the top bar once the app has booted. */
export function EngineBanner() {
  const { t } = useT();
  const engine = useApp((s) => s.engine);
  const booted = useApp((s) => s.booted);
  // The update stops the engine on purpose before its installer runs: no "Engine stopped" and no
  // Restart then, only what happens next.
  const installing = useUpdates((u) => u.state.status === "installing");
  if (!booted) return null;

  if (installing) {
    return (
      <div className="px-4 pt-3">
        <Banner tone="info" icon={null} live>
          <span className="flex items-center gap-3">
            <Spinner />
            {t("updates.installing")}
          </span>
        </Banner>
      </div>
    );
  }

  if (engine.state === "stopped") {
    return (
      <div className="px-4 pt-3">
        <Banner
          tone="error"
          icon={OctagonExclamationPoint}
          actions={
            <Button variant="primary" icon={RotateCcw} onClick={() => void restartEngine()}>
              {t("action.restart")}
            </Button>
          }
        >
          <p className="font-semibold">{t("engine.stopped")}</p>
          <p className="text-text-2">{t("engine.stoppedHint")}</p>
        </Banner>
      </div>
    );
  }
  if (engine.state === "starting") {
    return (
      <div className="px-4 pt-3">
        <Banner tone="info" icon={null} live>
          <span className="flex items-center gap-3">
            <Spinner />
            {t(engine.restarting ? "engine.restarting" : "engine.starting")}
          </span>
        </Banner>
      </div>
    );
  }
  if (engine.state === "ready" && !engine.responsive) {
    return (
      <div className="px-4 pt-3">
        <Banner
          tone="warn"
          actions={
            <Button icon={RotateCcw} onClick={() => void restartEngine()}>
              {t("action.restart")}
            </Button>
          }
        >
          <p className="font-semibold">{t("engine.notResponding")}</p>
          <p className="text-text-2">{t("engine.notRespondingHint")}</p>
        </Banner>
      </div>
    );
  }
  return null;
}
