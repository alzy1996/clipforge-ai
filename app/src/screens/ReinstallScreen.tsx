/** The app and the engine speak different protocol versions: nothing else can run. */
import { TriangleExclamationPoint } from "lucide-react";
import { CodeLine, Icon } from "../components/ui";
import { useT } from "../i18n/useT";
import { useApp } from "../state/store";

export function ReinstallScreen() {
  const { t } = useT();
  const hello = useApp((s) => s.engine.hello);

  return (
    <div className="grid h-full place-items-center p-6">
      <div className="panel grid max-w-[520px] gap-3 p-6" role="alert">
        <Icon as={TriangleExclamationPoint} size={32} className="text-warn" />
        <h1 className="t-title">{t("reinstall.title")}</h1>
        <p className="text-text-2">{t("reinstall.body")}</p>
        <p className="t-meta text-text-3">
          {t("reinstall.versions", {
            app_version: __APP_VERSION__,
            engine_version: hello?.engine_version ?? "?",
            protocol: hello?.protocol ?? "?",
          })}
        </p>
        <CodeLine code="PROTOCOL_MISMATCH" />
      </div>
    </div>
  );
}
