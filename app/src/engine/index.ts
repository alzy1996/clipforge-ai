/**
 * Picks the transport and owns the one EngineClient of the app:
 * - inside Tauri → the real engine through the Rust core;
 * - `?mock=<scenario>` or VITE_TRANSPORT=mock → the in-browser fake engine;
 * - otherwise → the dev bridge over WebSocket (VITE_BRIDGE_URL).
 */
import { isTauri } from "@tauri-apps/api/core";
import { EngineClient } from "./client";
import { createMockTransport } from "./mockTransport";
import { createTauriTransport } from "./tauriTransport";
import type { Transport } from "./transport";
import { createWsTransport } from "./wsTransport";

/** Dev-only deep links, honoured in mock mode only: `?mock=default&screen=review&lang=ar`. */
export interface DevParams {
  mock: string | null;
  screen: string | null;
  lang: "en" | "ar" | null;
  job: string | null;
  state: string | null;
  clip: string | null;
  tab: string | null;
  section: string | null;
  /** Dev and demo builds only: force the update UI into a state (updater/dev.ts). */
  update: string | null;
  hang: string[];
  /** Commands that fail with err.internal (error states). */
  fail: string[];
  speed: number;
}

const list = (v: string | null) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function readDevParams(search: string): DevParams {
  const q = new URLSearchParams(search);
  const lang = q.get("lang");
  const speed = Number(q.get("speed") ?? "1");
  return {
    mock: q.get("mock"),
    screen: q.get("screen"),
    lang: lang === "ar" || lang === "en" ? lang : null,
    job: q.get("job"),
    state: q.get("state"),
    clip: q.get("clip"),
    tab: q.get("tab"),
    section: q.get("section"),
    update: q.get("update"),
    hang: list(q.get("hang")),
    fail: list(q.get("fail")),
    speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
  };
}

export interface Engine {
  client: EngineClient;
  transport: Transport;
  /** Deep-link params; null unless the fake engine runs. */
  dev: DevParams | null;
}

let current: Engine | null = null;

export function initEngine(search = window.location.search): Engine {
  if (current) return current;
  const params = readDevParams(search);
  let transport: Transport;
  let dev: DevParams | null = null;
  if (isTauri()) {
    transport = createTauriTransport();
  } else if (params.mock !== null || import.meta.env.VITE_TRANSPORT === "mock") {
    dev = params;
    transport = createMockTransport({ scenario: params.mock, hang: params.hang, fail: params.fail, speed: params.speed });
  } else {
    transport = createWsTransport();
  }
  // Not started here: the caller subscribes first (engineSync), then calls client.start().
  const client = new EngineClient(transport, { appVersion: __APP_VERSION__ });
  current = { client, transport, dev };
  return current;
}

export function engine(): Engine {
  if (!current) throw new Error("engine not started");
  return current;
}
