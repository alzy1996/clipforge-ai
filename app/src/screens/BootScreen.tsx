/** First frame while the engine starts; if it never answers: the reason + Restart. */
import { OctagonExclamationPoint, RotateCcw } from "lucide-react";
import { Logo } from "../components/Logo";
import { Button, DelayedSpinner, Icon } from "../components/ui";
import { useT } from "../i18n/useT";
import { restartEngine } from "../state/actions";
import { useApp } from "../state/store";

export function BootScreen() {
  const { t } = useT();
  const engine = useApp((s) => s.engine);
  const stopped = engine.state === "stopped";

  return (
    <div className="grid h-full place-items-center p-6">
      <div className="grid max-w-[440px] justify-items-center gap-4 text-center">
        <Logo size={40} />
        <h1 className="t-title">{t("app.name")}</h1>
        {stopped ? (
          <div className="grid justify-items-center gap-3" role="alert">
            <p className="flex items-center gap-2 font-semibold">
              <Icon as={OctagonExclamationPoint} className="text-error" />
              {t("engine.noStart")}
            </p>
            <p className="text-text-2">{t("engine.noStartHint")}</p>
            <Button variant="primary" icon={RotateCcw} busy={engine.restarting} onClick={() => void restartEngine()}>
              {t("action.restart")}
            </Button>
          </div>
        ) : (
          <p className="flex items-center gap-3 text-text-2" role="status" aria-live="polite">
            <DelayedSpinner />
            {t(engine.restarting ? "engine.restarting" : "engine.starting")}
          </p>
        )}
      </div>
    </div>
  );
}
