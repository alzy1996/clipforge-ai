import "./theme/fonts.css";
import "./index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { setDevParams } from "./dev/deepLink";
import { initEngine } from "./engine";
import { applyDocumentLang } from "./i18n/i18n";
import { startEngineSync } from "./state/engineSync";
import { cachedLang, useApp } from "./state/store";

const eng = initEngine();
setDevParams(eng.dev);

// The last language is known before the engine answers, so the first frame is already right.
const lang = eng.dev?.lang ?? cachedLang() ?? "en";
useApp.getState().setLang(lang);
applyDocumentLang(lang);

startEngineSync(eng.client);
eng.client.start();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
