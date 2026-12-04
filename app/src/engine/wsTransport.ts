/**
 * Dev only: the browser UI ⇄ the Python bridge on the cloud computer (tools/dev_bridge.py).
 *
 * - WebSocket ws://127.0.0.1:8792/engine (override with VITE_BRIDGE_URL). Each text frame is
 *   exactly one protocol JSON line, both ways.
 * - Bridge-only frames: server → client {"_bridge":"started"} / {"_bridge":"exit","code":N};
 *   client → server {"_bridge":"restart"}.
 * - Media: GET /media?path=<abs> (Range supported). Pickers: GET /dev/pick?kind=video|folder → {path}.
 *   Show in folder: POST /dev/open {path} → {ok:true}. No file drop in the browser.
 */
import { Listeners, type Transport } from "./transport";

export const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8792/engine";

export function bridgeHttpBase(wsUrl: string): string {
  const u = new URL(wsUrl);
  const proto = u.protocol === "wss:" ? "https:" : "http:";
  return `${proto}//${u.host}`;
}

export function createWsTransport(url: string = import.meta.env.VITE_BRIDGE_URL || DEFAULT_BRIDGE_URL): Transport {
  const http = bridgeHttpBase(url);
  const lines = new Listeners<[string]>();
  const exits = new Listeners<[{ code: number | null }]>();
  const starts = new Listeners<[]>();

  let ws: WebSocket | null = null;
  let queue: string[] = [];
  let everOpened = false;
  let alive = false; // engine believed running (socket open, no exit frame)
  let retry: ReturnType<typeof setTimeout> | null = null;

  const markExit = (code: number | null) => {
    if (!alive) return;
    alive = false;
    exits.emit({ code });
  };

  const connect = () => {
    if (retry) {
      clearTimeout(retry);
      retry = null;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      const reconnect = everOpened;
      everOpened = true;
      alive = true;
      const q = queue;
      queue = [];
      for (const l of q) sock.send(l);
      if (reconnect) starts.emit();
    };
    sock.onmessage = (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      if (!text) return;
      if (text.includes('"_bridge"')) {
        try {
          const m = JSON.parse(text) as { _bridge?: string; code?: number | null };
          if (m._bridge === "started") {
            alive = true;
            starts.emit();
            return;
          }
          if (m._bridge === "exit") {
            markExit(typeof m.code === "number" ? m.code : null);
            return;
          }
        } catch {
          /* not a bridge frame */
        }
      }
      lines.emit(text);
    };
    sock.onclose = () => {
      if (ws === sock) ws = null;
      markExit(null);
      retry = setTimeout(connect, 2500);
    };
    sock.onerror = () => {
      /* onclose follows */
    };
  };

  connect();

  const sendRaw = (text: string) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(text);
    else {
      queue.push(text);
      connect();
    }
  };

  return {
    kind: "ws",
    async send(line) {
      if (!alive && everOpened && (!ws || ws.readyState !== WebSocket.OPEN)) {
        throw new Error("bridge not connected");
      }
      sendRaw(line);
    },
    onLine: (cb) => lines.add(cb),
    onExit: (cb) => exits.add(cb),
    onStarted: (cb) => starts.add(cb),
    async restartEngine() {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _bridge: "restart" }));
      else connect();
    },
    mediaUrl: (absPath) => `${http}/media?path=${encodeURIComponent(absPath)}`,
    async pickVideo() {
      const r = await fetch(`${http}/dev/pick?kind=video`);
      const j = (await r.json()) as { path: string | null };
      return j.path ?? null;
    },
    async pickFolder() {
      const r = await fetch(`${http}/dev/pick?kind=folder`);
      const j = (await r.json()) as { path: string | null };
      return j.path ?? null;
    },
    async showInFolder(absPath) {
      await fetch(`${http}/dev/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: absPath }),
      });
    },
    onFileDrop: () => () => {},
  };
}
