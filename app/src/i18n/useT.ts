/**
 * `const { t, tx, lang } = useT()` — re-renders when the language changes.
 *   t("home.drop")                → text for a key
 *   t("home.clips", { n: 3 })     → with parameters (plural/select per strings.json)
 *   tx(msg)                       → a Msg descriptor or a ready string
 */
import { useCallback } from "react";
import { useApp } from "../state/store";
import type { Msg } from "./format";
import { textOf, translate } from "./i18n";
import type { MessageParams } from "./message";

export function useT() {
  const lang = useApp((s) => s.lang);
  const t = useCallback((key: string, params?: MessageParams) => translate(lang, key, params), [lang]);
  const tx = useCallback((m: Msg | string | null | undefined) => (m ? textOf(lang, m) : ""), [lang]);
  return { t, tx, lang, rtl: lang === "ar" };
}
